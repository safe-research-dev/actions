# Plan: Shared release sync (dev org → prod org)

Component: `.github/workflows`, `check-release-pr`, `fast-forward-branch`

PR strategy: stacked

---

## Overview

Development happens in `safe-research-dev/<repo>`, releases live in `safe-research/<repo>`. A release is a cross-fork PR from the dev `main` to the prod `main`. Once it is approved and green, prod `main` is fast-forwarded to exactly the approved commit, without a merge commit, so both `main` branches keep the same history.

`safenet-arbitration-bot` has a working version of this in [`fast-forward-release.yml`](https://github.com/safe-research-dev/safenet-arbitration-bot/blob/f30642ba761696a3b3f67cd85bdf380ccbcf1fa0/.github/workflows/fast-forward-release.yml). This epic turns it into a reusable workflow that any repo adopts by copying two small files that contain no repo names. It starts from the version at `f30642b`, which includes two fixes made after the [first version](https://github.com/safe-research/safenet-arbitration-bot/commit/4cce7186eeeed9c44128b0b6eb3acf4759e1ebc8): a deploy key instead of a GitHub App (#4), and explicit ruleset checks instead of `mergeable_state` (#5).

Steps (one PR each, stacked):

1. **CI:** run this repo's existing tests and a TypeScript type check on PRs.
2. **Release requirements:** the decision logic as pure, tested functions, not yet an action.
3. **`check-release-pr` action:** fetch the PR's state and apply the decision logic.
4. **`fast-forward-branch` action:** push the approved commit with a deploy key.
5. **Reusable workflow:** combine 3 and 4, with setup docs.
6. **Adopt it in this repo.**
7. **Cleanup:** remove this plan.

Not included: opening the release PR, syncing prod hotfixes back to dev, checking or changing repo settings, tagging releases, and migrating `safenet-arbitration-bot`.

---

## Architecture Decision

### A reusable workflow, called from two files per repo

```
PR from safe-research-dev:main ──► ci (pull_request) ─────────────────┐
                               └─► release-review (pull_request_review)┤ workflow_run
                                                 schedule / dispatch ──┤
                                                                       ▼
                    release.yml (caller, in each repo, on the default branch)
                                                                       │ uses:
                                                                       ▼
        safe-research/actions/.github/workflows/fast-forward-release.yml@<sha>
              check (read-only token) ──ready──► fast-forward (deploy key)
```

- Runs that a fork PR triggers get no secrets and a read-only token, so they can't move `main`. `workflow_run` runs from the prod repo's default branch and has the secrets. GitHub only accepts these triggers in the repo itself, so each repo needs its own caller file.
- The caller holds only triggers, permissions and the secret. All jobs and logic are in the reusable workflow, so a fix is a SHA bump in each repo.
- `release-review.yml` is a no-op workflow whose completion signals that a review was submitted. It has no logic to share, so it is copied, not called.
- The same files are in the dev and prod repo, since both have the same history. The jobs are skipped unless the repo's owner is `production-owner`.

### Logic in composite actions, loaded at the pinned commit

The current check is about 200 lines of bash inside YAML, without tests, and it guards writes to production `main`. It moves into script files so that it can be tested outside of a workflow run.

The scripts are written in **TypeScript and run on Node.js 26, without a build step**. Node.js loads `.ts` files directly by ignoring the types, and `node --test` runs `.ts` tests the same way. Node.js doesn't check the types, so CI runs `tsc --noEmit`.

GitHub's runner only offers Node.js 24 to actions, so `actions/github-script` can't use 26. Each action therefore installs Node.js 26 with `actions/setup-node` (pinned by SHA) and runs its script with `node`. This has these consequences:

- There is no ready-made API client. `check.ts` uses a small one of our own, built on `fetch`: requests, pagination, GraphQL, and an error for every failed response.
- Each job downloads Node.js if the runner doesn't have it cached.

- Only TypeScript syntax that can be erased is allowed (no `enum`, for example). `erasableSyntaxOnly` in `tsconfig.json` enforces it.
- The repo gets a `package.json` with development dependencies only (`typescript` and type packages). The actions themselves still run without installing anything.

`ai-review` stays JavaScript on `actions/github-script`, and so on Node.js 24. Changing it would be a separate change.

The reusable workflow checks out `${{ job.workflow_repository }}` at `${{ job.workflow_sha }}` and runs the actions from there. The SHA the caller pins therefore covers the workflow and its actions, and the workflow never has to reference its own repo by a second SHA. This checkout only contains this repo's code. The release PR's code is never checked out or run.

### Security properties that must not change

- The triggering run is never trusted. The PR is looked up and checked with the API.
- `check` uses a read-only token. Only a ready PR reaches the `fast-forward` job, which has the deploy key.
- `fast-forward` repeats the check and only continues if the PR is still ready at the same commit.
- The deploy key is a secret of the `fast-forward-release` environment, which only `main` can use.
- The push is a strict fast-forward. If prod `main` has commits the release lacks, the run fails visibly.
- The deploy key bypasses the ruleset on `main`, so **this check is what enforces the rules**. Anything it doesn't know how to check stops the run instead of being ignored.

### Alternatives Considered

- **Composite actions only, jobs in each repo:** the job split, environment, concurrency and recheck are security relevant and would be copied into every repo, where they can drift.
- **`actions/github-script` on Node.js 24:** comes with an API client and needs no Node.js setup, but Node.js 24 has been in maintenance since October 2026 (supported until April 2028), and we couldn't choose the version ourselves.
- **TypeScript compiled to a committed `dist/`:** the usual setup for TypeScript actions, but reviewers would have to trust generated code, and CI would have to check that it matches the source.
- **JavaScript with JSDoc types:** needs no Node.js support for TypeScript, but the types are harder to read and easier to leave out.
- **Keep the bash script inline in the reusable workflow:** the smallest change, but it stays untested, and the script is needed twice (check and recheck).
- **GitHub App instead of a deploy key:** already replaced in `safenet-arbitration-bot` (#4). A fast-forward creates no commit, so nothing needs signing, and a deploy key only reaches one repo.
- **A central job that syncs all repos:** one place to configure, but it needs one credential with write access to every prod repo.

---

## Tech Specs

### Files

```
.github/workflows/
  ci.yml                     # Phase 1, tests and type check
  fast-forward-release.yml   # Phase 5, reusable (workflow_call)
  release.yml                # Phase 6, this repo's caller
  release-review.yml         # Phase 6, this repo's review signal
package.json, package-lock.json, tsconfig.json   # Phase 1, development only
check-release-pr/
  action.yaml                # Phase 3
  requirements.ts            # Phase 2, pure decision logic
  check.ts                   # Phase 3, finds and checks the PR
  github.ts                  # Phase 3, small API client
  test/*.test.ts
fast-forward-branch/
  action.yaml                # Phase 4
  fast-forward.ts            # runs git
  test/*.test.ts
docs/release-sync.md         # Phase 5, setup and caller templates
```

### Reusable workflow `fast-forward-release.yml`

| Input | Default | Description |
| --- | --- | --- |
| `production-owner` | `safe-research` | Jobs only run in repos of this owner |
| `release-owner` | `safe-research-dev` | Owner of the repo that release PRs come from |
| `release-repo` | name of the calling repo | Only needed if the names differ between the orgs |
| `release-branch` | `main` | Head branch of the release PR |
| `base-branch` | `main` | Branch to fast-forward |
| `pr-number` | empty | PR to check, for manual runs. A string, since it is empty for the other triggers |

| Secret | Description |
| --- | --- |
| `DEPLOY_KEY` (required) | Private deploy key. The name must match the environment secret: GitHub then uses the environment's value in the job that sets `environment` |

The environment name `fast-forward-release` is fixed. For a `workflow_run` event, the `check` job runs if the triggering run

- was a `pull_request` run whose head is `release-branch` of a repo owned by `release-owner`, or
- was a successful `pull_request_review` run. Its head repo and branch didn't match in practice (`safenet-arbitration-bot` #5).

Filtering by event instead of by workflow name means that a repo's CI workflow can have any name. These filters only save runs; `check-release-pr` verifies the PR itself.

### Caller `release.yml`

```yaml
name: release
on:
  workflow_run:
    workflows: [ci, release-review] # the repo's CI workflows, and release-review
    types: [completed]
  schedule:
    - cron: "*/15 * * * *"
  workflow_dispatch:
    inputs:
      pr-number:
        description: Number of the release pull request
        required: true
        type: number
permissions: {}
jobs:
  fast-forward:
    permissions:
      checks: read
      contents: read
      pull-requests: read
      statuses: read
    uses: safe-research/actions/.github/workflows/fast-forward-release.yml@<sha>
    with:
      pr-number: ${{ inputs.pr-number }}
    secrets:
      DEPLOY_KEY: ${{ secrets.DEPLOY_KEY }}
```

The schedule covers checks by other apps that finish last, for which GitHub starts no workflow.

### `check-release-pr`

Inputs: `github-token`, `release-repo` (`owner/name`), `release-branch`, `base-branch`, `pr-number`, `head-sha`. Outputs: `ready`, `pr-number`, `head-sha`.

It finds the open release PR (by `pr-number`, else by head repo and branch, and by `head-sha` if given). The PR is ready if all of these hold:

| Requirement | Source |
| --- | --- |
| Open, not a draft, expected head repo, head branch and base branch | PR |
| No conflicts (`mergeable`, retried while GitHub computes it) | PR |
| Only known rule types on the base branch | Rulesets |
| Every check run and commit status of the head commit passed, required or not | Checks, statuses |
| Every required check is present, and from the required app | Rulesets |
| `reviewDecision` is `APPROVED`, or null if no review is required | GraphQL |
| Conversations resolved, if the rules require it | GraphQL |
| No reviewer's latest review requests changes | Reviews |
| Enough approvals **of the head commit** by people with write access: as many as the rules require, and at least one | Reviews, permissions |

"Not ready" is a successful run that logs the reason. An unknown rule type also logs a warning. API errors fail the run.

### `fast-forward-branch`

Inputs: `deploy-key`, `github-token`, `branch`, `pr-number`, `head-sha`. It fetches the branch and the PR head into a bare repo, stops if the PR has moved on, fails if the branch has diverged, and otherwise pushes without force. SSH host keys come from GitHub's `meta` API.

### Settings per prod repo (documented, not automated)

- A deploy key with write access. Its private key is the `DEPLOY_KEY` secret of the environment `fast-forward-release`, whose deployment branch policy only allows `main`.
- A ruleset on `main` that blocks direct updates, with deploy keys as the only bypass actor, and requires a PR with approvals and the CI checks. No classic branch protection, because the workflow's token can't read it.
- Actions settings that allow `safe-research/actions` and `actions/*`.

### Tests

- `requirements.ts`: one ready case, and one case per row of the table above that makes it not ready. Also stale approvals, approvals without write access, a dismissed approval, a required check from the wrong app, and an unknown rule type.
- `check.ts`, against a local fake HTTP server: PR lookup by number, by SHA and by branch; no match; `mergeable` null and then true; more than one page of results.
- `fast-forward.ts`, against local bare repos: fast-forward, already up to date, diverged, and a PR that has moved on.

---

## Implementation Phases

Each phase depends on the one before it in the stack. By content, Phase 4 is independent of 2 and 3, but the stacked strategy runs them in order.

### Phase 1: CI workflow

- **Depends on:** nothing. **Parallel:** no (stacked).
- Only tests this repo's own code. It is not part of the shared release sync, and other repos don't use it. Phase 6 needs it as well: its completion triggers this repo's release workflow.
- `ci.yml`, on `pull_request` and on `push` to `main`, runs `tsc --noEmit`, and the Node.js tests on 24 (used by `ai-review`) and 26 (used by the new actions). The test command also covers the `.ts` tests that later phases add.
- Files: `.github/workflows/ci.yml`, `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore`.

### Phase 2: Release requirements

- **Depends on:** Phase 1. **Parallel:** no (stacked).
- Only the decision logic and its tests. There is no `action.yaml` yet, so nothing can use it until Phase 3. It is a separate PR because it is the security-critical part and can be reviewed on its own.
- `requirements.ts`: takes the fetched data, returns ready or the reason why not. No API access.
- Files: `check-release-pr/requirements.ts`, its test.

### Phase 3: `check-release-pr` action

- **Depends on:** Phase 2. **Parallel:** no (stacked).
- Turns the logic of Phase 2 into a usable action: `check.ts` finds the PR, fetches the data and sets the outputs. `action.yaml` installs Node.js 26 and runs it. With tests and a README section.
- Files: `check-release-pr/{action.yaml,check.ts,github.ts}`, tests, `README.md`.

### Phase 4: `fast-forward-branch` action

- **Depends on:** Phase 1. **Parallel:** possible with 2 and 3 by content; in order because of stacking.
- `fast-forward.ts` and `action.yaml`, with tests and a README section.
- Files: `fast-forward-branch/*`, `README.md`.

### Phase 5: Reusable workflow and docs

- **Depends on:** Phases 3 and 4. **Parallel:** no.
- `fast-forward-release.yml` with the `check` and `fast-forward` jobs.
- `docs/release-sync.md`: how it works, the settings above, both files to copy, the first release (see below), and troubleshooting. Linked from the README.

### Phase 6: Adopt it in this repo

- **Depends on:** Phase 5. **Parallel:** no.
- `release.yml` calls the workflow with `./.github/workflows/fast-forward-release.yml`, so this repo always uses the version on its own `main`. `release-review.yml` is the copied signal.
- Files: `.github/workflows/{release,release-review}.yml`.

### Phase 7: Remove this plan

- **Depends on:** all other phases. **Parallel:** no.
- Delete `epics/2026_12_22_release_sync.md`.

---

## Open Questions and Assumptions

- **Required team reviewers (please confirm):** the ruleset on this repo's dev `main` uses `required_reviewers` (approval by a specific team). It isn't documented whether `reviewDecision` covers this, and the current workflow assumes it does. Proposal: stop with a warning if prod `main` has a non-empty `required_reviewers`, until a real PR shows that it is covered. If prod `main` uses that setting today, this would block releases, so tell us and we check it in Phase 2.
- **First release is manual:** `workflow_run` and `schedule` only use workflows on the default branch. The release that brings these files to a prod `main` has to be pushed there by someone who can bypass the ruleset. This applies to every repo that adopts the workflow, including this one.
- **End-to-end test only in prod:** the unit tests cover the decision and the push, but triggers, environment secret and deploy key only come together in a prod repo. The first real test is this repo's second release. `safenet-arbitration-bot` keeps its own workflows until then.
- **A broken release of this repo:** it uses its own workflow, so a bug on `main` can block its next release. The way out is the same manual push.
- **`v1` tag:** some repos use `safe-research/actions/...@v1`. Moving tags stays manual. The docs tell callers of this workflow to pin a commit SHA, because it receives a deploy key.
- **Settings we assume:** someone with admin access to `safe-research/actions` creates the environment, deploy key and ruleset before the first automated release.
- **Same repo name in both orgs:** assumed by default, `release-repo` overrides it.
