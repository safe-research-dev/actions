// Finds the release pull request, fetches its state and decides with
// `checkRequirements` whether it may be fast-forwarded. The outputs are only
// set if it may. Errors fail the run.
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "./github.ts";
import { approversOfHead, checkRequirements } from "./requirements.ts";
import type { PullRequest, Review } from "./requirements.ts";

const MERGEABLE_ATTEMPTS = 5;

// Messages contain untrusted text, such as branch and check names, which must
// not start a line or a `##[command]`, both of which the runner would obey.
function log(message: string, command = "") {
  const escaped = message
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll("##[", "## [");
  console.log(command + escaped);
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main() {
  const expected = {
    releaseRepo: env("RELEASE_REPO"),
    releaseBranch: env("RELEASE_BRANCH"),
    baseBranch: env("BASE_BRANCH"),
  };
  if (!/^[\w.-]+\/[\w.-]+$/.test(expected.releaseRepo)) {
    throw new Error(`release-repo is not owner/name: ${expected.releaseRepo}`);
  }
  const input = process.env.PR_NUMBER;
  if (input && !/^\d+$/.test(input)) throw new Error(`pr-number is not a number: ${input}`);
  const headSha = process.env.HEAD_SHA;
  const github = createClient(env("GITHUB_TOKEN"), env("GITHUB_API_URL"), env("GITHUB_GRAPHQL_URL"));
  const [owner, name] = env("GITHUB_REPOSITORY").split("/");
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  let number = Number(input);
  if (!input) {
    const query = new URLSearchParams({
      state: "open",
      base: expected.baseBranch,
      head: `${expected.releaseRepo.split("/")[0]}:${expected.releaseBranch}`,
    });
    const pulls: (PullRequest & { number: number })[] = await github.list(`${repo}/pulls?${query}`);
    const match = pulls.find(
      ({ head }) =>
        head.repo?.full_name === expected.releaseRepo &&
        head.ref === expected.releaseBranch &&
        (!headSha || head.sha === headSha),
    );
    if (!match) return log("No release pull request matches; nothing to do.");
    number = match.number;
  }
  log(`Release pull request: #${number}`);

  // GitHub computes `mergeable` in the background and reports null until it has.
  const delay = Number(process.env.MERGEABLE_RETRY_MS ?? 3000);
  let pullRequest: PullRequest = await github.get(`${repo}/pulls/${number}`);
  for (let attempt = 1; pullRequest.mergeable === null && attempt < MERGEABLE_ATTEMPTS; attempt++) {
    log(`mergeable is null (attempt ${attempt} of ${MERGEABLE_ATTEMPTS}).`);
    await sleep(delay);
    pullRequest = await github.get(`${repo}/pulls/${number}`);
  }
  const sha = pullRequest.head.sha;
  if (headSha && sha !== headSha) {
    return log(`#${number} isn't ready: its head is ${sha}, not ${headSha}.`);
  }

  const commit = `${repo}/commits/${encodeURIComponent(sha)}`;
  const reviews: Review[] = await github.list(`${repo}/pulls/${number}/reviews`);
  const permissions: Record<string, string> = {};
  for (const login of approversOfHead(reviews, sha)) {
    const path = `${repo}/collaborators/${encodeURIComponent(login)}/permission`;
    // GitHub has no permission for a bot. Its approval doesn't count.
    const none = (error: any) => {
      if (error.status === 404) return { permission: "none" };
      throw error;
    };
    permissions[login] = (await github.get(path).catch(none)).permission;
  }
  const result = checkRequirements(expected, {
    pullRequest,
    rules: await github.list(`${repo}/rules/branches/${encodeURIComponent(expected.baseBranch)}`),
    checkRuns: await github.list(`${commit}/check-runs`, "check_runs"),
    statuses: await github.list(`${commit}/status`, "statuses"),
    reviewSummary: await github.reviewSummary(owner, name, number),
    reviews,
    permissions,
  });

  if (!result.ready) {
    return log(`#${number} isn't ready: ${result.reason}.`, result.warn ? "::warning::" : "");
  }
  log(`#${number} is ready at ${sha}, approved by ${result.approvedBy.join(", ")}.`);
  appendFileSync(env("GITHUB_OUTPUT"), `ready=true\npr-number=${number}\nhead-sha=${sha}\n`);
}

main().catch((error: Error) => {
  log(error.message, "::error::");
  process.exitCode = 1;
});
