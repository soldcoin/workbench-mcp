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

Keep each PR focused on its tracked issue. Hand off actionable out-of-scope findings so the next contributor can locate the affected check, single tracking issue, responsible role, and verification step without reading earlier conversations. See [`docs/review-handoff.md`](docs/review-handoff.md) for worked examples.

- **Search first, one issue per fix:** Check open and closed issues and existing PRs first. Use a single issue for each distinct fix; when one exists, link it instead of filing a duplicate and keep your independent evidence in the review or `## Follow-ups` entry.
- **Classify each finding (keep cause and impact separate):**
  - **New regression:** introduced by the current PR's diff.
  - **Pre-existing blocker:** supported by evidence matched to the PR's target base revision under the same conditions (or cited baseline evidence) showing the issue predates the change **and** blocks a named acceptance or end-to-end check. Never label a new regression or an unrelated historical issue as a pre-existing blocker; if you only tested the PR head without matching base evidence, limit your claim to the observed result instead of ruling out a regression.
  - **Non-blocking observation:** actionable cleanup, docs gap, or pre-existing issue that does not block merge or a named check.
- **Required fields:** State classification, **symptom**, **affected revision** (SHA/branch/base), **impact**, **tracking link** (plain `#NNN` references or sanitized Markdown links, not inline code), **next responsible role**, and **next check**.
- **New PRs (browser and tool-based):** Browser PRs pre-fill [`.github/pull_request_template.md`](.github/pull_request_template.md). Tool-based submissions (`finish_task` `pr_body`, `create_pull_request` `body`, `gh pr create --body ...`) supply the PR description directly and bypass the template — include `## Follow-ups` directly in that body when you have findings (preserving line-1 agent signature and `Refs`/`Closes #<issue>`). When there are **no** findings, omit `## Follow-ups` completely (no placeholder text and no extra tool call).
- **Existing PR updates and late findings:** `finish_task` reuses an existing open PR without replacing its description. Post late findings once in the PR discussion (comment or review) and link the tracking issue without duplicating across channels. With an enabled relay (`profile.relay: true`), also add or update the single matching `Cross-issue todo` item in the target issue's `## Current relay` card with the PR/comment permalink.
- **Sanitization, security, and scope:** Keep public reports sanitized. Route undisclosed security vulnerabilities through a confidential channel (GitHub Private Vulnerability Reporting or private maintainer contact), never public PRs, reviews, or issues. Add no automated issue publication, mandatory labels, or new CI gates.
