import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { PY_BUNDLE_HELPERS, PY_HEALTH_CHECK_HELPERS } from "../src/bundle-helpers.js";
import {
  PY_BUNDLE_HELPERS as REEXPORT_BUNDLE,
  PY_HEALTH_CHECK_HELPERS as REEXPORT_HC,
  callTool,
} from "../src/tools.js";
import { DEFAULT_RELAY_TERMS, parseWorkspacesJson } from "../src/workspaces.js";
import { _resetTokenCacheForTests } from "../src/github.js";

function runPy(lines, env = {}) {
  const r = spawnSync("python3", ["-c", lines.join("\n")], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(r.status, 0, `python3 failed:\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  return r.stdout;
}

test("bundle helpers are exported from src/bundle-helpers.js and re-exported from src/tools.js", () => {
  assert.equal(PY_BUNDLE_HELPERS, REEXPORT_BUNDLE);
  assert.equal(PY_HEALTH_CHECK_HELPERS, REEXPORT_HC);
  assert.deepEqual(DEFAULT_RELAY_TERMS.capabilityTerms, []);
});

test("relay preservation ignores fenced code traps, keeps full relay cards past 3000 chars, and caps at 20000", () => {
  const out = runPy([
    ...PY_BUNDLE_HELPERS,
    "assert RELAY_MAX_CHARS == 20000",
    // Fenced code traps (``` and ~~~) before the real unfenced relay card
    "trap = '```markdown\\n## Current relay r0\\nholder: trap\\n```\\n~~~\\n## Current relay r1\\nholder: trap2\\n~~~\\n'",
    "preamble = 'p' * 3500 + '\\n' + trap",
    "long_relay = '## Current relay r4\\nholder: reviewer\\n' + ('detail line\\n' * 300) + '### Cross-issue todo\\n- [ ] [transfer #88] verify webhook signature rotation https://example.com/pr/12#r1\\n'",
    "assert len(long_relay) > 3500",
    "body = preamble + long_relay",
    "ex = body_excerpt(body, 3000)",
    "assert 'holder: trap' not in relay_section(body)",
    "assert long_relay in ex, 'full relay card must be preserved verbatim below 20000 chars'",
    "assert 'https://example.com/pr/12#r1' in ex",
    // Above 20000 chars, cap_tail kicks in and preserves both start and trailing checklist
    "huge_relay = '## Current relay r9\\nholder: maintainer\\n' + ('a' * 22000) + '\\n### Cross-issue todo\\n- [ ] [transfer #99] final trailing sentinel\\n'",
    "ex_huge = body_excerpt('h' * 4000 + '\\n' + huge_relay, 3000)",
    "assert 'final trailing sentinel' in ex_huge",
    "assert '...[sliced ' in ex_huge",
    "assert len(ex_huge) < 21500",
    "print('ok')",
  ]);
  assert.match(out, /ok/);
});

test("analyze_merged_handoffs classifies all statuses, deduplicates repeated mentions, and marks API failures unverified", () => {
  const out = runPy([
    ...PY_BUNDLE_HELPERS,
    ...PY_HEALTH_CHECK_HELPERS,
    "merged_prs = [{'number': 10, 'url': 'https://example.com/pr/10'}, {'number': 11, 'url': 'https://example.com/pr/11'}]",
    "reviews_by_pr = {",
    "  10: [",
    "    {'submitted_at': '2026-12-20T10:00:00Z', 'html_url': 'https://example.com/pr/10#r1', 'body': '[transfer #20] rotate webhook signing key on staging\\n[handoff #21] audit rate limit headers\\n[transfer #22] verify retry backoff metrics\\n[transfer #23] clean up stale cache keys\\n[transfer #24] backfill missing audit log\\n[transfer #25] missing target fetch test'},",
    "    {'submitted_at': '2026-12-21T10:00:00Z', 'html_url': 'https://example.com/pr/10#r2', 'body': '[transfer #20] rotate webhook signing key on staging'},",
    "  ],",
    "  11: None,",
    "}",
    "comments_by_pr = {10: [], 11: []}",
    "issues_by_num = {",
    "  20: {'number': 20, 'state': 'OPEN', 'body': '## Current relay r1\\n### Cross-issue todo\\n- [ ] [transfer #20] rotate webhook signing key on staging (PR #10)'},",
    "  21: {'number': 21, 'state': 'OPEN', 'body': '## Current relay r1\\n### Cross-issue todo\\n- [x] audit rate limit headers verified on staging v1.2.0 sha abc1234'},",
    "  22: {'number': 22, 'state': 'OPEN', 'body': '## Current relay r1\\n### Cross-issue todo\\n- [x] verify retry backoff metrics'},",
    "  23: {'number': 23, 'state': 'CLOSED', 'body': '## Current relay r1\\n### Cross-issue todo\\n- [ ] clean up stale cache keys'},",
    "  24: {'number': 24, 'state': 'OPEN', 'body': '## Current relay r1\\n### Cross-issue todo\\n- [ ] unrelated item'},",
    "  25: None,",
    "}",
    "res = analyze_merged_handoffs(merged_prs, reviews_by_pr, comments_by_pr, issues_by_num)",
    "by_target = {r['target']: r for r in res if r['target'] is not None}",
    // Deduplicated #20 keeps first review permalink
    "assert len([r for r in res if r['target'] == 20]) == 1",
    "assert by_target[20]['status'] == 'handed off, pending verification'",
    "assert by_target[20]['permalink'] == 'https://example.com/pr/10#r1'",
    "assert by_target[21]['status'] == 'handed off, verified'",
    "assert by_target[22]['status'] == 'checked without evidence'",
    "assert by_target[23]['status'] == 'closed unchecked'",
    "assert by_target[24]['status'] == 'missing handoff'",
    "assert by_target[24]['permalink'] == 'https://example.com/pr/10#r1'",
    "assert 'backfill missing audit log' in by_target[24]['summary']",
    "assert by_target[25]['status'] == 'unverified'",
    // PR #11 review fetch failure reported as unverified
    "assert any(r['source_pr'] == 11 and r['status'] == 'unverified' for r in res)",
    "print('ok')",
  ]);
  assert.match(out, /ok/);
});

test("analyze_blocked_dependencies distinguishes genuinely met dependencies from negative cases", () => {
  const out = runPy([
    ...PY_BUNDLE_HELPERS,
    ...PY_HEALTH_CHECK_HELPERS,
    "open_issues = [",
    "  {'number': 100, 'labels': [{'name': 's:blocked'}], 'body': '## Upstream dependencies\\n- Blocked by #10 `oauth_pkce` live verification at baseline abc1234'},",
    "  {'number': 101, 'labels': [{'name': 's:blocked'}], 'body': '## Upstream dependencies\\n- Blocked by #11 live verification'},",
    "  {'number': 102, 'labels': [{'name': 's:blocked'}], 'body': '## Upstream dependencies\\n- Blocked by #12 `rate_limiter`'},",
    "  {'number': 103, 'labels': [{'name': 's:blocked'}], 'body': '## Upstream dependencies\\n- Blocked by #10 and #13'},",
    "  {'number': 104, 'labels': [{'name': 's:blocked'}], 'body': '## Upstream dependencies\\n- Blocked by #10 baseline deadbee'},",
    "  {'number': 105, 'labels': [{'name': 's:blocked'}], 'body': '## Upstream dependencies\\n- Blocked by #14'},",
    "]",
    "issues_by_num = {",
    "  10: {'number': 10, 'state': 'CLOSED', 'body': 'Implemented `oauth_pkce`'},",
    "  11: {'number': 11, 'state': 'CLOSED', 'body': 'PR merged; unit tests passed, live check still pending'},",
    "  12: {'number': 12, 'state': 'CLOSED', 'body': 'Closed without verification notes'},",
    "  13: {'number': 13, 'state': 'OPEN', 'body': 'Still in progress'},",
    "  14: None,",
    "}",
    "comments_by_num = {",
    "  10: [{'body': 'Live verification passed for `oauth_pkce` on staging commit abc1234'}],",
    "  11: [{'body': 'PR #55 merged; unit tests passed'}],",
    "  12: [],",
    "  13: [],",
    "  14: None,",
    "}",
    "res = analyze_blocked_dependencies(open_issues, issues_by_num, comments_by_num)",
    "by_issue = {r['issue']: r['status'] for r in res}",
    "assert by_issue[100] == 'dependency met, pending downstream verification', by_issue",
    "assert by_issue[101] == 'still blocked', by_issue",
    "assert by_issue[102] == 'still blocked', by_issue",
    "assert by_issue[103] == 'still blocked', by_issue",
    "assert by_issue[104] == 'still blocked', by_issue",
    "assert by_issue[105] == 'unverified', by_issue",
    "print('ok')",
  ]);
  assert.match(out, /ok/);
});

test("analyze_label_hygiene flags missing/multiple s:* on open issues and lingering labels on closed issues", () => {
  const out = runPy([
    ...PY_BUNDLE_HELPERS,
    ...PY_HEALTH_CHECK_HELPERS,
    "open_issues = [",
    "  {'number': 1, 'labels': [{'name': 's:ready'}]},",
    "  {'number': 2, 'labels': [{'name': 'enhancement'}]},",
    "  {'number': 3, 'labels': [{'name': 's:ready'}, {'name': 's:doing'}]},",
    "]",
    "closed_issues = [",
    "  {'number': 4, 'labels': [{'name': 'enhancement'}]},",
    "  {'number': 5, 'labels': [{'name': 's:review'}, {'name': 'needs:owner'}]},",
    "]",
    "findings = analyze_label_hygiene(open_issues, closed_issues)",
    "assert any('open #2: missing' in f for f in findings), findings",
    "assert any('open #3: multiple' in f for f in findings), findings",
    "assert any('closed #5: lingering' in f and 's:review' in f and 'needs:owner' in f for f in findings), findings",
    "assert not any('#1' in f or '#4' in f for f in findings), findings",
    "print('ok')",
  ]);
  assert.match(out, /ok/);
});

test("profile.relayTerms supports optional diagnostic override keys end-to-end while keeping defaults generic", () => {
  const raw = JSON.stringify({
    localized: {
      repoOwner: "example-owner",
      repoName: "localized",
      baseBranch: "main",
      gitUserName: "example-user",
      gitUserEmail: "dev@example.com",
      profile: {
        governance: "full",
        relayTerms: {
          relayHeadings: ["Estado actual"],
          crossHeadings: ["Tareas cruzadas"],
          dependencyHeadings: ["Dependencias previas"],
          passKeywords: ["verificado"],
          pendingKeywords: ["pendiente"],
          productionKeywords: ["produccion"],
          capabilityTerms: ["pago_v2"],
          statusLabels: ["s:ready", "s:doing", "s:review", "s:blocked"],
        },
      },
    },
  });
  const ws = parseWorkspacesJson(raw).localized;
  assert.deepEqual(ws.profile.relayTerms.capabilityTerms, ["pago_v2"]);

  const out = runPy(
    [
      ...PY_BUNDLE_HELPERS,
      ...PY_HEALTH_CHECK_HELPERS,
      "open_issues = [{'number': 50, 'labels': [{'name': 's:blocked'}], 'body': '## Dependencias previas\\n- #40 pago_v2 en produccion'}]",
      "issues_by_num = {40: {'number': 40, 'state': 'CLOSED', 'body': 'pago_v2 verificado en produccion'}}",
      "comments_by_num = {40: []}",
      "res = analyze_blocked_dependencies(open_issues, issues_by_num, comments_by_num)",
      "assert res[0]['status'] == 'dependency met, pending downstream verification', res",
      "print('ok')",
    ],
    { WB_RELAY_TERMS: JSON.stringify(ws.profile.relayTerms) },
  );
  assert.match(out, /ok/);
});

test("health_check is strictly read-only and task_context falls back to submitted_at for PR reviews", async () => {
  _resetTokenCacheForTests();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    INSTABOX_API_KEY: "ibk_test",
    INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
  };
  const cmds = [];
  const client = {
    workspaceDir: "",
    withLease: async (_ttl, fn) => fn(),
    exec: async ({ cmd }) => {
      cmds.push(cmd);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
  };
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({ token: "ghs_test", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    );

  const hcRes = await callTool("health_check", { days: 14 }, env, { client, fetchImpl });
  assert.equal(hcRes.isError, false);
  const hcCmd = cmds[0];
  assert.doesNotMatch(hcCmd, /\bgh\s+(issue|pr)\s+(edit|close|reopen|merge|comment|create)\b/);
  assert.doesNotMatch(hcCmd, /\b-X\s+(POST|PATCH|PUT|DELETE)\b/);

  cmds.length = 0;
  const tcRes = await callTool("task_context", { pr_number: 7 }, env, { client, fetchImpl });
  assert.equal(tcRes.isError, false);
  assert.match(cmds[0], /submitted_at/);
  _resetTokenCacheForTests();
});
