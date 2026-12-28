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

/**
 * Models GitHub Flavored Markdown (GFM) rendering behaviors that affect PR templates
 * and copyable handoff snippets:
 * - HTML comments (`<!-- ... -->`) are hidden.
 * - Inline code spans (`` `...` ``) render as `<code>...</code>` and suppress `#NNN` autolinking.
 * - Raw HTML-like tags (`<issue>`, etc.) outside code spans are stripped by GFM sanitization.
 * - Plain `#NNN` references and explicit Markdown issue links outside code spans become clickable links.
 */
function inspectGfmBody(markdown) {
  const withoutComments = markdown.replace(/<!--[\s\S]*?-->/g, "");
  const codeSpans = [];
  const rawHtmlTags = [];
  const clickableIssues = [];
  const codeWrappedIssues = [];

  // Mask fenced code blocks so we inspect rendered prose/lists accurately.
  const withoutFences = withoutComments.replace(/```[\s\S]*?```/g, "");
  // Separate inline code spans from normal GFM text.
  const tokenized = withoutFences.replace(/`([^`\n]+)`/g, (_m, inner) => {
    const idx = codeSpans.length;
    codeSpans.push(inner);
    for (const numMatch of inner.matchAll(/(^|[^A-Za-z0-9_])#(\d+)\b/g)) {
      codeWrappedIssues.push(`#${numMatch[2]}`);
    }
    return `\u0000CODE_${idx}\u0000`;
  });

  // Collect raw HTML tags outside code spans (GFM treats `<issue>` as raw HTML and strips it).
  const sanitized = tokenized.replace(/<\/?[A-Za-z][A-Za-z0-9-]*\b[^>]*>/g, (tag) => {
    rawHtmlTags.push(tag);
    return "";
  });

  // Collect explicit markdown links to issues/PRs and plain GitHub `#NNN` autolinks.
  const withoutExplicitLinks = sanitized.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+\/(?:issues|pull)\/(\d+)(?:#[^\s)]*)?)\)/g,
    (_m, label, _url, num) => {
      clickableIssues.push(`#${num}`);
      return label;
    },
  );
  for (const numMatch of withoutExplicitLinks.matchAll(/(^|[^A-Za-z0-9_/])#(\d+)\b/g)) {
    clickableIssues.push(`#${numMatch[2]}`);
  }

  // Restore inline code spans as literal text for visible-text inspection.
  const visibleText = sanitized
    .replace(/\u0000CODE_(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)])
    .trim();

  return {
    visibleText,
    rawHtmlTags,
    clickableIssues,
    codeWrappedIssues,
  };
}

const agents = readRepoFile("AGENTS.md");
const prTemplate = readRepoFile(".github/pull_request_template.md");
const handoffGuide = readRepoFile("docs/review-handoff.md");
const toolsSource = readRepoFile("src/tools.js");

test("AGENTS.md fits completely inside default start_task and task_context charter excerpts and separates cause from impact", () => {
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
  assert.match(excerpt, /keep cause and impact separate/i);
  assert.match(excerpt, /\*\*New regression:\*\*/);
  assert.match(excerpt, /\*\*Pre-existing blocker:\*\*[^\n]*target base revision[^\n]*\*\*and\*\* blocks a named acceptance or end-to-end check/i);
  assert.match(excerpt, /only tested the PR head without matching base evidence, limit your claim to the observed result/i);
  assert.match(excerpt, /\*\*Non-blocking observation:\*\*/);
  // Regression guard: must not conflate cause and impact with "or".
  assert.doesNotMatch(excerpt, /reproducing on the base branch or blocking/i);
  assert.match(excerpt, /single issue for each distinct fix/i);
  assert.match(excerpt, /plain `#NNN` references or sanitized Markdown links/i);
  assert.match(excerpt, /supply the PR description directly and bypass the template/i);
  assert.match(excerpt, /finish_task` reuses an existing open PR without replacing its description/i);
  assert.match(excerpt, /enabled relay/i);
  assert.match(excerpt, /omit `## Follow-ups` completely/i);
  assert.match(excerpt, /confidential channel/i);
});

test("GitHub PR template renders cleanly under GFM both with and without Follow-ups, with clickable links", () => {
  // Balanced HTML comments and code fences.
  const openComments = (prTemplate.match(/<!--/g) || []).length;
  const closeComments = (prTemplate.match(/-->/g) || []).length;
  assert.equal(openComments, closeComments, "HTML comments must be balanced");
  const fenceLines = prTemplate.split("\n").filter((l) => /^\s*```/.test(l));
  assert.equal(fenceLines.length % 2, 0, "Markdown code fences must be balanced");

  // PR templates are pasted verbatim into PR bodies on GitHub, where repo-relative links 404.
  assert.doesNotMatch(prTemplate, /\]\(\.\.?\//, "PR template must not use repo-relative markdown links");

  // Positive case 1: rendered PR template WITH Follow-ups.
  const withFollowUps = inspectGfmBody(prTemplate);
  assert.deepEqual(withFollowUps.rawHtmlTags, [], "template must not contain raw HTML tags that GFM strips");
  assert.deepEqual(withFollowUps.codeWrappedIssues, [], "template tracking numbers must not be wrapped in inline code");
  assert.match(withFollowUps.visibleText, /^## Summary\b/m);
  assert.match(withFollowUps.visibleText, /^Refs #NNN$/m);
  assert.match(withFollowUps.visibleText, /^## Verification\b/m);
  assert.match(withFollowUps.visibleText, /^## Follow-ups\b/m);
  assert.match(withFollowUps.visibleText, /Optional: delete this entire section/i);
  assert.match(withFollowUps.visibleText, /no placeholder text/i);
  assert.match(withFollowUps.visibleText, /reproduced on target base a1b2c3d and PR #112 head 7c8d9e0 under the same check/i);

  // Every example issue/PR reference must render as a clickable GitHub autolink.
  for (const ref of ["#115", "#112", "#108"]) {
    assert.ok(withFollowUps.clickableIssues.includes(ref), `expected clickable GFM link for ${ref}`);
  }

  for (const field of [
    "**Symptom:**",
    "**Affected revision:**",
    "**Impact:**",
    "**Tracking link:**",
    "**Next responsible role:**",
    "**Next check:**",
  ]) {
    assert.ok(withFollowUps.visibleText.includes(field), `rendered PR template missing ${field}`);
  }

  // Positive case 2: rendered PR body WITHOUT Follow-ups (optional section deleted as instructed).
  const withoutFollowUpsRaw = prTemplate.split("\n## Follow-ups")[0].replace(/^Refs #NNN$/m, "Closes #21") + "\n";
  const withoutFollowUps = inspectGfmBody(withoutFollowUpsRaw);
  assert.deepEqual(withoutFollowUps.rawHtmlTags, []);
  assert.deepEqual(withoutFollowUps.codeWrappedIssues, []);
  assert.match(withoutFollowUps.visibleText, /^## Summary\b/m);
  assert.match(withoutFollowUps.visibleText, /^Closes #21$/m);
  assert.match(withoutFollowUps.visibleText, /^## Verification\b/m);
  assert.doesNotMatch(withoutFollowUps.visibleText, /## Follow-ups/);
  assert.doesNotMatch(withoutFollowUps.visibleText, /#115|#108|#NNN/);
  assert.ok(withoutFollowUps.clickableIssues.includes("#21"));

  // Negative regression cases: confirm the GFM checker catches stripped HTML tags and backticked issue numbers.
  const brokenPlaceholder = inspectGfmBody("## Summary\n\nRefs #<issue>\n");
  assert.deepEqual(brokenPlaceholder.rawHtmlTags, ["<issue>"]);
  assert.match(brokenPlaceholder.visibleText, /^Refs #$/m);

  const nonClickableCodeRef = inspectGfmBody("- **Tracking link:** `#104`\n");
  assert.deepEqual(nonClickableCodeRef.codeWrappedIssues, ["#104"]);
  assert.deepEqual(nonClickableCodeRef.clickableIssues, []);

  // Raw template guidance covers signatures, tool bypass, PR reuse, relay updates, and security.
  assert.match(prTemplate, /\[client\/model · <short-sha>\]/);
  assert.match(prTemplate, /Closes #NNN` or `Refs #NNN`/);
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

test("review-handoff guide examples use clickable links, baseline-matched evidence, and align with health_check relay rules", () => {
  // Guidance separates cause and impact and forbids head-only regression dismissal.
  assert.match(handoffGuide, /keep cause and impact separate/i);
  assert.match(handoffGuide, /baseline-matched evidence.*predates the current PR.*\*\*and\*\* a named acceptance or end-to-end check/i);
  assert.match(handoffGuide, /limit your claim to the observed result instead of ruling out a regression/i);

  // Worked Example 1: two independent reports referencing one existing issue (#104) across PR #112 and PR #114.
  const ex1 = handoffGuide.split("### Example 1:")[1]?.split("### Example 2:")[0] || "";
  assert.ok(ex1.length > 0, "missing Worked Example 1");
  const ex1Blocks = [...ex1.matchAll(/```markdown\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  assert.equal(ex1Blocks.length, 2, "expected Report A and Report B copyable blocks in Example 1");
  const [reportA, reportB] = ex1Blocks;

  const gfmA = inspectGfmBody(reportA);
  assert.deepEqual(gfmA.rawHtmlTags, [], "Report A must not contain raw HTML tags");
  assert.deepEqual(gfmA.codeWrappedIssues, [], "Report A must not wrap issue references in inline code");
  assert.ok(gfmA.clickableIssues.includes("#104"), "Report A must link #104");
  assert.ok(gfmA.clickableIssues.includes("#111"), "Report A must link #111");
  assert.ok(gfmA.clickableIssues.includes("#112"), "Report A must link #112");
  assert.match(reportA, /target base `a1b2c3d` and PR #112 head `7c8d9e0` under the same conditions/);

  const gfmB = inspectGfmBody(reportB);
  assert.deepEqual(gfmB.rawHtmlTags, [], "Report B must not contain raw HTML tags");
  assert.deepEqual(gfmB.codeWrappedIssues, [], "Report B must not wrap issue references in inline code");
  assert.ok(gfmB.clickableIssues.includes("#104"), "Report B must link #104");
  assert.ok(gfmB.clickableIssues.includes("#114"), "Report B must link #114");
  // Report B must test BOTH PR #114 target base and head under identical conditions before ruling out a regression.
  assert.match(reportB, /PR #114's target base \(`b2c3d4e`\) and PR #114's head \(`e4f5a6b`\)/);
  assert.match(reportB, /no duplicate issue filed/i);

  // Worked Example 2: blocker remaining open for end-to-end verification after related PR #118 merges.
  const ex2 = handoffGuide.split("### Example 2:")[1]?.split("## Security and privacy")[0] || "";
  assert.ok(ex2.length > 0, "missing Worked Example 2");
  const blocks = [...ex2.matchAll(/```markdown\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  assert.equal(blocks.length, 3, "expected PR discussion, pending relay card, and verified relay card blocks");
  const [prCommentBlock, pendingRelayBlock, verifiedRelayBlock] = blocks;

  const gfmEx2 = inspectGfmBody(prCommentBlock);
  assert.deepEqual(gfmEx2.rawHtmlTags, [], "Example 2 PR discussion must not contain raw HTML tags");
  assert.deepEqual(gfmEx2.codeWrappedIssues, [], "Example 2 PR discussion must not wrap issue references in inline code");
  for (const ref of ["#108", "#112", "#115", "#118"]) {
    assert.ok(gfmEx2.clickableIssues.includes(ref), `Example 2 PR discussion must render clickable link for ${ref}`);
  }

  // Verify the Example 2 discussion + relay snippets against the real Python bundle and health_check helpers,
  // including positive transitions and negative cases (body-only scan, checked without evidence, clean PR without follow-ups).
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
      "clean_pr_body = '[client/model · 7c8d9e0]\\n\\n## Summary\\n\\n- Small fix.\\n\\nCloses #111\\n'",
      "merged_prs = [{'number': 118, 'url': 'https://github.com/example-owner/project-a/pull/118', 'body': pr_comment}]",
      "reviews = {118: [{'submitted_at': '2026-12-27T00:00:00Z', 'html_url': 'https://github.com/example-owner/project-a/pull/118#pullrequestreview-1', 'body': pr_comment}]}",
      "comments = {118: []}",
      "pending_res = analyze_merged_handoffs(merged_prs, reviews, comments, {108: {'number': 108, 'state': 'OPEN', 'body': pending_relay}})",
      "verified_res = analyze_merged_handoffs(merged_prs, reviews, comments, {108: {'number': 108, 'state': 'OPEN', 'body': verified_relay}})",
      // Negative case 1: PR body alone (no review or comment) does NOT trigger health_check discussion scan.
      "body_only_res = analyze_merged_handoffs(merged_prs, {118: []}, {118: []}, {108: {'number': 108, 'state': 'OPEN', 'body': pending_relay}})",
      // Negative case 2: Checked relay item without concrete verification evidence is flagged.
      "no_evidence_relay = '## Current relay r3\\n- Current holder: maintainer\\n### Cross-issue todo\\n- [x] [handoff #108] Re-run smoke test (https://github.com/example-owner/project-a/pull/118#pullrequestreview-1)\\n'",
      "no_evidence_res = analyze_merged_handoffs(merged_prs, reviews, comments, {108: {'number': 108, 'state': 'OPEN', 'body': no_evidence_relay}})",
      // Positive case: clean PR body without Follow-ups passes finish_task signature/link guards and has no transfer markers.
      "first = clean_pr_body.splitlines()[0].strip()",
      "clean_sig_ok = bool(re.match(r'^\\[[^\\]]+\\]', first) and not re.match(r'^\\[owner\\b', first, re.I))",
      "clean_ref_ok = bool(re.search(r'\\b(?:Refs|Closes) #111(?!\\d)', clean_pr_body))",
      "print(json.dumps({",
      "  'pending': pending_res,",
      "  'verified': verified_res,",
      "  'body_only': body_only_res,",
      "  'no_evidence': no_evidence_res,",
      "  'pending_gen': relay_gen(pending_relay),",
      "  'verified_gen': relay_gen(verified_relay),",
      "  'pending_holder': relay_holder(pending_relay),",
      "  'verified_holder': relay_holder(verified_relay),",
      "  'pending_section_ok': relay_section(pending_relay).startswith('## Current relay') and any(c in pending_relay for c in TERMS['crossHeadings']),",
      "  'verified_section_ok': relay_section(verified_relay).startswith('## Current relay') and any(c in verified_relay for c in TERMS['crossHeadings']),",
      "  'clean_pr_ok': clean_sig_ok and clean_ref_ok and (not is_transfer_text(clean_pr_body)),",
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
  assert.deepEqual(parsed.body_only, [], "PR body alone must not trigger health_check discussion scan");
  assert.equal(parsed.no_evidence.length, 1);
  assert.equal(parsed.no_evidence[0].status, "checked without evidence");
  assert.equal(parsed.pending_gen, 2);
  assert.equal(parsed.verified_gen, 3);
  assert.equal(parsed.pending_holder, "maintainer");
  assert.equal(parsed.verified_holder, "maintainer");
  assert.equal(parsed.pending_section_ok, true);
  assert.equal(parsed.verified_section_ok, true);
  assert.equal(parsed.clean_pr_ok, true);
});
