import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { TOOLS, callTool, PY_BUNDLE_HELPERS } from "../src/tools.js";
import { handleRequest } from "../src/index.js";
import { _resetTokenCacheForTests } from "../src/github.js";

test("tool schemas are well-formed", () => {
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    ["init_workspace", "workspace_status", "start_task", "task_context", "health_check", "exec", "read_file", "write_file", "write_files", "finish_task", "git_push_branch", "gh", "cf", "create_pull_request", "remove_worktree"],
  );
  // Instruction-contradiction regression: workspace_status must not claim to
  // be the first call, task_context must not claim every task, start_task is
  // the implement/fix entry point.
  const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
  assert.ok(!byName.workspace_status.description.includes("Call this first"), "workspace_status first-call claim removed");
  assert.match(byName.start_task.description, /MUST be your first call when you are about to implement\/fix an Issue/);
  assert.match(byName.task_context.description, /view\/review\/PR tasks/);
  assert.ok(!byName.task_context.description.includes("MUST be your first call for any"), "task_context no longer claims all tasks");
  // Annotations regression: without them MCP defaults readOnlyHint=false /
  // destructiveHint=true, so Gemini asked manual approval even for reads.
  for (const name of ["workspace_status", "task_context", "health_check", "read_file"]) {
    assert.equal(byName[name].annotations.readOnlyHint, true, `${name} read-only`);
    assert.equal(byName[name].annotations.destructiveHint, false, `${name} non-destructive`);
  }
  for (const name of ["exec", "write_file", "write_files", "gh", "cf"]) {
    assert.equal(byName[name].annotations.destructiveHint, true, `${name} destructive`);
    assert.equal(byName[name].annotations.readOnlyHint, false, `${name} not read-only`);
  }
  assert.deepEqual(byName.write_files.annotations, {
    readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false,
  });
  assert.deepEqual(byName.finish_task.annotations, {
    readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  });
  for (const tool of TOOLS) {
    assert.ok(tool.annotations, `${tool.name} has annotations`);
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations[hint], "boolean", `${tool.name}.${hint} is boolean`);
    }
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.ok(tool.description.length > 20, tool.name);
    for (const req of tool.inputSchema.required || []) {
      assert.ok(tool.inputSchema.properties[req], `${tool.name}.${req}`);
    }
  }
});

test("bundle excerpts preserve relay card and cross-issue items past the slice", () => {
  // Regression: task_context head-sliced issue bodies at 3000 chars and
  // health_check showed only 220 chars of the relay card, so cross-issue
  // transfer items at the end of a long body were invisible to cold starts.
  const py = [
    ...PY_BUNDLE_HELPERS,
    "body = 'x' * 5000 + '\\n## Current relay r2\\nholder: gemini\\n### Cross-issue todo\\n- [ ] [transfer #34] auth flow: emit session refresh event once'",
    "ex = body_excerpt(body, 3000)",
    "assert '[transfer #34]' in ex and 'emit session refresh event once' in ex, ex",
    "assert len(ex) < 3400, len(ex)",
    "cross = cross_section(relay_section(body))",
    "assert 'Cross-issue todo' in cross and '[transfer #34]' in cross, cross",
    "review = 'y' * 4000 + '\\n[transfer #34] P2 follow-up events were missed'",
    "assert '[transfer #34]' in body_excerpt(review, 2500)",
    "assert body_excerpt('short', 3000) == 'short'",
    "assert cross_section('no markers here') == ''",
    // Regression (2026-12-22 health check): prose mention after the checklist must
    // not slice it off; negations are not transfers; deferred-to-#N is.
    "body2 = '- **Cross-issue todo**:\\n- [ ] P2 checkbox https://example.com/a\\nthe prose later mentions Cross-issue todo again'",
    "cross2 = cross_section(body2)",
    "assert 'P2 checkbox' in cross2 and 'example.com/a' in cross2, cross2",
    "assert not is_transfer_text('no cross-issue transfer on this issue, no transfer items')",
    "assert is_transfer_text('P2 should be moved to #34 for integration acceptance')",
    "assert is_transfer_text('[transfer #34] session refresh check')",
    "assert not is_transfer_text('ordinary review comment, nothing follows')",
    "print('ok')",
  ].join("\n");
  const r = spawnSync("python3", ["-c", py], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ok/);
});

test("read_file/write_file reject workspace escapes before any API call", async () => {
  let called = false;
  const deps = { fetchImpl: async () => { called = true; return new Response(null); }, sleepImpl: async () => {} };
  const env = { INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test" };
  await assert.rejects(callTool("read_file", { path: "../.ssh/id_ed25519" }, env, deps), /escapes/);
  await assert.rejects(callTool("write_file", { path: "/etc/cron.d/x", content: "x" }, env, deps), /absolute/);
  assert.equal(called, false);
});

test("start_task validation rejects master/main/missing issue/escapes before any API call", async () => {
  let called = false;
  const deps = { fetchImpl: async () => { called = true; return new Response(null); }, sleepImpl: async () => {} };
  const env = { INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test" };
  await assert.rejects(callTool("start_task", { issue_number: 42, branch: "master" }, env, deps), /refusing to start a task on master/);
  await assert.rejects(callTool("start_task", { issue_number: 42, branch: "main" }, env, deps), /refusing to start a task on main/);
  await assert.rejects(callTool("start_task", { branch: "chore/issue-42" }, env, deps), /issue_number/);
  await assert.rejects(callTool("start_task", { issue_number: 0, branch: "chore/issue-42" }, env, deps), /issue_number/);
  await assert.rejects(callTool("start_task", { issue_number: 42 }, env, deps), /branch is required/);
  await assert.rejects(callTool("start_task", { issue_number: 42, branch: "../evil" }, env, deps), /invalid branch name/);
  await assert.rejects(
    callTool("start_task", { issue_number: 42, branch: "chore/issue-42", files: ["../.ssh/id_ed25519"] }, env, deps),
    /escapes/,
  );
  await assert.rejects(
    callTool("start_task", { issue_number: 42, branch: "chore/issue-42", files: Array(9).fill("AGENTS.md") }, env, deps),
    /at most 8/,
  );
  assert.equal(called, false);
});

test("start_task: one exec, token in envs only, script carries STOP guards", async () => {
  _resetTokenCacheForTests();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
  };
  const execBodies = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("api.github.com/app/installations")) {
      return new Response(
        JSON.stringify({ token: "ghs_SECRET_PLACEHOLDER", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.includes("/activity-leases/")) return new Response(null, { status: 200 });
    if (u.endsWith("/exec")) {
      const body = JSON.parse(init.body);
      execBodies.push(body);
      const stdout = body.cmd.includes("start_task report")
        ? "## charter AGENTS.md (excerpt)\n...\n\n## start_task report\nmode: new branch chore/issue-42 created from origin/master"
        : "";
      return new Response(
        JSON.stringify({ exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const deps = { fetchImpl, sleepImpl: async () => {} };

  const ok = await callTool(
    "start_task",
    { issue_number: 42, branch: "chore/issue-42", files: ["AGENTS.md", "docs/MAP.md"] },
    env,
    deps,
  );
  assert.equal(ok.isError, false);
  assert.match(ok.content[0].text, /start_task report/);
  // Exactly one bundle exec (the other exec is the best-effort event log).
  const main = execBodies.filter((b) => b.cmd.includes("start_task report"));
  assert.equal(main.length, 1);
  const body = main[0];
  assert.equal(body.envs.GH_TOKEN, "ghs_SECRET_PLACEHOLDER");
  assert.equal(body.envs.GITHUB_TOKEN, "ghs_SECRET_PLACEHOLDER");
  assert.equal(body.envs.GH_CONFIG_DIR, "/tmp/gh-app-config");
  assert.equal(body.envs.ST_ISSUE, "42");
  assert.equal(body.envs.ST_BRANCH, "chore/issue-42");
  assert.deepEqual(JSON.parse(body.envs.ST_FILES), ["AGENTS.md", "docs/MAP.md"]);
  assert.ok(!body.cmd.includes("ghs_SECRET_PLACEHOLDER"), "token must not be in cmd");
  assert.equal(body.noHistory, true);
  // Guards and write path are in the script, guards before the fetch.
  for (const needle of ["STOP: ", "s:blocked", "s:review", "'status', '--porcelain'", "show-ref", "'fetch', 'origin', base_branch", "ls-remote", "'checkout', '-b'", "--remove-label", "s:doing", "stale s:ready", "PARTIAL", "body_excerpt", "docs/MAP.md", "docs/decisions/", "'label', 'list'", "'pr', 'list', '--state', 'merged'"]) {
    assert.ok(body.cmd.includes(needle), `script missing ${needle}`);
  }
  assert.ok(body.cmd.indexOf("s:blocked") < body.cmd.indexOf("'fetch', 'origin', base_branch"), "guards run before any write");
  assert.equal(body.envs.WB_REPO, "example-owner/project-a");
  assert.equal(body.envs.WB_BASE, "master");
  assert.equal(body.envs.WB_LABELS, "1");
  assert.ok(body.cmd.indexOf("'status', '--porcelain'") < body.cmd.indexOf("'checkout', '-b'"), "dirty check before checkout");
  _resetTokenCacheForTests();
});

test("write_files validation rejects dup/escape/oversize before any API call", async () => {
  let called = false;
  const deps = { fetchImpl: async () => { called = true; return new Response(null); }, sleepImpl: async () => {} };
  const env = { INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test" };
  await assert.rejects(callTool("write_files", { files: [] }, env, deps), /1 to 12/);
  await assert.rejects(
    callTool("write_files", { files: Array.from({ length: 13 }, (_, i) => ({ path: `f${i}.md`, content: "x" })) }, env, deps),
    /1 to 12/,
  );
  await assert.rejects(
    callTool("write_files", { files: [{ path: "a/b.md", content: "x" }, { path: "a/./b.md", content: "y" }] }, env, deps),
    /duplicate path/,
  );
  await assert.rejects(
    callTool("write_files", { files: [{ path: "ok.md", content: "x" }, { path: "../evil.md", content: "y" }] }, env, deps),
    /escapes/,
  );
  await assert.rejects(
    callTool("write_files", { files: [{ path: "big.md", content: "x".repeat(1024 * 1024 + 1) }] }, env, deps),
    /exceeds 1MiB/,
  );
  await assert.rejects(
    callTool(
      "write_files",
      { files: [0, 1, 2].map((i) => ({ path: `f${i}.md`, content: "x".repeat(700 * 1024) })) },
      env,
      deps,
    ),
    /exceeds 2MiB/,
  );
  await assert.rejects(callTool("write_files", { files: [{ path: "a.md" }] }, env, deps), /must be \{path/);
  assert.equal(called, false, "no API call may happen before validation passes");
});

test("write_files writes the batch in one lease and reports bytes", async () => {
  const puts = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/activity-leases/")) return new Response(null, { status: 200 });
    if (u.includes("/files?path=")) {
      puts.push({ url: u, body: init.body });
      return new Response(null, { status: 200 });
    }
    if (u.endsWith("/exec")) {
      return new Response(
        JSON.stringify({ exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const deps = { fetchImpl, sleepImpl: async () => {} };
  const env = { INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test" };
  const ok = await callTool(
    "write_files",
    { files: [{ path: "docs/a.md", content: "hello" }, { path: "src/b.js", content: "héllo" }] },
    env,
    deps,
  );
  assert.equal(ok.isError, false);
  assert.match(ok.content[0].text, /wrote docs\/a\.md \(5 bytes\)/);
  assert.match(ok.content[0].text, /wrote src\/b\.js \(6 bytes\)/);
  assert.match(ok.content[0].text, /total: 2 files, 11 bytes/);
  assert.equal(puts.length, 2);
  assert.ok(decodeURIComponent(puts[0].url).includes("/data/home/workspaces/project-a/docs/a.md"));
  assert.equal(puts[1].body, "héllo");
});

test("finish_task validation rejects bad signature/Refs/relay before any API call", async () => {
  let called = false;
  const deps = { fetchImpl: async () => { called = true; return new Response(null); }, sleepImpl: async () => {} };
  const env = { INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test" };
  const base = { issue_number: 42, pr_title: "feat: x", pr_body: "[gemini-app/neon · abc1234]\n\nRefs #42" };
  await assert.rejects(callTool("finish_task", { ...base, pr_body: "no signature\n\nRefs #42" }, env, deps), /signature/);
  await assert.rejects(callTool("finish_task", { ...base, pr_body: "[owner · 2026-12-22]\n\nRefs #42" }, env, deps), /signature/);
  await assert.rejects(callTool("finish_task", { ...base, pr_body: "[gemini-app/neon · abc1234]\n\nno refs" }, env, deps), /Refs #42 or Closes #42/);
  await assert.rejects(
    callTool("finish_task", { ...base, pr_body: "[gemini-app/neon · abc1234]\n\nRefs #420" }, env, deps),
    /Refs #42 or Closes #42/,
    "Refs #420 must not satisfy issue 42",
  );
  await assert.rejects(callTool("finish_task", { ...base, relay_section: "relay r2\nCross-issue todo: -" }, env, deps), /must start with ## Current relay/);
  await assert.rejects(callTool("finish_task", { ...base, relay_section: "## Current relay\nr2" }, env, deps), /Cross-issue todo/);
  await assert.rejects(callTool("finish_task", { ...base, relay_section: "## Current relay\nCross-issue todo: -" }, env, deps), /generation/);
  await assert.rejects(callTool("finish_task", { ...base, expected_relay_generation: -1 }, env, deps), /expected_relay_generation/);
  await assert.rejects(callTool("finish_task", { ...base, commit_message: "  " }, env, deps), /commit_message/);
  await assert.rejects(callTool("finish_task", { pr_title: "x", pr_body: base.pr_body }, env, deps), /issue_number/);
  assert.equal(called, false);
});

test("finish_task: one exec, token in envs only, script carries STOP guards and idempotency", async () => {
  _resetTokenCacheForTests();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
  };
  const execBodies = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("api.github.com/app/installations")) {
      return new Response(
        JSON.stringify({ token: "ghs_SECRET_PLACEHOLDER", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.includes("/activity-leases/")) return new Response(null, { status: 200 });
    if (u.endsWith("/exec")) {
      const body = JSON.parse(init.body);
      execBodies.push(body);
      const stdout = body.cmd.includes("finish_task report")
        ? "## finish_task report\nbranch: chore/issue-42\nPR: created #43 https://example.test/pull/43"
        : "";
      return new Response(
        JSON.stringify({ exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const deps = { fetchImpl, sleepImpl: async () => {} };
  const relay = "## Current relay\n- relay generation: r2\n- Cross-issue todo: -";
  const ok = await callTool(
    "finish_task",
    {
      issue_number: 42,
      pr_title: "feat: label lifecycle",
      pr_body: "[gemini-app/neon · abc1234]\n\nRefs #42",
      commit_message: "feat: label lifecycle",
      relay_section: relay,
      expected_relay_generation: 1,
    },
    env,
    deps,
  );
  assert.equal(ok.isError, false);
  assert.match(ok.content[0].text, /finish_task report/);
  const main = execBodies.filter((b) => b.cmd.includes("finish_task report"));
  assert.equal(main.length, 1, "exactly one finish exec (plus best-effort event log)");
  const body = main[0];
  assert.equal(body.envs.GH_TOKEN, "ghs_SECRET_PLACEHOLDER");
  assert.equal(body.envs.GITHUB_TOKEN, "ghs_SECRET_PLACEHOLDER");
  assert.equal(body.envs.FT_ISSUE, "42");
  assert.equal(body.envs.FT_EXPECTED_GEN, "1");
  assert.equal(body.envs.FT_RELAY_SECTION, relay);
  assert.ok(!body.cmd.includes("ghs_SECRET_PLACEHOLDER"), "token must not be in cmd");
  assert.equal(body.noHistory, true);
  for (const needle of [
    "STOP: ", "master", "signature", "Refs|Closes", "relay generation mismatch",
    "exactly one more", "Cross-issue todo", "no commit_message was given",
    "'add', '-A'", "'commit', '-m'", "HEAD:refs/heads/", "'pr', 'list', '--head'",
    "reusing existing open PR", "already merged", "'pr', 'create'",
    "s:blocked", "s:review", "--remove-label", "--body-file",
    "already carries this exact", "read-back verified", "FAILED at", "not done:",
  ]) {
    assert.ok(body.cmd.includes(needle), `script missing ${needle}`);
  }
  const pushAt = body.cmd.indexOf("HEAD:refs/heads/");
  assert.ok(body.cmd.indexOf("signature") < pushAt, "signature guard before push");
  assert.ok(body.cmd.indexOf("relay generation mismatch") < pushAt, "relay guard before push");
  assert.ok(body.cmd.indexOf("no commit_message was given") < body.cmd.indexOf("'commit', '-m'"), "dirty guard before commit");
  assert.ok(pushAt < body.cmd.indexOf("'pr', 'create'"), "push before PR create");
  // The embedded python must at least compile.
  const script = body.cmd.split("<<'PYEOF'\n")[1].split("\nPYEOF")[0];
  const compiled = spawnSync("python3", ["-c", "import sys; compile(sys.stdin.read(), 'finish_task', 'exec')"], {
    input: script,
    encoding: "utf8",
  });
  assert.equal(compiled.status, 0, compiled.stderr);
  _resetTokenCacheForTests();
});

test("git_push_branch: token in envs only, never in cmd; master refused", async () => {
  _resetTokenCacheForTests();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
  };
  const execBodies = [];
  let branch = "fix/cards";
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("api.github.com/app/installations")) {
      return new Response(
        JSON.stringify({ token: "ghs_SECRET_PLACEHOLDER", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.includes("/activity-leases/")) return new Response(null, { status: 200 });
    if (u.endsWith("/exec")) {
      const body = JSON.parse(init.body);
      execBodies.push(body);
      const stdout = body.cmd.includes("branch --show-current") ? `${branch}\n` : "pushed";
      return new Response(
        JSON.stringify({ exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const deps = { fetchImpl, sleepImpl: async () => {} };

  const ok = await callTool("git_push_branch", {}, env, deps);
  assert.equal(ok.isError, false);
  const pushBody = execBodies.find((b) => b.cmd.includes("HEAD:refs/heads/"));
  assert.equal(pushBody.envs.GITHUB_TOKEN, "ghs_SECRET_PLACEHOLDER");
  assert.ok(!pushBody.cmd.includes("ghs_SECRET_PLACEHOLDER"), "token must not be in cmd");
  assert.equal(pushBody.noHistory, true);
  assert.match(pushBody.cmd, /HEAD:refs\/heads\/fix\/cards/);

  branch = "master";
  await assert.rejects(callTool("git_push_branch", {}, env, deps), /refusing to push master/);
  _resetTokenCacheForTests();
});

// --- OAuth + MCP end-to-end with an in-process password hash ---

async function makeEnv() {
  const iterations = 1000; // test speed only; production hash uses 10000
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-password"), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, keyMaterial, 256);
  const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    WORKSPACE_DIR: "/data/home/workspaces/project-a",
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    OAUTH_SIGNING_KEY: "test-signing-key-placeholder",
    MCP_OAUTH_PASSWORD_HASH: `pbkdf2_sha256:${iterations}:${b64(salt)}:${b64(bits)}`,
    INSTABOX_API_KEY: "ibk_test", INSTABOX_MACHINE_ID: "m_test",
  };
}

test("OAuth DCR + PKCE flow issues tokens; /mcp/<ws> requires Bearer and lists tools", async () => {
  const env = await makeEnv();
  const origin = "https://workbench.example.com";
  const req = (path, init) => handleRequest(new Request(`${origin}${path}`, init), env);

  // Unauthenticated MCP call -> 401 with resource metadata pointer.
  const unauth = await req("/mcp/project-a", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("WWW-Authenticate"), /oauth-protected-resource\/mcp\/project-a/);

  // Discovery documents.
  const meta = await (await req("/.well-known/oauth-authorization-server")).json();
  assert.equal(meta.registration_endpoint, `${origin}/oauth/register`);
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);

  // Dynamic client registration.
  const reg = await req("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["https://gemini.google.com/callback"], client_name: "Gemini" }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();

  // Authorize -> approve page redirect.
  const verifier = "test-verifier-0123456789-0123456789-0123456789";
  const challengeBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = Buffer.from(challengeBytes).toString("base64url");
  const authUrl = `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client_id)}` +
    `&redirect_uri=${encodeURIComponent("https://gemini.google.com/callback")}` +
    `&code_challenge=${challenge}&code_challenge_method=S256&state=xyz` +
    `&resource=${encodeURIComponent(`${origin}/mcp/project-a`)}`;
  const authRes = await req(authUrl);
  assert.equal(authRes.status, 302);
  const approveUrl = new URL(authRes.headers.get("Location"));
  const txn = approveUrl.searchParams.get("txn");
  assert.ok(txn);

  // Wrong password rejected, right password yields code.
  const form = (password) => ({
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ txn, password }).toString(),
  });
  assert.equal((await req("/oauth/approve", form("wrong"))).status, 401);
  const approved = await req("/oauth/approve", form("test-password"));
  assert.equal(approved.status, 302);
  const callback = new URL(approved.headers.get("Location"));
  assert.equal(callback.searchParams.get("state"), "xyz");
  const code = callback.searchParams.get("code");
  assert.ok(code);

  // Token exchange with PKCE verifier.
  const tokenRes = await req("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: "https://gemini.google.com/callback",
    }).toString(),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.ok(tokens.access_token && tokens.refresh_token);

  // Authenticated MCP initialize + tools/list.
  const mcp = (payload) => req("/mcp/project-a", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify(payload),
  });
  const initRes = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.match(initRes.headers.get("mcp-session-id") || "", /^[0-9a-f-]{36}$/, "initialize mints Mcp-Session-Id");
  const init = await initRes.json();
  assert.equal(init.result.serverInfo.name, "workbench-mcp");
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.match(init.result.instructions, /FIRST call MUST be start_task/);
  assert.match(init.result.instructions, /ONE write_files call/);
  assert.match(init.result.instructions, /ONE finish_task call/);
  assert.match(init.result.instructions, /VIEW\/REVIEW.*FIRST call MUST be task_context/);
  assert.match(init.result.instructions, /health check.*FIRST call MUST be health_check/);
  assert.match(init.result.instructions, /Never serially cold-start/);
  assert.ok(!init.result.instructions.includes("Call it once per task"), "once-per-task rule relaxed");
  const list = await (await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.equal(list.result.tools.length, 15);
  for (const tool of list.result.tools) {
    assert.ok(tool.annotations, `${tool.name} annotations served in tools/list`);
  }
  const notif = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif.status, 202);
});
