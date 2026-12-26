import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function extractHeredocPython(cmd) {
  const match = cmd.match(/python3 - <<'PYEOF'\n([\s\S]*)\nPYEOF$/);
  assert.ok(match, "expected python3 PYEOF heredoc in generated command");
  return match[1];
}

function makeSyntheticToolFixture(extraEnv = {}) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    INSTABOX_API_KEY: "ibk_test",
    INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
    ...extraEnv,
  };
  const calls = [];
  const client = {
    workspaceDir: "",
    withLease: async (_ttl, fn) => fn(),
    exec: async (req) => {
      calls.push(req);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
  };
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({ token: "ghs_test", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    );
  return { env, calls, client, fetchImpl };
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

test("complete generated Python scripts compile cleanly without syntax errors or warnings", async () => {
  const cases = [
    ["health_check", { days: 14 }],
    ["start_task", { issue_number: 1, branch: "feat/compile-check" }],
    ["task_context", { pr_number: 1, issue_number: 1 }],
    ["finish_task", { issue_number: 1, pr_title: "test pr", pr_body: "[test/model · abc1234]\nRefs #1" }],
  ];

  for (const [toolName, args] of cases) {
    _resetTokenCacheForTests();
    const { env, calls, client, fetchImpl } = makeSyntheticToolFixture();
    const res = await callTool(toolName, args, env, { client, fetchImpl });
    assert.equal(res.isError, false, `${toolName} should succeed against mock executor`);
    const script = extractHeredocPython(calls[0].cmd);
    const compiled = spawnSync(
      "python3",
      ["-W", "error::SyntaxWarning", "-c", 'import sys; compile(sys.stdin.read(), sys.argv[1], "exec")', toolName],
      { input: script, encoding: "utf8" },
    );
    assert.equal(
      compiled.status,
      0,
      `${toolName} generated invalid Python:\nstdout:\n${compiled.stdout}\nstderr:\n${compiled.stderr}`,
    );
  }
  _resetTokenCacheForTests();
});

test("generated health_check script runs end-to-end against isolated deterministic fixtures", async () => {
  _resetTokenCacheForTests();
  const workspacesJson = JSON.stringify({
    "project-a": {
      repoOwner: "example-owner",
      repoName: "project-a",
      baseBranch: "master",
      gitUserName: "example-user",
      gitUserEmail: "dev@example.com",
      profile: { governance: "full" },
    },
  });
  const { env, calls, client, fetchImpl } = makeSyntheticToolFixture({
    WORKSPACES_JSON: workspacesJson,
  });

  const res = await callTool("health_check", { days: 14 }, env, { client, fetchImpl });
  assert.equal(res.isError, false);
  const { cmd, envs } = calls[0];
  assert.doesNotMatch(cmd, /\bgh\s+(issue|pr)\s+(edit|close|reopen|merge|comment|create)\b/);
  assert.doesNotMatch(cmd, /\b-X\s+(POST|PATCH|PUT|DELETE)\b/);
  assert.doesNotMatch(cmd, /\bgh\s+api\b[^\n'"]*(?:\s-(?:X|f|F)\b|--(?:method|field|raw-field|input)\b)/);
  const script = extractHeredocPython(cmd);

  // Resolve the real interpreter before replacing HOME. Version-manager
  // shims (e.g. asdf in Workers Builds) may need the caller's environment.
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  });
  assert.equal(python.status, 0, `failed to resolve Python interpreter:\n${python.stderr}`);
  const pythonExecutable = python.stdout.trim();
  assert.ok(pythonExecutable.startsWith("/"), "expected an absolute Python executable");

  const tmp = mkdtempSync(join(tmpdir(), "wb-hc-fixture-"));
  try {
    const repoDir = join(tmp, "repo");
    const binDir = join(tmp, "bin");
    const homeDir = join(tmp, "home");
    const shimDir = join(tmp, "shims");
    const eventLogPath = join(tmp, "events.jsonl");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(shimDir, { recursive: true });

    // Simulate an unavailable HOME-dependent shim. Both the generated script
    // and the fake gh subprocess must use the pinned interpreter instead.
    const shimPath = join(shimDir, "python3");
    writeFileSync(shimPath, "#!/bin/sh\necho 'Python shim unavailable in fixture HOME' >&2\nexit 127\n");
    chmodSync(shimPath, 0o755);
    const pythonPath = join(binDir, "python3");
    writeFileSync(pythonPath, '#!/bin/sh\nexec "$FIXTURE_PYTHON" "$@"\n');
    chmodSync(pythonPath, 0o755);

    // Minimal isolated environment so caller Git variables (e.g. GIT_INDEX_FILE
    // or GIT_DIR exported by a pre-commit hook) and user/system Git configs
    // cannot leak into the fixture repository or the Python subprocesses.
    const minimalEnv = {
      PATH: `${binDir}:${shimDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
      FIXTURE_PYTHON: pythonExecutable,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, ".config"),
      TMPDIR: tmp,
      PYTHONUTF8: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    };

    const git = (gitArgs) => {
      const r = spawnSync("git", gitArgs, {
        cwd: repoDir,
        encoding: "utf8",
        env: minimalEnv,
      });
      assert.equal(r.status, 0, `git ${gitArgs.join(" ")} failed:\n${r.stderr}`);
    };
    git(["init", "-b", "feat/health-check-fixture"]);
    writeFileSync(join(repoDir, "src", "app.js"), "export const v = 1;\n");
    git(["add", "src/app.js"]);
    git(["-c", "user.name=Fixture User", "-c", "user.email=fixture@example.com", "commit", "--no-gpg-sign", "-m", "init"]);
    writeFileSync(join(repoDir, "src", "app.js"), "export const v = 2;\n");
    git(["add", "src/app.js"]);
    git(["-c", "user.name=Fixture User", "-c", "user.email=fixture@example.com", "commit", "--no-gpg-sign", "-m", "update"]);

    writeFileSync(
      eventLogPath,
      [
        JSON.stringify({ ts: "2026-12-25T10:00:00Z", tool: "task_context", ok: true, ms: 120 }),
        JSON.stringify({ ts: "2026-12-25T10:05:00Z", tool: "exec", ok: false, ms: 45 }),
      ].join("\n") + "\n",
    );

    const recentTs = new Date(Date.now() - 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const exampleOrigin = "https://example.com";
    const fixtures = {
      prs: [
        {
          number: 21,
          title: "Open feature PR",
          state: "OPEN",
          createdAt: recentTs,
          updatedAt: recentTs,
          mergedAt: null,
          headRefName: "feat/open-pr",
          body: "WIP PR",
          url: `${exampleOrigin}/example-owner/project-a/pull/21`,
        },
        {
          number: 10,
          title: "Merged webhook PR",
          state: "MERGED",
          createdAt: recentTs,
          updatedAt: recentTs,
          mergedAt: recentTs,
          headRefName: "feat/webhook",
          body: "Refs #20",
          url: `${exampleOrigin}/example-owner/project-a/pull/10`,
        },
      ],
      openIssues: [
        {
          number: 20,
          title: "Rotate webhook signing key",
          state: "OPEN",
          labels: [{ name: "s:doing" }],
          createdAt: recentTs,
          updatedAt: recentTs,
          body: [
            "Track webhook key rotation.",
            "",
            "## Current relay r2",
            "holder: dev",
            "### Cross-issue todo",
            "- [ ] [transfer #20] rotate webhook signing key on staging (PR #10)",
          ].join("\n"),
        },
        {
          number: 30,
          title: "Downstream smoke check",
          state: "OPEN",
          labels: [{ name: "s:blocked" }],
          createdAt: recentTs,
          updatedAt: recentTs,
          body: "## Upstream dependencies\n- Blocked by #15 live verification",
        },
      ],
      closedIssues: [
        {
          number: 15,
          title: "Upstream live release",
          state: "CLOSED",
          labels: [{ name: "s:review" }],
          body: "Upstream release deployed.",
        },
      ],
      issueViews: {
        "15": {
          number: 15,
          title: "Upstream live release",
          state: "CLOSED",
          labels: [{ name: "s:review" }],
          body: "Upstream release deployed.",
        },
      },
      api: {
        "repos/example-owner/project-a/pulls/21/reviews?per_page=100": [
          { submitted_at: recentTs, html_url: `${exampleOrigin}/pr/21#r1`, body: "Looks good" },
        ],
        "repos/example-owner/project-a/issues/21/comments?per_page=100": [
          { created_at: recentTs, html_url: `${exampleOrigin}/pr/21#c1`, body: "Rebased" },
        ],
        "repos/example-owner/project-a/pulls/10/reviews?per_page=100": [
          {
            submitted_at: recentTs,
            html_url: `${exampleOrigin}/pr/10#r1`,
            body: "[transfer #20] rotate webhook signing key on staging",
          },
        ],
        "repos/example-owner/project-a/issues/10/comments?per_page=100": [],
        "repos/example-owner/project-a/issues/15/comments?per_page=100": [
          { created_at: recentTs, body: "Live verification passed on staging commit abc1234" },
        ],
      },
    };
    const fixturePath = join(tmp, "gh-fixtures.json");
    writeFileSync(fixturePath, JSON.stringify(fixtures));

    const fakeGh = [
      "#!/usr/bin/env python3",
      "import json, os, sys",
      "args = sys.argv[1:]",
      "with open(os.environ['FAKE_GH_LOG'], 'a', encoding='utf-8') as f:",
      "    f.write(json.dumps(args) + '\\n')",
      "if any(a in ('edit', 'close', 'reopen', 'merge', 'comment', 'create', 'delete') for a in args):",
      "    sys.stderr.write('unexpected mutating gh call: ' + ' '.join(args) + '\\n')",
      "    sys.exit(2)",
      "if any(a in ('-X', '--method', '-f', '-F', '--field', '--raw-field', '--input') or a.startswith(('-X=', '--method=', '-f=', '-F=', '--field=', '--raw-field=', '--input=')) for a in args):",
      "    sys.stderr.write('unexpected gh write/method flag: ' + ' '.join(args) + '\\n')",
      "    sys.exit(2)",
      "with open(os.environ['FAKE_GH_FIXTURES'], 'r', encoding='utf-8') as f:",
      "    fx = json.load(f)",
      "if args[:2] == ['pr', 'list']:",
      "    print(json.dumps(fx['prs']))",
      "elif args[:2] == ['issue', 'list'] and 'open' in args:",
      "    print(json.dumps(fx['openIssues']))",
      "elif args[:2] == ['issue', 'list'] and 'closed' in args:",
      "    print(json.dumps(fx['closedIssues']))",
      "elif args[:2] == ['issue', 'view'] and len(args) >= 3 and args[2] in fx['issueViews']:",
      "    print(json.dumps(fx['issueViews'][args[2]]))",
      "elif args[:1] == ['api'] and len(args) == 2 and args[1] in fx['api']:",
      "    print(json.dumps(fx['api'][args[1]]))",
      "else:",
      "    sys.stderr.write('unmocked gh call: ' + ' '.join(args) + '\\n')",
      "    sys.exit(3)",
    ].join("\n") + "\n";
    const fakeGhPath = join(binDir, "gh");
    writeFileSync(fakeGhPath, fakeGh);
    chmodSync(fakeGhPath, 0o755);

    const expectedGhCalls = [
      ["pr", "list", "--state", "all", "--limit", "30", "--json", "number,title,state,createdAt,updatedAt,mergedAt,headRefName,body,url"],
      ["api", "repos/example-owner/project-a/pulls/21/reviews?per_page=100"],
      ["api", "repos/example-owner/project-a/issues/21/comments?per_page=100"],
      ["issue", "list", "--state", "open", "--limit", "50", "--json", "number,title,state,labels,createdAt,updatedAt,body"],
      ["api", "repos/example-owner/project-a/pulls/10/reviews?per_page=100"],
      ["api", "repos/example-owner/project-a/issues/10/comments?per_page=100"],
      ["issue", "view", "15", "--json", "number,title,state,labels,body"],
      ["api", "repos/example-owner/project-a/issues/15/comments?per_page=100"],
      ["issue", "list", "--state", "closed", "--limit", "50", "--json", "number,title,labels"],
    ];

    const runHealthCheck = (runName, hcEventLog) => {
      const ghLogPath = join(tmp, `gh-calls-${runName}.jsonl`);
      const run = spawnSync("python3", ["-"], {
        input: script,
        cwd: repoDir,
        encoding: "utf8",
        env: {
          ...minimalEnv,
          ...envs,
          HC_EVENT_LOG: hcEventLog,
          FAKE_GH_FIXTURES: fixturePath,
          FAKE_GH_LOG: ghLogPath,
        },
      });
      assert.equal(run.status, 0, `health_check script (${runName}) failed:\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
      assert.equal(run.stderr, "");
      const ghCalls = readFileSync(ghLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(ghCalls, expectedGhCalls, `unexpected gh call sequence in ${runName} run`);
      return run.stdout;
    };

    const report = runHealthCheck("populated", eventLogPath);
    assert.match(report, /^## bridge\nworkspace branch: feat\/health-check-fixture\n## feat\/health-check-fixture\ntools: /);
    assert.match(report, /\n\n## PRs \(recent 2\)\n#21 \[OPEN\] Open feature PR .* reviews=1 comments=1\n#10 \[MERGED\] Merged webhook PR /);
    assert.match(report, /\n\n## open Issues \(2\)\n#20 Rotate webhook signing key labels=s:doing holder=dev updated=.*\n  relay: ## Current relay r2.*\n  cross-issue:\n    ### Cross-issue todo\n    - \[ \] \[transfer #20\] rotate webhook signing key on staging \(PR #10\)/);
    assert.match(report, new RegExp(`\\n\\n## cross-issue handoff verification \\(merged PRs, last 14d\\)\\n\\[handed off, pending verification\\] PR #10 -> #20 \\| source=${exampleOrigin.replace(/[.*+?^$()|[\]\\]/g, "\\$&")}/pr/10#r1`));
    assert.match(report, /\n\n## s:blocked downstream dependency lag\n\[dependency met, pending downstream verification\] #30 <- #15 \| #15 live verification/);
    assert.match(report, /\n\n## label hygiene\nclosed #15: lingering label\(s\) \(s:review\)/);
    assert.match(report, /\n\n## label distribution\n(?:s:doing=1, s:blocked=1|s:blocked=1, s:doing=1)/);
    assert.match(report, /\n\n## merged Refs not closed\nPR #10 merged, Refs #20 still open/);
    assert.match(report, /\n\n## file rework hotspots \(local git, 14d\)\n.*src\/app\.js/);
    assert.match(report, /\n\n## bridge event log \(last 2 calls\)\nby tool: .*failures: 1 /s);

    // Also verify missing and empty event log paths render cleanly and preserve
    // the exact read-only gh call sequence.
    for (const [runName, missingLogPath] of [
      ["missing-log", join(tmp, "does-not-exist.jsonl")],
      ["empty-log", ""],
    ]) {
      const noLogReport = runHealthCheck(runName, missingLogPath);
      assert.match(noLogReport, /\n\n## bridge event log\n\(no events yet; logging starts with this deployment\)\n$/);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    _resetTokenCacheForTests();
  }
});
