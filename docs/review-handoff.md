# Handing off out-of-scope findings

This guide expands on [`AGENTS.md`](../AGENTS.md#out-of-scope-findings-and-handoffs) and [`.github/pull_request_template.md`](../.github/pull_request_template.md) for contributions to `workbench-mcp`.

The goal is simple: any contributor or reviewer picking up a PR should be able to find the affected acceptance check, the single tracking issue, the next responsible role, and the next verification step without reading earlier conversations.

This workflow is lightweight by design. It does **not** add automated issue publishing, mandatory labels, or new CI gates.

## Before filing or reporting

1. **Search open and closed issues and existing PRs first.** Use a single tracking issue for each distinct fix.
2. **Keep independent evidence in the review.** Even when an issue already exists, record what you observed (symptom, revision, and impact) in your PR or review comment and link the existing issue instead of opening a duplicate or dropping reproduction context.
3. **Classify each finding clearly:**
   - **New regression** — introduced by the current PR's diff. Fix before merge or block approval.
   - **Pre-existing blocker** — reproduces on the base branch or another surface and blocks an acceptance or end-to-end check. Link the single tracking issue and keep the affected check explicitly open until verified.
   - **Non-blocking observation** — actionable cleanup, docs gap, or improvement that does not block merge. Reference an existing issue or file one focused issue.
4. **Include every handoff field** so the next reader needs no chat history:
   - **Classification** (`New regression`, `Pre-existing blocker`, or `Non-blocking observation`)
   - **Symptom** (observable error, command, or failure mode)
   - **Affected revision** (commit SHA, branch, or base revision)
   - **Impact** (which acceptance check, workflow, or surface is affected)
   - **Tracking link** (single existing issue/PR or newly created issue)
   - **Next responsible role** (for example: PR author, issue assignee, reviewer, or maintainer)
   - **Next check** (concrete verification step and pass criterion)

## Submitting findings across browser, tools, and PR updates

| Submission path | How to handle out-of-scope findings | When there are no findings |
| --- | --- | --- |
| **New PR in browser** | GitHub pre-fills [`.github/pull_request_template.md`](../.github/pull_request_template.md). Fill in `## Follow-ups` with sanitized entries. | Delete the entire `## Follow-ups` section; do not leave placeholder text. |
| **New PR via tools** (`finish_task` `pr_body`, `create_pull_request` `body`, `gh pr create --body ...`) | A supplied body bypasses the PR template. Add `## Follow-ups` directly in the submitted body, preserving the first-line agent signature (`[client/model · <short-sha>]`) and `Refs`/`Closes #<issue>` link. | Omit `## Follow-ups` completely. No placeholder text and no extra tool call. |
| **Late finding on an existing PR** | `finish_task` reuses an existing open PR without replacing its description. Do **not** rely on `finish_task` to edit the PR body, and do not duplicate the finding across channels. Post the finding once in the existing PR discussion (comment or review) and link the tracking issue. | Take no extra action. |
| **Workspaces with an enabled relay** (`profile.relay: true`) | Post the handoff once in the PR discussion using a recognized marker (for example `[handoff #<issue>]`), and add or update a single matching checklist item in the target issue's `## Current relay` (`Cross-issue todo`) referencing the PR or comment permalink. | Do not add empty handoff lines or placeholder items to `Cross-issue todo`. |

## Worked examples (sanitized)

All examples below use neutral placeholder issue numbers, commit SHAs, and repository names.

### Example 1: Two independent reports referencing one existing issue

Issue `#104` already tracks a pre-existing failure where build-backed tests cannot find `node_modules` inside a fresh external worktree. Two contributors encounter it while working on separate PRs (`#112` and `#114`). Both search existing issues first, avoid opening a duplicate, and keep their own independent evidence in their respective PR and review.

**Report A — Author's `## Follow-ups` in new PR `#112` (tool-based `pr_body`):**

```markdown
[client/model · 7c8d9e0]

## Summary

- Add request validation tests for backend URLs.

Closes #111

## Verification

- `npm test` passed after installing dependencies inside the external worktree.

## Follow-ups

- **Pre-existing blocker — `#104`:**
  - **Symptom:** Build-backed tests in `npm test` fail with `Could not locate node_modules` in a freshly created external worktree.
  - **Affected revision:** `a1b2c3d` (base of PR `#112`, external worktree)
  - **Impact:** Blocks running the full test suite in an external worktree until `npm ci` is run locally.
  - **Tracking link:** `#104`
  - **Next responsible role:** Assignee of `#104`
  - **Next check:** Update external worktree guidance or dependency lookup for `#104`, then verify `npm test` passes from a fresh external worktree.
```

**Report B — Reviewer's comment on existing PR `#114` (independent evidence, same single issue `#104`):**

```markdown
### Follow-up (Pre-existing blocker — `#104`)

- **Symptom:** Independently reproduced `Could not locate node_modules` in a fresh external worktree while reviewing PR `#114`; running `npm ci` inside that worktree resolved the local test run.
- **Affected revision:** `e4f5a6b` (PR `#114` head, external worktree)
- **Impact:** Confirms PR `#114` did not introduce a regression; `#104` remains the single tracking issue for the external worktree dependency gap (no duplicate issue filed).
- **Tracking link:** `#104`
- **Next responsible role:** Assignee of `#104`
- **Next check:** Validate the `#104` fix in a clean external worktree without pre-installed `node_modules` and confirm `npm test` passes.
```

### Example 2: Blocker remaining open for end-to-end verification after a related PR merges

Issue `#108` tracks a deployment guide whose final acceptance criterion is a live end-to-end smoke test. During PR `#112` review, a pre-existing `health_check` syntax bug (`#115`) is reproduced on `#112`'s base revision (`a1b2c3d`). A focused fix PR `#118` merges at `9f8e7d6` and closes `#115`, but **`#108`'s end-to-end smoke test stays open** until verified against the updated live deployment.

**Late finding / merge handoff posted once in PR `#118` discussion:**

```markdown
### Follow-up (Pre-existing blocker — `#108` end-to-end verification still open)

- **Symptom:** `health_check` exited with a Python syntax error when metadata contained an unescaped quote, reproducing on the base of PR `#112` (`a1b2c3d`).
- **Affected revision:** Reproduced on `a1b2c3d`; fix merged in PR `#118` (`9f8e7d6`).
- **Impact:** Closing `#115` via PR `#118` resolves the code bug but does not complete the final live smoke test for `#108`.
- **Tracking link:** `#115` (closed by PR `#118`) and `#108` (open for end-to-end verification)
- **Next responsible role:** Maintainer / `#108` reviewer
- **Next check:** Deploy `master` at or after `9f8e7d6`, run `/readyz` and authenticated `health_check` on the deployed Worker, and record redacted pass evidence on `#108` before closing `#108`.

[handoff #108] Re-run live health_check end-to-end smoke test after PR #118 merges at 9f8e7d6
```

**Optional enabled-relay entry on target issue `#108` (`profile.relay: true`):**

While live verification is pending, keep the single checklist item unchecked (`- [ ]`) so `health_check` reports it as pending verification:

```markdown
## Current relay r2
- Current holder: maintainer
### Cross-issue todo
- [ ] [handoff #108] Re-run live health_check end-to-end smoke test after PR #118 merges at 9f8e7d6 (https://github.com/example-owner/project-a/pull/118#pullrequestreview-1)
```

After the live smoke test succeeds, update that same checklist item in place with concrete evidence rather than adding a second entry:

```markdown
## Current relay r3
- Current holder: maintainer
### Cross-issue todo
- [x] [handoff #108] Re-run live health_check end-to-end smoke test after PR #118 merges at 9f8e7d6 — verified live end-to-end at 9f8e7d6 (https://github.com/example-owner/project-a/pull/118#pullrequestreview-1)
```

## Security and privacy

- Sanitize every public handoff: use neutral placeholders and redacted summaries instead of tokens, private URLs, personal emails, or internal hostnames.
- Route undisclosed security vulnerabilities through a **confidential channel** (such as GitHub Private Vulnerability Reporting or private maintainer contact). Never disclose exploit paths, secret material, or unpatched vulnerabilities in public PR descriptions, reviews, or issues.
