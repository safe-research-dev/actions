// Decides whether a release pull request may be fast-forwarded onto the base
// branch. The push bypasses the ruleset of that branch, so this is what enforces
// its rules: anything that can't be checked here must result in "not ready".

// Only the fields used here, as the GitHub API returns them.
export interface PullRequest {
  state: string;
  draft?: boolean;
  mergeable: boolean | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { ref: string };
}

export interface Rule {
  type: string;
  parameters?: {
    required_approving_review_count?: number;
    required_review_thread_resolution?: boolean;
    required_reviewers?: unknown[];
    required_status_checks?: { context: string; integration_id?: number | null }[];
  };
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  app: { id: number } | null;
}

export interface CommitStatus {
  context: string;
  state: string;
}

export interface Review {
  user: { login: string } | null; // null for deleted users
  state: string;
  commit_id: string;
  submitted_at?: string;
}

// From the GraphQL API.
export interface ReviewSummary {
  reviewDecision: string | null;
  reviewThreads: { totalCount: number; nodes: { isResolved: boolean }[] };
}

export interface Expected {
  releaseRepo: string; // owner/name
  releaseBranch: string;
  baseBranch: string;
}

// Checks, statuses and permissions must be complete, and checks and statuses
// those of the head commit of `pullRequest`.
export interface ReleaseData {
  pullRequest: PullRequest;
  rules: Rule[]; // the rules of the base branch
  checkRuns: CheckRun[];
  statuses: CommitStatus[];
  reviewSummary: ReviewSummary;
  reviews: Review[];
  permissions: Record<string, string>; // by login, for `approversOfHead`
}

export type Result =
  | { ready: true; headSha: string; approvedBy: string[] }
  | { ready: false; reason: string; warn: boolean };

// `required_linear_history` is left out on purpose: a fast-forward can bring in
// merge commits, and nothing here looks at the commits. GitHub enforces
// `required_signatures` itself if its ruleset can't be bypassed by the push.
const KNOWN_RULES = new Set([
  "creation",
  "update",
  "deletion",
  "non_fast_forward",
  "required_signatures",
  "pull_request",
  "required_status_checks",
]);
const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const DECIDING_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

// The latest decision of each reviewer. Deleted users can't be told apart, so
// all their reviews are kept: none of them may hide a request for changes.
function latestDecisions(reviews: Review[]): Review[] {
  const byUser = new Map<string, Review>();
  const deleted: Review[] = [];
  for (const review of reviews.filter((r) => DECIDING_STATES.has(r.state))) {
    if (!review.user) {
      deleted.push(review);
      continue;
    }
    const previous = byUser.get(review.user.login);
    if (!previous || review.submitted_at! >= previous.submitted_at!) {
      byUser.set(review.user.login, review);
    }
  }
  return [...byUser.values(), ...deleted];
}

/** The logins whose permission on the repository is needed. */
export function approversOfHead(reviews: Review[], headSha: string): string[] {
  return latestDecisions(reviews).flatMap((r) =>
    r.user && r.state === "APPROVED" && r.commit_id === headSha ? [r.user.login] : [],
  );
}

const notReady = (reason: string, warn = false): Result => ({ ready: false, reason, warn });
const list = (names: string[]) => [...new Set(names)].sort().join(", ");

export function checkRequirements(expected: Expected, data: ReleaseData): Result {
  const { pullRequest: pr, rules, checkRuns, statuses, reviewSummary, reviews } = data;

  if (pr.state !== "open") return notReady(`it is ${pr.state}`);
  const headRepo = pr.head.repo?.full_name;
  if (headRepo !== expected.releaseRepo || pr.head.ref !== expected.releaseBranch) {
    return notReady(
      `it is from ${headRepo ?? "a deleted repository"}:${pr.head.ref}, ` +
        `not ${expected.releaseRepo}:${expected.releaseBranch}`,
    );
  }
  if (pr.base.ref !== expected.baseBranch) {
    return notReady(`it targets ${pr.base.ref}, not ${expected.baseBranch}`);
  }
  if (pr.draft !== false) return notReady("it is a draft");
  if (pr.mergeable !== true) return notReady(`mergeable is ${pr.mergeable}`);

  const unknown = rules.map((r) => r.type).filter((type) => !KNOWN_RULES.has(type));
  if (unknown.length > 0) return notReady(`rules that can't be checked: ${list(unknown)}`, true);
  const reviewRules = rules.filter((r) => r.type === "pull_request");
  // Not documented whether `reviewDecision` covers required team reviews.
  if (reviewRules.some((r) => r.parameters?.required_reviewers?.length)) {
    return notReady("the rules have required_reviewers, which can't be checked", true);
  }

  const failing = [
    ...checkRuns
      .filter((c) => c.status !== "completed" || !PASSING_CONCLUSIONS.has(c.conclusion ?? ""))
      .map((c) => c.name),
    ...statuses.filter((s) => s.state !== "success").map((s) => s.context),
  ];
  if (failing.length > 0) return notReady(`checks pending or failing: ${list(failing)}`);

  const missing = rules
    .filter((r) => r.type === "required_status_checks")
    .flatMap((r) => r.parameters!.required_status_checks!)
    .filter(
      ({ context, integration_id: appId }) =>
        !checkRuns.some((c) => c.name === context && (appId == null || c.app?.id === appId)) &&
        // A commit status doesn't say which app it is from.
        !(appId == null && statuses.some((s) => s.context === context)),
    )
    .map((check) => check.context);
  if (missing.length > 0) return notReady(`required checks missing: ${list(missing)}`);

  // null means that the rules require no review.
  const { reviewDecision, reviewThreads } = reviewSummary;
  if (reviewDecision !== "APPROVED" && reviewDecision !== null) {
    return notReady(`review decision is ${reviewDecision}`);
  }
  // Only the first 100 threads are fetched.
  const unresolved = reviewThreads.totalCount > 100 || reviewThreads.nodes.some((t) => !t.isResolved);
  if (unresolved && reviewRules.some((r) => r.parameters?.required_review_thread_resolution)) {
    return notReady("it has unresolved conversations");
  }

  // `reviewDecision` depends on how the rules are set up, such as whether they
  // dismiss stale approvals, so the reviews are checked here as well.
  if (latestDecisions(reviews).some((r) => r.state === "CHANGES_REQUESTED")) {
    return notReady("changes are requested");
  }
  const required = Math.max(1, ...reviewRules.map((r) => r.parameters?.required_approving_review_count ?? 0));
  const approvedBy = approversOfHead(reviews, pr.head.sha).filter((login) =>
    WRITE_PERMISSIONS.has(data.permissions[login]),
  );
  if (approvedBy.length < required) {
    return notReady(
      `${approvedBy.length} of ${required} approvals of ${pr.head.sha} by someone with write access`,
    );
  }
  return { ready: true, headSha: pr.head.sha, approvedBy };
}
