import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fastForward } from "../fast-forward.ts";

const root = mkdtempSync(join(tmpdir(), "fast-forward-test-"));
after(() => rmSync(root, { recursive: true }));
const temp = () => mkdtempSync(join(root, "t-"));

const GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const identity = { GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b", GIT_COMMITTER_NAME: "a" };
const gitEnv = {
  ...process.env,
  ...identity,
  GIT_COMMITTER_EMAIL: "a@b",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function executable(path: string, script: string) {
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

// A remote where `main` is at `base` and pull request 1 at `release`, one commit
// ahead. `other` is a second child of `base`.
function setup() {
  const remote = temp();
  const git = (...args: string[]) =>
    execFileSync(GIT, [`--git-dir=${remote}`, ...args], { env: gitEnv, encoding: "utf8" }).trim();
  git("init", "--quiet", "--bare");
  const tree = git("hash-object", "-w", "-t", "tree", "/dev/null");
  const base = git("commit-tree", tree, "-m", "base");
  const release = git("commit-tree", tree, "-p", base, "-m", "release");
  const other = git("commit-tree", tree, "-p", base, "-m", "other");
  git("update-ref", "refs/heads/main", base);
  git("update-ref", "refs/pull/1/head", release);
  const run = (override: object = {}, env: NodeJS.ProcessEnv = {}) => {
    const input = { branch: "main", prNumber: "1", headSha: release, ...override };
    return fastForward(input, remote, join(temp(), "repo"), env);
  };
  const main = () => git("rev-parse", "refs/heads/main");
  return { remote, git, run, main, base, release, other };
}

test("fast-forwards the branch to the head of the pull request", async () => {
  const { run, main, release } = setup();
  await run();
  assert.equal(main(), release);
});

test("doesn't push if the branch is up to date or the pull request moved on", async (t) => {
  const { mock } = t.mock.method(console, "log", () => {});
  for (const state of ["up to date", "moved on"]) {
    const { remote, git, run, main, base, release, other } = setup();
    // Any push would fail.
    executable(join(remote, "hooks", "pre-receive"), "exit 1");
    if (state === "up to date") git("update-ref", "refs/heads/main", release);
    else git("update-ref", "refs/pull/1/head", other);
    await run();
    assert.equal(main(), state === "up to date" ? release : base);
    const message = state === "up to date" ? /already at/ : /moved past/;
    assert.match(String(mock.calls.at(-1)?.arguments[0]), message);
  }
});

test("fails if the branch has diverged, and leaves it alone", async () => {
  const { git, run, main, other } = setup();
  git("update-ref", "refs/heads/main", other);
  await assert.rejects(run(), /main has diverged.*up to date first/);
  assert.equal(main(), other);
});

test("fails with a hint if the remote refuses the push", async () => {
  const { remote, run, main, base } = setup();
  executable(join(remote, "hooks", "pre-receive"), "exit 1");
  await assert.rejects(run(), /was refused.*write access.*bypass actor/);
  assert.equal(main(), base);
});

test("doesn't overwrite a branch that moved after the fetch", async () => {
  const { remote, run, main, other } = setup();
  const bin = temp();
  const move = `${GIT} --git-dir='${remote}' update-ref refs/heads/main ${other}`;
  executable(join(bin, "git"), `[ "$2" = push ] && ${move}\nexec ${GIT} "$@"`);
  await assert.rejects(run({}, { PATH: `${bin}:${process.env.PATH}` }), /was refused/);
  assert.equal(main(), other);
});

test("rejects invalid inputs", async () => {
  const { run, main, base } = setup();
  for (const [override, message] of [
    [{ headSha: "main" }, /head-sha/],
    [{ prNumber: "1/head" }, /pr-number/],
    [{ branch: "-f" }, /branch/],
    [{ branch: "main:refs/heads/x" }, /branch/],
    [{ branch: "a..b" }, /branch/],
  ] as const) {
    await assert.rejects(run(override), message);
  }
  assert.equal(main(), base);
});

// Runs the script against a fake API. A fake git stands in for the fetch over
// SSH: it keeps a copy of what it was given and fails.
async function script(env: Record<string, string>, status = 200, keys = ["ssh-ed25519 AAAA"]) {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/meta");
    response.writeHead(status).end(JSON.stringify({ ssh_keys: keys }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const [bin, runnerTemp, seen] = [temp(), temp(), temp()];
  executable(
    join(bin, "git"),
    `case "$*" in *" fetch "*)
  cp -p "$RUNNER_TEMP"/*/deploy_key "$RUNNER_TEMP"/*/known_hosts '${seen}'
  printf '%s\\n' "$*" "$GIT_SSH_COMMAND" "$DEPLOY_KEY$GITHUB_TOKEN" >'${seen}/call'
  exit 1
esac`,
  );
  const variables = {
    PATH: `${bin}:${process.env.PATH}`,
    DEPLOY_KEY: "secret-key\n\n",
    GITHUB_TOKEN: "token",
    GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    GITHUB_REPOSITORY: "prod/app",
    RUNNER_TEMP: runnerTemp,
    BRANCH: "main",
    PR_NUMBER: "1",
    HEAD_SHA: "a".repeat(40),
    ...env,
  };
  const path = join(import.meta.dirname, "..", "fast-forward.ts");
  const { code, log } = await new Promise<{ code: unknown; log: string }>((resolve) => {
    execFile(process.execPath, [path], { env: variables }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, log: stdout + stderr }),
    );
  });
  server.close();
  assert.deepEqual(readdirSync(runnerTemp), []);
  assert.doesNotMatch(log, /secret-key/);
  return { code, log, seen };
}

test("fetches over SSH with the key and GitHub's host keys, then removes them", async () => {
  const { code, seen } = await script({});
  assert.equal(code, 1);
  const read = (name: string) => readFileSync(join(seen, name), "utf8");
  assert.equal(read("deploy_key"), "secret-key\n");
  assert.equal(statSync(join(seen, "deploy_key")).mode & 0o777, 0o600);
  assert.equal(read("known_hosts"), "github.com ssh-ed25519 AAAA\n");
  const [args, ssh, secrets] = read("call").split("\n");
  assert.match(args, / git@github\.com:prod\/app\.git /);
  assert.match(ssh, /^ssh -F \/dev\/null -i .*StrictHostKeyChecking=yes.*UserKnownHostsFile=/);
  assert.equal(secrets, "");
});

test("fails without a deploy key or host keys", async () => {
  for (const [result, message] of [
    [await script({ DEPLOY_KEY: "\n" }), /::error::.*DEPLOY_KEY secret of the environment/],
    [await script({}, 500), /::error::GET \/meta failed with status 500/],
    [await script({}, 200, []), /::error::GET \/meta returned no SSH host keys/],
  ] as const) {
    assert.equal(result.code, 1);
    assert.match(result.log, message);
    assert.deepEqual(readdirSync(result.seen), []);
  }
});
