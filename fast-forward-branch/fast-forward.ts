// Fast-forwards a branch to the head commit of a pull request, pushing with a
// deploy key. It doesn't check whether the pull request may be released; the
// caller does that first. Errors fail the run.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, log } from "../lib/runner.ts";

export interface Release {
  branch: string;
  prNumber: string;
  headSha: string;
}

// Runs git without a shell and resolves to its exit code and output.
function git(environment: NodeJS.ProcessEnv, ...args: string[]) {
  return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    execFile("git", args, { env: environment }, (error, stdout, stderr) => {
      for (const line of stderr.split(/[\r\n]+/)) if (line) log(line, "git: ");
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: Number(error?.code ?? 0), stdout: stdout.trim() });
    });
  });
}

// Fast-forwards `branch` of `remote` to `headSha`, using `directory` for a bare
// repository. Nothing is checked out, so no code of the pull request runs.
export async function fastForward(
  release: Release,
  remote: string,
  directory: string,
  gitEnv: NodeJS.ProcessEnv = {},
) {
  const { branch, prNumber } = release;
  const headSha = release.headSha.toLowerCase();
  // Only git's own settings must apply, so that no configuration of the runner
  // can redirect the remote or change what is pushed.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
  const environment = {
    ...Object.fromEntries(inherited),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...gitEnv,
  };
  const run = async (...args: string[]) => {
    const { code, stdout } = await git(environment, ...args);
    if (code !== 0) throw new Error(`git ${args.join(" ")} failed with exit code ${code}`);
    return stdout;
  };

  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error(`head-sha is not a commit SHA: ${headSha}`);
  if (!/^\d+$/.test(prNumber)) throw new Error(`pr-number is not a number: ${prNumber}`);
  const ref = `refs/heads/${branch}`;
  if (branch.startsWith("-") || (await git(environment, "check-ref-format", ref)).code !== 0) {
    throw new Error(`branch is not a valid branch name: ${branch}`);
  }

  await run("init", "--quiet", "--bare", "--template=", directory);
  const repo = `--git-dir=${directory}`;
  const refspecs = [`${ref}:refs/target`, `refs/pull/${prNumber}/head:refs/release`];
  await run(repo, "fetch", "--quiet", "--no-tags", "--end-of-options", remote, ...refspecs);
  if ((await run(repo, "rev-parse", "refs/release")) !== headSha) {
    return log(`#${prNumber} moved past ${headSha}; a later run checks it again.`);
  }
  if ((await run(repo, "rev-parse", "refs/target")) === headSha) {
    return log(`${branch} is already at ${headSha}.`);
  }
  const ancestor = await git(environment, repo, "merge-base", "--is-ancestor", "refs/target", headSha);
  if (ancestor.code === 1) {
    throw new Error(
      `${branch} has diverged from the release: it has commits that ${headSha} (#${prNumber}) ` +
        "doesn't. Bring the release up to date first.",
    );
  }
  if (ancestor.code !== 0) throw new Error(`git merge-base failed with exit code ${ancestor.code}`);

  // A push without `+` or `--force` is refused unless it is a fast-forward of
  // the branch as it is when the push lands.
  log(`Fast-forwarding ${branch} to ${headSha} (#${prNumber}).`);
  const push = await git(environment, repo, "push", "--end-of-options", remote, `${headSha}:${ref}`);
  if (push.code !== 0) {
    throw new Error(
      `The push of ${headSha} to ${branch} was refused. Either ${branch} moved in the meantime, ` +
        "or the deploy key can't push to it: it needs write access, and must be a bypass actor " +
        `of rulesets that block updates of ${branch}.`,
    );
  }
  log(`${branch} is now at ${headSha}.`);
}

// GitHub publishes its SSH host keys over HTTPS, so none has to be trusted on
// first use.
async function knownHosts(apiUrl: string, token: string): Promise<string> {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
  const response = await fetch(`${apiUrl}/meta`, { headers });
  if (!response.ok) throw new Error(`GET /meta failed with status ${response.status}`);
  const { ssh_keys: keys } = (await response.json()) as { ssh_keys?: string[] };
  if (!keys?.length) throw new Error("GET /meta returned no SSH host keys");
  return keys.map((key) => `github.com ${key}\n`).join("");
}

// Git runs `GIT_SSH_COMMAND` in a shell.
const quote = (argument: string) => `'${argument.replaceAll("'", "'\\''")}'`;

async function main() {
  const key = process.env.DEPLOY_KEY?.trimEnd();
  const token = env("GITHUB_TOKEN");
  // Neither git nor ssh need the secrets in their environment.
  delete process.env.DEPLOY_KEY;
  delete process.env.GITHUB_TOKEN;
  if (!key) {
    throw new Error("deploy-key is empty. Check the DEPLOY_KEY secret of the environment.");
  }
  const release = { branch: env("BRANCH"), prNumber: env("PR_NUMBER"), headSha: env("HEAD_SHA") };
  const remote = `git@github.com:${env("GITHUB_REPOSITORY")}.git`;

  const directory = mkdtempSync(join(env("RUNNER_TEMP"), "fast-forward-"));
  try {
    const keyFile = join(directory, "deploy_key");
    const hostsFile = join(directory, "known_hosts");
    writeFileSync(hostsFile, await knownHosts(env("GITHUB_API_URL"), token));
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
    const options = [
      "IdentitiesOnly=yes",
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      `UserKnownHostsFile="${hostsFile}"`,
      "GlobalKnownHostsFile=/dev/null",
    ].flatMap((option) => ["-o", quote(option)]);
    const ssh = ["ssh", "-F", "/dev/null", "-i", quote(keyFile), ...options].join(" ");
    await fastForward(release, remote, join(directory, "repo"), { GIT_SSH_COMMAND: ssh });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((error: Error) => {
    log(error.message, "::error::");
    process.exitCode = 1;
  });
}
