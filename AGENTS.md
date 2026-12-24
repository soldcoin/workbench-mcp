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
