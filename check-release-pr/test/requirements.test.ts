import assert from "node:assert/strict";
import { test } from "node:test";
import { approversOfHead, checkRequirements } from "../requirements.ts";
import type { ReleaseData, Review, Rule } from "../requirements.ts";

const expected = { releaseRepo: "dev/app", releaseBranch: "main", baseBranch: "main" };

const review = (login: string | null, state: string, hour = 1, commit_id = "head"): Review => ({
  user: login === null ? null : { login },
  state,
  commit_id,
  submitted_at: `2026-01-01T0${hour}:00:00Z`,
});

const run = (name: string, conclusion: string | null, status = "completed", app = 1) => ({
  name,
  status,
  conclusion,
  app: { id: app },
});

const pullRequestRule = (parameters: Rule["parameters"] = {}): Rule => ({
  type: "pull_request",
  parameters: { required_approving_review_count: 1, ...parameters },
});

const checksRule = (context: string, integration_id?: number): Rule => ({
  type: "required_status_checks",
  parameters: { required_status_checks: [{ context, integration_id }] },
});

const ready = (): ReleaseData => ({
  pullRequest: {
    state: "open",
    draft: false,
    mergeable: true,
    head: { sha: "head", ref: "main", repo: { full_name: "dev/app" } },
    base: { ref: "main" },
  },
  rules: [{ type: "non_fast_forward" }, pullRequestRule(), checksRule("test", 1)],
  checkRuns: [run("test", "success"), run("lint", "neutral"), run("docs", "skipped")],
  statuses: [{ context: "deploy", state: "success" }],
  reviewSummary: {
    reviewDecision: "APPROVED",
    reviewThreads: { totalCount: 1, nodes: [{ isResolved: true }] },
  },
  reviews: [review("alice", "APPROVED")],
  permissions: { alice: "write", bob: "admin", eve: "read" },
});

type Change = (data: ReleaseData) => void;
const pr = (fields: object): Change => (d) => void Object.assign(d.pullRequest, fields);
const data = (fields: Partial<ReleaseData>): Change => (d) => void Object.assign(d, fields);
const reviews = (...list: Review[]) => data({ reviews: list });
const threads = (totalCount: number, isResolved: boolean, required = true): Change => (d) => {
  d.rules.push(pullRequestRule({ required_review_thread_resolution: required }));
  d.reviewSummary.reviewThreads = { totalCount, nodes: [{ isResolved }] };
};
const decision = (reviewDecision: string | null): Change => (d) => {
  d.reviewSummary.reviewDecision = reviewDecision;
};

const readyCases: [string, Change, string[]?][] = [
  ["meets every requirement", () => {}],
  ["no review decision", decision(null)],
  ["no rules", data({ rules: [] })],
  ["required status from any app", data({ rules: [checksRule("deploy")] })],
  ["unresolved conversations that may stay", threads(1, false, false)],
  ["comment after approval", reviews(review("alice", "APPROVED"), review("alice", "COMMENTED", 2))],
  [
    "approval after requesting changes",
    reviews(review("alice", "APPROVED", 2), review("alice", "CHANGES_REQUESTED", 1)),
  ],
  [
    "two required approvals",
    (d) => {
      d.rules.push(pullRequestRule({ required_approving_review_count: 2 }), pullRequestRule());
      d.reviews.push(review("bob", "APPROVED"));
    },
    ["alice", "bob"],
  ],
];

for (const [name, change, approvedBy = ["alice"]] of readyCases) {
  test(`ready: ${name}`, () => {
    const input = ready();
    change(input);
    assert.deepEqual(checkRequirements(expected, input), { ready: true, headSha: "head", approvedBy });
  });
}

const head = (fields: object) => pr({ head: { ...ready().pullRequest.head, ...fields } });
const noApprovals = /^0 of 1 approvals of head/;

const notReadyCases: [string, Change, RegExp, boolean?][] = [
  ["closed", pr({ state: "closed" }), /^it is closed$/],
  ["draft", pr({ draft: true }), /draft/],
  ["other head repo", head({ repo: { full_name: "evil/app" } }), /from evil\/app:main/],
  ["deleted head repo", head({ repo: null }), /from a deleted repository/],
  ["other head branch", head({ ref: "feature" }), /from dev\/app:feature/],
  ["other base branch", pr({ base: { ref: "next" } }), /targets next/],
  ["conflicts", pr({ mergeable: false }), /mergeable is false/],
  ["mergeable not computed", pr({ mergeable: null }), /mergeable is null/],
  ["unknown rules", data({ rules: [{ type: "merge_queue" }, { type: "workflows" }] }), /checked: merge_queue, workflows$/, true],
  ["linear history", data({ rules: [{ type: "required_linear_history" }] }), /checked: required_linear_history$/, true],
  ["required reviewers", data({ rules: [pullRequestRule({ required_reviewers: [{}] })] }), /required_reviewers/, true],
  ["failed check run", data({ checkRuns: [run("test", "success"), run("extra", "failure")] }), /failing: extra$/],
  ["cancelled check run", data({ checkRuns: [run("test", "cancelled")] }), /failing: test$/],
  ["incomplete check run", data({ checkRuns: [run("test", "success", "in_progress")] }), /failing: test$/],
  ["pending status", data({ statuses: [{ context: "deploy", state: "pending" }] }), /failing: deploy$/],
  ["missing required check of any app", data({ rules: [checksRule("build")] }), /missing: build$/],
  ["missing required check", data({ checkRuns: [] }), /missing: test$/],
  ["required check from wrong app", data({ checkRuns: [run("test", "success", "completed", 2)] }), /missing: test$/],
  ["status for a check of an app", data({ checkRuns: [], statuses: [{ context: "test", state: "success" }] }), /missing: test$/],
  ["review required", decision("REVIEW_REQUIRED"), /decision is REVIEW_REQUIRED/],
  ["unresolved conversation", threads(1, false), /unresolved/],
  ["too many conversations", threads(101, true), /unresolved/],
  ["changes requested", reviews(review("alice", "APPROVED"), review("eve", "CHANGES_REQUESTED")), /changes are requested/],
  ["changes requested by a deleted user", (d) => void d.reviews.push(review(null, "CHANGES_REQUESTED"), review(null, "APPROVED", 2)), /changes are requested/],
  ["no approval, no rules", data({ rules: [], reviews: [] }), noApprovals],
  ["approval by a deleted user", reviews(review(null, "APPROVED")), noApprovals],
  ["stale approval", reviews(review("alice", "APPROVED", 1, "old")), noApprovals],
  ["dismissed approval", reviews(review("alice", "APPROVED"), review("alice", "DISMISSED", 2)), noApprovals],
  ["approval without write access", reviews(review("eve", "APPROVED")), noApprovals],
  ["approval with unknown permission", data({ permissions: {} }), noApprovals],
  ["too few approvals", (d) => void d.rules.push(pullRequestRule({ required_approving_review_count: 2 })), /^1 of 2 approvals/],
];

for (const [name, change, reason, warn = false] of notReadyCases) {
  test(`not ready: ${name}`, () => {
    const input = ready();
    change(input);
    const result = checkRequirements(expected, input);
    assert.ok(!result.ready);
    assert.match(result.reason, reason);
    assert.equal(result.warn, warn);
  });
}

test("permissions are only needed for approvers of the head commit", () => {
  const list = [review("alice", "APPROVED"), review("bob", "APPROVED", 1, "old"), review(null, "APPROVED")];
  assert.deepEqual(approversOfHead(list, "head"), ["alice"]);
});
