# AGENTS.md

Collaboration charter for human contributors and AI coding agents working on `workbench-mcp`.

## Core Principles

1. **English-only repository**
   - All source code, comments, documentation, tests, commit messages, pull requests, and issue descriptions must be written strictly in English.
   - Do not introduce non-English text in repository files.

2. **Strict privacy and de-identification**
   - Never commit personal domains, private repository names, personal email addresses, machine hostnames, IP addresses, API keys, tokens, or personal workflow artifacts.
   - All operator-specific configuration belongs in Cloudflare Worker secrets or local `.dev.vars` (gitignored).
   - Documentation, tests, and `.dev.vars.example` must use neutral placeholders only (e.g. `example-owner`, `project-a`, `workbench.example.com`, `dev@example.com`).

3. **Out-of-the-box usability and zero regression**
   - Keep the Worker plain ESM with minimal dependencies and clear setup instructions.
   - Preserve backward compatibility for existing environment variable configurations; validate invalid external configuration fail-closed with actionable error messages.
   - Keep `README.md`, `.dev.vars.example`, and `cloudflare.config.ts` in sync whenever environment variables or deployment steps change.

## Development and Verification

- Run the full test suite before opening or updating a pull request:
  ```sh
  npm test
  ```
- Every new feature, backend, or bug fix must include unit tests under `tests/` and leave `npm test` green.
- Prefer small, focused modules and explicit error handling over implicit fallbacks.

## Branch, Commit, and PR Workflow

- **Never push directly to `master`**, and **never self-merge** pull requests. Always open a PR against `master` and wait for maintainer review.
- Use descriptive branch names (e.g. `feat/<slug>`, `fix/<slug>`, `docs/<slug>`).
- Include clear commit messages; when an AI agent authors a commit or PR, identify the model in the PR description header (e.g. `[client/model · <short-sha>]`) and link the tracked issue with `Closes #<issue>` or `Refs #<issue>`.
- Keep PR descriptions concrete: summarize what changed, how to enable or configure it, any behavioral differences or trade-offs, and the test results.

## Out-of-Scope Findings and Handoffs

Keep each PR focused on its tracked issue. When development, review, or verification turns up an actionable out-of-scope finding, hand it off explicitly so the next contributor can locate the affected acceptance check, tracking issue, responsible role, and verification step without reading earlier conversations. See [`docs/review-handoff.md`](docs/review-handoff.md) for worked examples.

- **Search first, one issue per fix:** Check open and closed issues and existing PRs before filing a new issue. Use a single issue for each distinct fix. When an issue already exists, reference it instead of opening a duplicate and keep your independent evidence (observed symptom, affected revision, and impact) in the review or `## Follow-ups` entry.
- **Classify each finding:** Distinguish **new regressions** (introduced by the current PR), **pre-existing blockers** (reproducing on the base branch or blocking an acceptance/end-to-end check), and **non-blocking observations**.
- **Required handoff details:** State the classification, **symptom**, **affected revision** (commit SHA, branch, or base), **impact**, **tracking link**, **next responsible role**, and **next check**.
- **New PRs (browser and tool-based):**
  - Browser submissions pre-fill [`.github/pull_request_template.md`](.github/pull_request_template.md). Keep the optional `## Follow-ups` section only when there are actionable findings; otherwise remove it.
  - Tool-based submissions (`finish_task` `pr_body`, `create_pull_request` `body`, `gh pr create --body ...`) supply the PR description directly and bypass the template. Include `## Follow-ups` directly in that body when you have findings (preserving the first-line agent signature and `Refs`/`Closes #<issue>` link).
  - When a task has **no** out-of-scope findings, omit `## Follow-ups` completely — no placeholder text and no extra tool call.
- **Updates to an existing PR and late findings:** `finish_task` reuses an existing open PR without replacing its description. Do not rely on `finish_task` to edit the PR body, and do not duplicate findings across channels. Post late findings once in the existing PR discussion (comment or review) and link the tracking issue. In workspaces with an enabled relay (`profile.relay: true`), add or update the single matching checklist item in the target issue's `## Current relay` (`Cross-issue todo`) referencing the PR/comment permalink without duplicating it.
- **Sanitization, security, and scope:** Keep public reports sanitized. Route undisclosed security vulnerabilities through a confidential channel (such as GitHub Private Vulnerability Reporting or private maintainer contact), never public PRs, reviews, or issues. Do not add automated issue publication, mandatory labels, or new CI gates.
