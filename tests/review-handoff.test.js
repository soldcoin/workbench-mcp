import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PY_BUNDLE_HELPERS, PY_HEALTH_CHECK_HELPERS } from "../src/bundle-helpers.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relPath) {
  return readFileSync(resolve(REPO_ROOT, relPath), "utf8").replaceAll("\r\n", "\n");
}

function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-");
}

function extractHeadings(markdown) {
  const headings = new Set();
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^#{1,6}\s+(.+)$/);
    if (match) headings.add(slugifyHeading(match[1]));
  }
  return headings;
}

function runPython(code, extraEnv = {}) {
  const res = spawnSync("python3", ["-c", code], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
  assert.equal(res.status, 0, `python failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

const agents = readRepoFile("AGENTS.md");
const prTemplate = readRepoFile(".github/pull_request_template.md");
const handoffGuide = readRepoFile("docs/review-handoff.md");
const toolsSource = readRepoFile("src/tools.js");

test("AGENTS.md fits completely inside default start_task and task_context charter excerpts", () => {
  const capMatches = [
    ...toolsSource.matchAll(/## charter AGENTS\.md \(excerpt\)[^\n]*cap\(p\.read_text\(errors='replace'\),\s*(\d+)\)/g),
  ];
  assert.equal(capMatches.length, 2, "expected start_task and task_context charter excerpt caps");
  const minCap = Math.min(...capMatches.map((m) => Number(m[1])));
  assert.ok(agents.length <= minCap, `AGENTS.md (${agents.length} chars) exceeds default excerpt cap (${minCap})`);

  const excerpt = runPython(
    [
      ...PY_BUNDLE_HELPERS,
      "import os, sys",
      `sys.stdout.write(cap(os.environ['TEST_CHARTER'], ${minCap}))`,
    ].join("\n"),
    { TEST_CHARTER: agents },
  );
  assert.equal(excerpt, agents, "charter excerpt must not slice AGENTS.md");
  assert.doesNotMatch(excerpt, /\[sliced \d+ chars\]/);

  // Existing charter rules remain intact.
  assert.match(excerpt, /Never push directly to `master`/);
  assert.match(excerpt, /never self-merge/);
  assert.match(excerpt, /\[client\/model · <short-sha>\]/);
  assert.match(excerpt, /Closes #<issue>` or `Refs #<issue>/);

  // New out-of-scope handoff rule is fully present in the default excerpt.
  assert.match(excerpt, /## Out-of-Scope Findings and Handoffs/);
  assert.match(excerpt, /open and closed issues and existing PRs/i);
  assert.match(excerpt, /independent evidence/i);
  assert.match(excerpt, /new regressions.*pre-existing blockers.*non-blocking observations/i);
  assert.match(excerpt, /single issue for each distinct fix/i);
  assert.match(excerpt, /supply the PR description directly and bypass the template/i);
  assert.match(excerpt, /finish_task` reuses an existing open PR without replacing its description/i);
  assert.match(excerpt, /enabled relay/i);
  assert.match(excerpt, /omit `## Follow-ups` completely/i);
  assert.match(excerpt, /confidential channel/i);
});

test("GitHub PR template renders cleanly and matches charter guidance for new and updated PRs", () => {
  // Balanced HTML comments and code fences.
  const openComments = (prTemplate.match(/<!--/g) || []).length;
  const closeComments = (prTemplate.match(/-->/g) || []).length;
  assert.equal(openComments, closeComments, "HTML comments must be balanced");
  const fenceLines = prTemplate.split("\n").filter((l) => /^\s*```/.test(l));
  assert.equal(fenceLines.length % 2, 0, "Markdown code fences must be balanced");

  // PR templates are pasted verbatim into PR bodies on GitHub, where repo-relative links 404.
  assert.doesNotMatch(prTemplate, /\]\(\.\.?\//, "PR template must not use repo-relative markdown links");

  // Stripping HTML comments simulates GitHub's rendered view.
  const rendered = prTemplate.replace(/<!--[\s\S]*?-->/g, "").trim();
  assert.match(rendered, /^## Summary\b/m);
  assert.match(rendered, /^Refs #<issue>$/m);
  assert.match(rendered, /^## Verification\b/m);
  assert.match(rendered, /^## Follow-ups\b/m);
  assert.match(rendered, /Optional: delete this entire section/i);
  assert.match(rendered, /no placeholder text/i);

  // Required example fields are visible when rendered.
  for (const field of [
    "**Symptom:**",
    "**Affected revision:**",
    "**Impact:**",
    "**Tracking link:**",
    "**Next responsible role:**",
    "**Next check:**",
  ]) {
    assert.ok(rendered.includes(field), `rendered PR template missing ${field}`);
  }

  // Raw template guidance covers signatures, tool bypass, PR reuse, relay updates, and security.
  assert.match(prTemplate, /\[client\/model · <short-sha>\]/);
  assert.match(prTemplate, /Closes #<issue>` or `Refs #<issue>/);
  assert.match(prTemplate, /finish_task.*bypass this template/i);
  assert.match(prTemplate, /finish_task` reuses an existing open PR without replacing its description/i);
  assert.match(prTemplate, /enabled relay/i);
  assert.match(prTemplate, /confidential channel/i);
});

test("relative markdown links and anchors across charter, template, and handoff guide resolve", () => {
  const files = ["AGENTS.md", ".github/pull_request_template.md", "docs/review-handoff.md"];
  for (const relPath of files) {
    const text = readRepoFile(relPath);
    // Check strictly English repository policy (no CJK characters).
    assert.doesNotMatch(text, /[\u3400-\u9fff]/, `${relPath} must remain English-only`);

    const stripped = text.replace(/```[\s\S]*?```/g, "");
    for (const match of stripped.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^https?:\/\//.test(target)) continue;
      const [filePart, anchor] = target.split("#");
      const resolvedPath = filePart ? resolve(REPO_ROOT, dirname(relPath), filePart) : resolve(REPO_ROOT, relPath);
      assert.ok(existsSync(resolvedPath), `broken relative link ${target} in ${relPath}`);
      if (anchor) {
        const headings = extractHeadings(readFileSync(resolvedPath, "utf8").replaceAll("\r\n", "\n"));
        assert.ok(headings.has(anchor), `missing heading anchor #${anchor} in ${resolvedPath} (from ${relPath})`);
      }
    }
  }
});

test("review-handoff guide includes both worked examples and aligns with health_check and finish_task relay rules", () => {
  // Worked Example 1: two reports referencing one existing issue (#104) across PR #112 and PR #114.
  const ex1 = handoffGuide.split("### Example 1:")[1]?.split("### Example 2:")[0] || "";
  assert.ok(ex1.length > 0, "missing Worked Example 1");
  assert.match(ex1, /PR `#112`/);
  assert.match(ex1, /PR `#114`/);
  assert.match(ex1, /a1b2c3d/);
  assert.match(ex1, /e4f5a6b/);
  assert.match(ex1, /Tracking link:\*\* `#104`/);
  assert.match(ex1, /no duplicate issue filed/i);

  // Worked Example 2: blocker remaining open for end-to-end verification after related PR #118 merges.
  const ex2 = handoffGuide.split("### Example 2:")[1]?.split("## Security and privacy")[0] || "";
  assert.ok(ex2.length > 0, "missing Worked Example 2");
  const blocks = [...ex2.matchAll(/```markdown\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  assert.equal(blocks.length, 3, "expected PR discussion, pending relay card, and verified relay card blocks");
  const [prCommentBlock, pendingRelayBlock, verifiedRelayBlock] = blocks;

  // Verify the Example 2 discussion + relay snippets against the real Python bundle and health_check helpers.
  const resultJson = runPython(
    [
      ...PY_BUNDLE_HELPERS,
      ...PY_HEALTH_CHECK_HELPERS,
      "import json, os",
      "def relay_gen(section):",
      "    m = re.search(r'(?<![A-Za-z0-9_])r(\\d+)(?![A-Za-z0-9_])', section or '')",
      "    return int(m.group(1)) if m else None",
      "pr_comment = os.environ['EX2_COMMENT']",
      "pending_relay = os.environ['EX2_PENDING']",
      "verified_relay = os.environ['EX2_VERIFIED']",
      "merged_prs = [{'number': 118, 'url': 'https://github.com/example-owner/project-a/pull/118'}]",
      "reviews = {118: [{'submitted_at': '2026-12-27T00:00:00Z', 'html_url': 'https://github.com/example-owner/project-a/pull/118#pullrequestreview-1', 'body': pr_comment}]}",
      "comments = {118: []}",
      "pending_res = analyze_merged_handoffs(merged_prs, reviews, comments, {108: {'number': 108, 'state': 'OPEN', 'body': pending_relay}})",
      "verified_res = analyze_merged_handoffs(merged_prs, reviews, comments, {108: {'number': 108, 'state': 'OPEN', 'body': verified_relay}})",
      "print(json.dumps({",
      "  'pending': pending_res,",
      "  'verified': verified_res,",
      "  'pending_gen': relay_gen(pending_relay),",
      "  'verified_gen': relay_gen(verified_relay),",
      "  'pending_holder': relay_holder(pending_relay),",
      "  'verified_holder': relay_holder(verified_relay),",
      "  'pending_section_ok': relay_section(pending_relay).startswith('## Current relay') and any(c in pending_relay for c in TERMS['crossHeadings']),",
      "  'verified_section_ok': relay_section(verified_relay).startswith('## Current relay') and any(c in verified_relay for c in TERMS['crossHeadings']),",
      "}))",
    ].join("\n"),
    {
      EX2_COMMENT: prCommentBlock,
      EX2_PENDING: pendingRelayBlock,
      EX2_VERIFIED: verifiedRelayBlock,
    },
  );
  const parsed = JSON.parse(resultJson);
  assert.equal(parsed.pending.length, 1);
  assert.equal(parsed.pending[0].target, 108);
  assert.equal(parsed.pending[0].status, "handed off, pending verification");
  assert.equal(parsed.verified.length, 1);
  assert.equal(parsed.verified[0].target, 108);
  assert.equal(parsed.verified[0].status, "handed off, verified");
  assert.equal(parsed.pending_gen, 2);
  assert.equal(parsed.verified_gen, 3);
  assert.equal(parsed.pending_holder, "maintainer");
  assert.equal(parsed.verified_holder, "maintainer");
  assert.equal(parsed.pending_section_ok, true);
  assert.equal(parsed.verified_section_ok, true);
});
