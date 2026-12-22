import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

interface Reply {
  status?: number;
  body: unknown;
  next?: string; // path of the next page
}
type Routes = Record<string, Reply | ((url: URL) => Reply)>;

const PR = "/repos/prod/app/pulls/7";
const RUNS = "/repos/prod/app/commits/abc/check-runs";
const ALICE = "/repos/prod/app/collaborators/alice/permission";
const RULES = "/repos/prod/app/rules/branches/main";

const pull = (number: number, sha: string, mergeable: boolean | null = true) => ({
  number,
  state: "open",
  draft: false,
  mergeable,
  head: { sha, ref: "main", repo: { full_name: "dev/app" } },
  base: { ref: "main" },
});
const runs = (name: string, conclusion: string, total = 1) => ({
  total_count: total,
  check_runs: [{ name, status: "completed", conclusion, app: { id: 1 } }],
});

// A release pull request that is ready.
const routes: Routes = {
  "/repos/prod/app/pulls": (url) => {
    assert.equal(url.search, "?state=open&base=main&head=dev%3Amain&per_page=100");
    return { body: [pull(7, "abc")] };
  },
  [PR]: { body: pull(7, "abc") },
  [`${PR}/reviews`]: { body: [{ user: { login: "alice" }, state: "APPROVED", commit_id: "abc" }] },
  [ALICE]: { body: { permission: "write" } },
  [RULES]: { body: [] },
  [RUNS]: { body: runs("test", "success") },
  "/repos/prod/app/commits/abc/status": { body: { total_count: 0, statuses: [] } },
  "/graphql": {
    body: {
      data: {
        repository: {
          pullRequest: { reviewDecision: "APPROVED", reviewThreads: { totalCount: 0, nodes: [] } },
        },
      },
    },
  },
};

// Runs check.ts against a fake API.
async function check(env: Record<string, string> = {}, overrides: Routes = {}) {
  const server = createServer((request, response) => {
    const url = new URL(request.url!, `http://${request.headers.host}`);
    const route = { ...routes, ...overrides }[url.pathname] ?? { status: 404, body: {} };
    const { status = 200, body, next } = typeof route === "function" ? route(url) : route;
    const link = next && `<${new URL(next, url)}>; rel="next"`;
    response.writeHead(status, link ? { link } : {}).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const directory = mkdtempSync(join(tmpdir(), "check-"));
  const outputFile = join(directory, "output");
  writeFileSync(outputFile, "");
  const variables = {
    GITHUB_TOKEN: "secret-token",
    GITHUB_API_URL: api,
    GITHUB_GRAPHQL_URL: `${api}/graphql`,
    GITHUB_REPOSITORY: "prod/app",
    GITHUB_OUTPUT: outputFile,
    RELEASE_REPO: "dev/app",
    RELEASE_BRANCH: "main",
    BASE_BRANCH: "main",
    MERGEABLE_RETRY_MS: "1",
    ...env,
  };
  const script = join(import.meta.dirname, "..", "check.ts");
  const { code, log } = await new Promise<{ code: unknown; log: string }>((resolve) => {
    execFile(process.execPath, [script], { env: variables }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, log: stdout + stderr }),
    );
  });
  const output = readFileSync(outputFile, "utf8");
  server.close();
  rmSync(directory, { recursive: true });
  return { code, log, output };
}

const READY = "ready=true\npr-number=7\nhead-sha=abc\n";

test("finds a ready pull request by number, head SHA or branch", async () => {
  const list = (other: object) => ({ "/repos/prod/app/pulls": { body: [other, pull(7, "abc")] } });
  const fork = { sha: "abc", ref: "main", repo: { full_name: "eve/app" } };
  for (const result of [
    await check({ PR_NUMBER: "7" }),
    await check({ HEAD_SHA: "abc" }, list(pull(6, "old"))),
    await check({}, list({ ...pull(6, "abc"), head: fork })),
  ]) {
    assert.equal(result.code, 0, result.log);
    assert.equal(result.output, READY);
  }
});

test("does nothing if no pull request matches or the head differs", async () => {
  for (const [env, message] of [
    [{ HEAD_SHA: "def" }, /No release pull request matches/],
    [{ PR_NUMBER: "7", HEAD_SHA: "def" }, /#7 isn't ready: its head is abc, not def/],
  ] as const) {
    const { code, log, output } = await check(env);
    assert.deepEqual([code, output], [0, ""]);
    assert.match(log, message);
  }
});

test("waits for mergeable to be computed", async () => {
  let requests = 0;
  const { log, output } = await check(
    { PR_NUMBER: "7" },
    { [PR]: () => ({ body: pull(7, "abc", requests++ ? true : null) }) },
  );
  assert.match(log, /mergeable is null \(attempt 1 of 5\)/);
  assert.equal(output, READY);
});

test("doesn't count the approval of a bot, which has no permission", async () => {
  const review = (login: string) => ({ user: { login }, state: "APPROVED", commit_id: "abc" });
  const reviews = (...logins: string[]) => ({ [`${PR}/reviews`]: { body: logins.map(review) } });
  const both = await check({}, reviews("review[bot]", "alice"));
  assert.equal(both.output, READY);
  assert.match(both.log, /approved by alice\./);
  const { code, log, output } = await check({}, reviews("review[bot]"));
  assert.deepEqual([code, output], [0, ""]);
  assert.match(log, /0 of 1 approvals/);
});

test("reads every page", async () => {
  const paged = (url: URL): Reply =>
    url.searchParams.has("page")
      ? { body: runs("last", "failure", 2) }
      : { body: runs("first", "success", 2), next: `${RUNS}?page=2` };
  const { code, log, output } = await check({}, { [RUNS]: paged });
  assert.deepEqual([code, output], [0, ""]);
  assert.match(log, /checks pending or failing: last\./);
});

test("warns about an unknown rule", async () => {
  const { log, output } = await check({}, { [RULES]: { body: [{ type: "merge_queue" }] } });
  assert.match(log, /^::warning::#7 isn't ready: rules that can't be checked: merge_queue\./m);
  assert.equal(output, "");
});

test("fails on API errors and incomplete lists", async () => {
  const otherOrigin = "http://example.invalid/page";
  for (const [path, reply, message] of [
    [RULES, { status: 500, body: {} }, `GET ${RULES}: HTTP 500`],
    [RULES, { status: 404, body: {} }, `GET ${RULES}: HTTP 404`],
    [ALICE, { status: 500, body: {} }, `GET ${ALICE}: HTTP 500`],
    [RUNS, { body: runs("test", "success", 2) }, "only 1 of 2 items"],
    [RULES, { body: [], next: otherOrigin }, "next page on another origin"],
    ["/graphql", { body: { errors: [{ message: "nope" }] } }, "POST /graphql: HTTP 200 with nope"],
  ] as const) {
    const { code, log, output } = await check({}, { [path]: reply });
    assert.deepEqual([code, output], [1, ""]);
    assert.ok(log.includes("::error::") && log.includes(message), log);
    assert.ok(!log.includes("secret-token"), log);
  }
});

test("rejects invalid inputs", async () => {
  for (const env of [{ PR_NUMBER: "7/../8" }, { RELEASE_REPO: "app" }] as Record<string, string>[]) {
    const { code, log } = await check(env);
    assert.equal(code, 1);
    assert.match(log, /^::error::(pr-number|release-repo) is not /);
  }
});

test("doesn't let a check name inject a workflow command", async () => {
  const name = "x\r\n::error::injected %0A ##[error]y";
  const { log } = await check({}, { [RUNS]: { body: runs(name, "failure") } });
  assert.match(log, /x%0D%0A::error::injected %250A ## \[error\]y/);
  assert.doesNotMatch(log, /^::error::|##\[/m);
});
