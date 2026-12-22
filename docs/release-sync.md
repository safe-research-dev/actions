# Release sync

Development happens in `safe-research-dev/<repo>` (the dev repo). Releases live in `safe-research/<repo>` (the prod repo). The reusable workflow [`fast-forward-release`](../.github/workflows/fast-forward-release.yml) moves prod `main` to exactly the approved commit of dev `main`. There is no merge commit, so both branches keep the same history.

## How a release works

1. Open a pull request from dev `main` to prod `main`.
2. Wait for CI, and get an approval in the prod repo.
3. The workflow fast-forwards prod `main`, and GitHub marks the pull request as merged. Don't use the merge button.

The pull request is released only if [`check-release-pr`](../README.md#check-release-pr) finds it ready. Among other things, every check of its head commit must pass, required or not. At least one person with write access must have approved that exact commit, so a new commit needs a new approval.

If prod `main` has commits that dev `main` lacks, such as a hotfix, the release fails. Bring them into dev `main` first, with a merge commit. A squash or rebase merge creates new commits and doesn't help.

## Set up the prod repo

Do this before the first release.

- [ ] Create a key pair: `ssh-keygen -t ed25519 -N "" -C fast-forward-release -f release-deploy-key`
- [ ] Add `release-deploy-key.pub` as a deploy key of the prod repo, with **Allow write access**.
- [ ] Create the environment `fast-forward-release`. Limit its deployment branches to `main`, which must be the default branch.
- [ ] Add the content of `release-deploy-key` as the environment secret `DEPLOY_KEY`. Don't add it as a repository or organization secret. Then delete both key files. Whoever has the private key can push to `main` without any of these checks.
- [ ] Add a ruleset for `main`:
  - **Restrict updates**, **Restrict deletions** and **Block force pushes**.
  - **Require a pull request before merging**, with at least one approval. Dismiss stale approvals when commits are pushed: code owner approvals are only checked through GitHub's review decision.
  - **Require status checks to pass before merging**, with your CI checks.
  - Deploy keys as the only bypass actor.
- [ ] Don't use classic branch protection on `main`. The workflow can't read it, so it doesn't check it.
- [ ] In the Actions settings, allow `safe-research/actions` and `actions/*`.

Some rules stop every release with a warning, because the workflow can't check them. Examples are **Require linear history**, required reviews by specific teams (`required_reviewers`), **Require merge queue**, and any rule type it doesn't know. This also applies to organization rulesets.

The workflow doesn't check commit signatures. If you require signed commits, do it in a ruleset that deploy keys can't bypass, for example an organization ruleset.

## Add the two workflow files

Both repos need both files, and the CI workflows they refer to, because they have the same history. The jobs only run in the prod repo.

`.github/workflows/release.yml`:

```yaml
name: release
on:
  workflow_run:
    workflows: [ci, release-review] # the repo's CI workflows, and release-review
    types: [completed]
  schedule: # finds the open release pull request itself, in case an event was missed or a run failed
    - cron: "*/15 * * * *"
  workflow_dispatch:
    inputs:
      pr-number:
        description: Number of the release pull request
        required: true
        type: string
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

In `workflows:`, replace `ci` with the names of your own CI workflows. Replace `<sha>` with a full commit SHA of this repository. Don't use a branch or tag: the workflow receives a deploy key, and a branch or tag can be moved.

`.github/workflows/release-review.yml` does nothing itself. When it completes, `release.yml` runs and sees the new review.

```yaml
name: release-review
on:
  pull_request_review:
    types: [submitted]
permissions: {}
jobs:
  relay:
    if: >-
      github.repository_owner == 'safe-research'
      && github.event.pull_request.head.repo.owner.login == 'safe-research-dev'
      && github.event.pull_request.head.ref == 'main'
    runs-on: ubuntu-latest
    steps:
      - run: echo "Review submitted."
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `production-owner` | `safe-research` | Jobs only run in repositories of this owner |
| `release-owner` | `safe-research-dev` | Owner of the repository that release pull requests come from |
| `release-repo` | `<release-owner>/<name of the calling repo>` | `owner/name`, only needed if the names differ. Its owner must be `release-owner` |
| `release-branch` | `main` | Head branch of the release pull request |
| `base-branch` | `main` | Branch to fast-forward |
| `pr-number` | empty | Pull request to check, for manual runs. If empty, the workflow looks for the open pull request from the release branch |

The secret `DEPLOY_KEY` is required. If you change owners or branches, change `release-review.yml` to match.

## First release

`workflow_run` and `schedule` only use workflows on the default branch. So the release that brings these files to prod `main` can't release itself. Get its pull request approved, then push it by hand:

```sh
git push git@github.com:safe-research/<repo>.git <head-sha>:refs/heads/main
```

The ruleset blocks this push, so it must be done by someone who can bypass it, for example by adding them to the bypass list for this one push.

## Troubleshooting

- **Nothing happens:** open the latest `release` run. The log of the `check` job says why the pull request isn't ready. A run that isn't ready still succeeds.
- **Retry:** run `release` manually (`workflow_dispatch`) with the pull request number, or wait for the schedule, every 15 minutes.
- **No scheduled runs:** GitHub disables schedules in forks by default, and in public repositories after 60 days without activity. Enable the workflow again.
- **Diverged:** prod `main` has commits that the release lacks. Bring them into dev `main`, then approve the new head commit.
- **Push refused:** `main` moved during the run (retry), or the deploy key lacks write access or isn't a bypass actor of every ruleset that blocks the push.
- **`deploy-key is empty`:** add `DEPLOY_KEY` to the `fast-forward-release` environment, not only to the repository.
