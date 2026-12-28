<!--
AI agents: place your model signature on line 1 (replacing this comment, for example: `[client/model · <short-sha>]`) and link the tracked issue with `Closes #NNN` or `Refs #NNN` (using the actual issue number).
Tool-based PR submissions (`finish_task` `pr_body`, `create_pull_request` `body`, `gh pr create --body ...`) bypass this template: include `## Follow-ups` directly in the submitted body only when you have out-of-scope findings.
Updating an existing PR: `finish_task` reuses an existing open PR without replacing its description. Record late findings once in the existing PR discussion (comment or review) and, in workspaces with an enabled relay (`profile.relay: true`), update the single matching `Cross-issue todo` item in the target issue's `## Current relay` card instead of duplicating it.
Security: route undisclosed vulnerabilities through a confidential channel (such as GitHub Private Vulnerability Reporting or private maintainer contact), never in public PRs, reviews, or issues.
-->

## Summary

- Summarize what changed and why.
- Note configuration changes, behavioral differences, or trade-offs if applicable.

Refs #NNN

## Verification

- [ ] `npm test` passes
- Record any additional local, build, or live checks performed (and any checks still pending).

## Follow-ups

_Optional: delete this entire section if there are no actionable out-of-scope findings (no placeholder text or extra tool calls needed). Check open and closed issues and existing PRs first, keep independent evidence in the review, use one issue per distinct fix, and keep cause and impact separate: only classify a finding as a pre-existing blocker when matching target-base evidence shows it predates the PR and blocks a named acceptance or end-to-end check. Write issue links as plain `#NNN` references (not inline code) or sanitized Markdown links so GitHub renders clickable links. See `AGENTS.md` ("Out-of-Scope Findings and Handoffs") and `docs/review-handoff.md` for browser, tool-based, late-finding, and relay guidance._

- **Pre-existing blocker — #115:**
  - **Symptom:** `health_check` exits with a Python syntax error when repository metadata contains an unescaped quote; reproduced on target base `a1b2c3d` and PR #112 head `7c8d9e0` under the same check.
  - **Affected revision:** `a1b2c3d` (base of PR #112) and `7c8d9e0` (PR #112 head)
  - **Impact:** Blocks the final live smoke test in #108.
  - **Tracking link:** #115 (fix) / #108 (end-to-end check)
  - **Next responsible role:** Maintainer / #108 reviewer
  - **Next check:** Deploy `master` after #115 merges, run `/readyz` and authenticated `health_check` on the updated Worker, and record redacted pass evidence on #108 before closing #108.
