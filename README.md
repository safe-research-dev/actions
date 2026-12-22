# Safe Research Actions

[Composite GitHub Actions](https://docs.github.com/en/actions/sharing-automations/creating-actions/creating-a-composite-action) and [reusable workflows](#reusable-workflows) shared across Safe Research repositories.

Each action lives in its own top-level directory and is self-contained, so it can be referenced remotely or copied 1:1 into another repository (e.g. under `.github/actions/<name>`). The exceptions are `check-release-pr` and `fast-forward-branch`, which share code in `lib`.

```yaml
- uses: safe-research/actions/<action>@<ref>
```

Pin `<ref>` to a commit SHA (or a tag) rather than `main` for reproducible builds.

## Reusable workflows

### `fast-forward-release`

Fast-forwards `main` of a production repository to the release pull request from its development repository, once that is approved and green. It pushes with a deploy key and adds no merge commit. See [Release sync](docs/release-sync.md) for the setup and the files to copy.

## Actions

| Action | Description |
| --- | --- |
| [`ai-review`](#ai-review) | Reviews a PR with the `review-pr` skill in a read-only agent loop over an OpenAI-compatible chat completions API and posts the report as a PR review |
| [`check-release-pr`](#check-release-pr) | Checks whether a cross-fork release PR meets every requirement to fast-forward its base branch to it |
| [`fast-forward-branch`](#fast-forward-branch) | Fast-forwards a branch to the head commit of a PR, pushing with a deploy key |
| [`install-cargo-llvm-cov`](#install-cargo-llvm-cov) | Installs a pinned, checksum-verified `cargo-llvm-cov` binary plus `llvm-tools-preview` |
| [`install-just`](#install-just) | Installs a pinned, checksum-verified `just` binary |
| [`install-lcov`](#install-lcov) | Builds and caches a pinned version of LCOV |
| [`post-comment`](#post-comment) | Creates or updates a PR/issue comment, identified by a marker string |

### `ai-review`

Runs the [`review-pr`](https://github.com/safe-research/agents/tree/main/skills/review-pr) skill from [`safe-research/agents`](https://github.com/safe-research/agents) in a small tool-calling agent loop:

1. The PR head (with full history) is checked out to `.ai-review/pr` and `safe-research/agents` at `skills-ref` to `.ai-review/agents`, both with `persist-credentials: false`.
2. The system prompt is assembled from an environment preamble (PR metadata, how the skill's shell commands map to the tools), the body of `skill`, and an index of the other skills, which the model can read on demand.
3. The model explores the checkout with read-only tools until it calls `submit_review` with its Markdown report: `read_file`, `list_files`, `grep` (`git grep`), and `git` (only `diff`, `log`, `show`, `merge-base`, `rev-parse`, `cat-file -e`, `ls-files`, `status`). Paths are confined to the two checkouts; there is no shell and no network access, and the tools never see `github-token`. After `max-turns` turns the model is asked to submit what it has.
4. The report is posted as a `COMMENT` review under a `## <title>` heading. The `<file hash>` placeholders in its "Files changed" links are filled in with the SHA-256 of the linked path.

If a model request fails, it is retried with `fallback-model`, and the rest of the review continues on that model. The turn count and token usage are written to the job summary.

The log shows the progress: each step, and for every turn the model, the token usage and the tool calls with the size of their output. With [debug logging](https://docs.github.com/en/actions/monitoring-and-troubleshooting-workflows/troubleshooting-workflows/enabling-debug-logging) enabled, the details are logged as well: the system prompt, the full tool output, and the raw model responses.

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | yes | | API key for the OpenAI-compatible endpoint |
| `endpoint` | no | `https://generativelanguage.googleapis.com/v1beta/openai/` | Base URL of the API; `/chat/completions` is appended. Must support tool calling |
| `model` | no | `gemini-3.6-flash` | Model used for the review |
| `fallback-model` | no | `gemini-3.5-flash-lite` | Model to continue with on error; set empty to disable |
| `github-token` | no | `${{ github.token }}` | Token used to check out and read the PR and post the review |
| `pr-number` | no | `${{ github.event.pull_request.number }}` | PR to review |
| `title` | no | `AI Code Review` | Heading of the posted review (useful with multiple reviewers) |
| `skills-ref` | no | pinned commit | Commit SHA of `safe-research/agents` to load the skills from |
| `skill` | no | `review-pr` | Skill whose instructions define the review |
| `max-turns` | no | `40` | Maximum number of agent turns (model requests) before the report is requested |

Requires `contents: read` and `pull-requests: write` permissions. Because the action checks out the PR's code (it only reads it, nothing is executed), don't run it on `pull_request_target`; fork PRs without access to the API key secret can't be reviewed.

```yaml
on:
  pull_request:
    types: [opened, reopened]
  workflow_dispatch:
    inputs:
      pr-number:
        required: true

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: safe-research/actions/ai-review@<ref>
        with:
          api-key: ${{ secrets.GEMINI_API_KEY }}
          pr-number: ${{ inputs.pr-number || github.event.pull_request.number }}
          title: "Gemini Code Review"
```

For Gemini, get an API key from [Google AI Studio](https://aistudio.google.com/app/apikey). Any other OpenAI-compatible server works by setting `endpoint` and the model inputs (e.g. a self-hosted server reached via [`tailscale/github-action`](https://github.com/tailscale/github-action)).

#### Local testing

`local-test.js` runs the review against a real PR but prints the review and job summary instead of posting them. It needs a local checkout of the PR head (with the base commit available) and of `safe-research/agents`:

```sh
git -C ../repo fetch origin pull/123/head && git -C ../repo checkout FETCH_HEAD
REPO=owner/repo PR_NUMBER=123 REPO_PATH=../repo SKILLS_PATH=../agents \
API_KEY=... API_ENDPOINT=https://generativelanguage.googleapis.com/v1beta/openai/ \
MODEL=gemini-3.6-flash FALLBACK_MODEL=gemini-3.5-flash-lite \
node ai-review/local-test.js
```

`SKILL` and `MAX_TURNS` are read from the environment as well. `DEBUG=1` also prints the details: the system prompt, the full output of every tool call, and the raw model responses. Set `GITHUB_TOKEN` to avoid GitHub's unauthenticated rate limit.

Instead of passing the variables on the command line, you can put them in a `.env` file (one `KEY=value` per line) in the directory you run the script from; it's ignored by git. Variables set in the shell take precedence over the file:

```sh
cat > .env <<'EOF'
REPO=owner/repo
REPO_PATH=../repo
SKILLS_PATH=../agents
API_KEY=...
API_ENDPOINT=https://generativelanguage.googleapis.com/v1beta/openai/
MODEL=gemini-3.6-flash
EOF
PR_NUMBER=123 node ai-review/local-test.js
```

Unit tests use the built-in Node.js test runner (no dependencies required):

```sh
node --test 'ai-review/test/*.test.js'
```

### `check-release-pr`

Decides whether a release pull request from another repository (e.g. of the development organization) may be fast-forwarded onto its base branch. It only reads. The action is meant to be used through the reusable workflow [`fast-forward-release`](#fast-forward-release), which checks again and pushes the approved commit; it is not useful on its own.

It takes the pull request from `pr-number`, or else searches the open one from `release-repo`'s `release-branch` into `base-branch`. The pull request is ready if all of these hold:

- It is open, not a draft, without conflicts, and has the expected head repository, head branch, base branch and, if `head-sha` is given, head commit.
- The rulesets of `base-branch` only have rules of types that the action checks, and no `required_reviewers`. Classic branch protection is not checked.
- Every check run and commit status of the head commit passed, required or not, and every required check is present, from the required app.
- GitHub's review decision is approved (or the rules require no review), and conversations are resolved if the rules require it.
- No reviewer's latest review requests changes, and people with write access approved the head commit itself: as many as the rules require, and at least one.

A pull request that isn't ready, or no matching one, is a successful run that logs the reason and sets no output. An unknown rule type or `required_reviewers` also logs a warning. API errors fail the run.

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `github-token` | no | `${{ github.token }}` | Token used to read the pull request |
| `release-repo` | yes | | Repository (`owner/name`) that release pull requests come from |
| `release-branch` | no | `main` | Head branch of the release pull request |
| `base-branch` | no | `main` | Branch that the release pull request targets |
| `pr-number` | no | `""` | Pull request to check; searched if empty |
| `head-sha` | no | `""` | Only consider a pull request with this head commit |

| Output | Description |
| --- | --- |
| `ready` | `true` if the pull request is ready, otherwise empty |
| `pr-number` | Number of the ready pull request |
| `head-sha` | Head commit of the ready pull request |

Requires `checks: read`, `contents: read`, `pull-requests: read` and `statuses: read` permissions. It sets up Node.js 26, which stays on the `PATH` for later steps of the job.

### `fast-forward-branch`

Fast-forwards `branch` of the calling repository to `head-sha`, the head commit of the pull request `pr-number`, without a merge commit. It is meant to be used through the reusable workflow [`fast-forward-release`](#fast-forward-release).

**It doesn't check the pull request.** The caller must check it first with [`check-release-pr`](#check-release-pr) and pass the PR number and head commit that were found ready.

It pushes over SSH with a deploy key and only trusts the host keys that GitHub publishes on its `meta` API endpoint. The deploy key must have write access and, if a ruleset blocks updates of `branch`, must be allowed to bypass it. Nothing is checked out, so no code of the pull request runs.

- If the head of the pull request is no longer `head-sha`, or `branch` is already at it, the run succeeds without a push.
- If `branch` has commits that `head-sha` doesn't, the run fails. Bring the release up to date first.
- The push is never forced. If it is refused, e.g. because `branch` moved in the meantime, the run fails.

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `deploy-key` | yes | | Private SSH deploy key of the repository |
| `github-token` | no | `${{ github.token }}` | Token used to read GitHub's SSH host keys |
| `branch` | no | `main` | Branch to fast-forward |
| `pr-number` | yes | | Pull request whose head the branch is fast-forwarded to |
| `head-sha` | yes | | Head commit of the pull request that was checked |

It needs no permissions of `github-token`. It sets up Node.js 26, which stays on the `PATH` for later steps of the job.

### `install-cargo-llvm-cov`

Installs `cargo-llvm-cov` v0.8.7 (x86_64 Linux, musl build) into `~/.cargo/bin` after verifying its SHA-256 checksum, and adds the `llvm-tools-preview` component to the active Rust toolchain. No inputs; requires `rustup`.

```yaml
- uses: safe-research/actions/install-cargo-llvm-cov@<ref>
```

### `install-just`

Installs [`just`](https://github.com/casey/just) into `/usr/local/bin` from a GitHub release after verifying its SHA-256 checksum, avoiding flaky `apt-get` installs.

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `version` | no | `1.58.0` | `just` version to install |
| `arch-suffix` | no | `x86_64-unknown-linux-musl` | Release asset target suffix |
| `sha256` | no | checksum of the default version | Expected SHA-256 of the release archive |

When changing `version` or `arch-suffix`, `sha256` must be updated too.

```yaml
- uses: safe-research/actions/install-just@<ref>
```

### `install-lcov`

Builds LCOV 1.16 from source (the `apt-get` version is faulty), installs it into `~/.lcov`, caches it with `actions/cache`, and adds `~/.lcov/bin` to `PATH`. No inputs.

```yaml
- uses: safe-research/actions/install-lcov@<ref>
```

### `post-comment`

Posts a comment on a PR or issue. If `marker` is set and an existing comment contains it, that comment is updated instead — handy for sticky reports such as coverage summaries (e.g. use an HTML comment like `<!-- coverage-report -->` as the marker and include it in the content).

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `github-token` | yes | | Token used to post the comment |
| `issue-number` | yes | | PR/issue number to comment on |
| `content` | no | `""` | Markdown body of the comment |
| `content-file` | no | `""` | Path to a file with the body (takes precedence over `content`) |
| `marker` | no | `""` | Unique string used to find and update an existing comment |

One of `content` or `content-file` must be non-empty. Requires `pull-requests: write` (or `issues: write`).

```yaml
- uses: safe-research/actions/post-comment@<ref>
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    issue-number: ${{ github.event.pull_request.number }}
    content-file: coverage-report.md
    marker: "<!-- coverage-report -->"
```

## Development

Run the type check and all tests, as CI does (Node.js 24 or later; CI tests on 24 and 26):

```sh
npm ci
npm run typecheck
npm test
```
