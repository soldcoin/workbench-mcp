import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { handleRequest } from "../src/index.js";
import { signBlob } from "../src/oauth.js";
import { callTool, toolsForWorkspace, PY_BUNDLE_HELPERS } from "../src/tools.js";
import { _resetTokenCacheForTests } from "../src/github.js";
import {
  WORKSPACES,
  parseWorkspacesJson,
  getWorkspaces,
  getWorkspace,
  resolveMainHost,
  resolveWorkspaceRoute,
  workspaceIdFromResource,
} from "../src/workspaces.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const { privateKey: TEST_RSA_KEY } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEST_PEM = TEST_RSA_KEY.export({ type: "pkcs1", format: "pem" });
const TEST_PASSWORD_HASH =
  "pbkdf2_sha256:10000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

function findNodeModulesDir(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, "node_modules");
    if (
      fs.existsSync(path.join(candidate, "cf", "bin", "cf")) &&
      fs.existsSync(path.join(candidate, "@cloudflare", "vite-plugin", "package.json"))
    ) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error("Could not locate node_modules containing cf and @cloudflare/vite-plugin");
    }
    dir = parent;
  }
}

function buildWorkerConfig(configSourceOverride) {
  const nodeModulesDir = findNodeModulesDir(REPO_ROOT);
  const cfBin = path.join(nodeModulesDir, "cf", "bin", "cf");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-mcp-cf-build-"));
  try {
    for (const entry of ["package.json", "vite.config.ts", "src"]) {
      fs.symlinkSync(path.join(REPO_ROOT, entry), path.join(tmpDir, entry));
    }
    fs.symlinkSync(nodeModulesDir, path.join(tmpDir, "node_modules"));
    if (typeof configSourceOverride === "string") {
      fs.writeFileSync(path.join(tmpDir, "cloudflare.config.ts"), configSourceOverride, "utf8");
    } else {
      fs.symlinkSync(
        path.join(REPO_ROOT, "cloudflare.config.ts"),
        path.join(tmpDir, "cloudflare.config.ts"),
      );
    }

    const buildEnv = { ...process.env };
    delete buildEnv.WORKBENCH_DOMAINS;
    delete buildEnv.WORKBENCH_WORKERS_DEV;

    const res = spawnSync(process.execPath, [cfBin, "build"], {
      cwd: tmpDir,
      encoding: "utf8",
      env: buildEnv,
    });
    assert.equal(
      res.status,
      0,
      `cf build failed (exit ${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );

    const configPath = path.join(
      tmpDir,
      ".cloudflare",
      "output",
      "v1",
      "workers",
      "default",
      "worker.config.json",
    );
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function extractSecretBindings(workerConfig) {
  const names = new Set();
  if (workerConfig?.env && typeof workerConfig.env === "object") {
    for (const [name, binding] of Object.entries(workerConfig.env)) {
      if (binding?.type === "secret") names.add(name);
    }
  }
  if (Array.isArray(workerConfig?.secrets?.required)) {
    for (const name of workerConfig.secrets.required) names.add(name);
  }
  return Array.from(names).sort();
}

function assertNoDeployTimeSecretBindings(workerConfig) {
  const secretBindings = extractSecretBindings(workerConfig);
  assert.deepEqual(
    secretBindings,
    [],
    `cloudflare.config.ts must not declare deploy-time secret bindings (found: ${secretBindings.join(", ")})`,
  );
}

const CUSTOM_WORKSPACES_OBJ = {
  "service-alpha": {
    repoOwner: "acme-org",
    repoName: "service-alpha",
    baseBranch: "main",
    gitUserName: "Release Bot",
    gitUserEmail: "bot@acme.example",
    profile: {
      governance: "full",
      labels: true,
      relay: true,
      cf: true,
      charterFile: "AGENTS.md",
      mapFile: "docs/ARCHITECTURE.md",
      relayTerms: {
        relayHeadings: ["## Estado actual"],
        crossHeadings: ["Tareas cruzadas"],
        transferMarkers: ["[traslado", "traslado #"],
        holderKeys: ["Responsable actual", "responsable"],
        transferPatterns: ["movido a\\s*#\\d+"],
        negationPatterns: ["\\bsin traslados(?: cruzados)?\\b"],
      },
    },
  },
  "service-beta": {
    repoOwner: null,
    repoName: null,
    baseBranch: "main",
    cloneDir: "/data/custom/service-beta",
    gitUserName: "Release Bot",
    gitUserEmail: "bot@acme.example",
    profile: {
      governance: "light",
    },
  },
};

const CUSTOM_ENV = {
  WORKSPACE_DIR: "/data/home/workspaces/service-alpha",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY: TEST_PEM,
  OAUTH_SIGNING_KEY: "test-signing-key-placeholder",
  MCP_OAUTH_PASSWORD_HASH: TEST_PASSWORD_HASH,
  INSTABOX_API_KEY: "ibk_test_placeholder",
  INSTABOX_MACHINE_ID: "m_test",
  WORKSPACES_JSON: JSON.stringify(CUSTOM_WORKSPACES_OBJ),
};

test("WORKSPACES_JSON falls back to built-in examples when unset or blank", () => {
  assert.equal(getWorkspaces(undefined), WORKSPACES);
  assert.equal(getWorkspaces({}), WORKSPACES);
  assert.equal(getWorkspaces({ WORKSPACES_JSON: "" }), WORKSPACES);
  assert.equal(getWorkspaces({ WORKSPACES_JSON: "   \n  " }), WORKSPACES);
  assert.equal(getWorkspace("project-a", {}), WORKSPACES["project-a"]);

  const roundTrip = parseWorkspacesJson(JSON.stringify(WORKSPACES));
  assert.deepEqual(Object.keys(roundTrip), ["project-a", "project-b"]);
  assert.equal(roundTrip["project-a"].cloneDir, "/data/home/workspaces/project-a");
  assert.equal(roundTrip["project-b"].repoOwner, null);
});

test("WORKSPACES_JSON parses external workspaces, derives cloneDir, and wires endpoints", async () => {
  const registry = getWorkspaces(CUSTOM_ENV);
  assert.deepEqual(Object.keys(registry), ["service-alpha", "service-beta"]);
  assert.equal(registry["service-alpha"].id, "service-alpha");
  assert.equal(registry["service-alpha"].displayName, "service-alpha");
  assert.equal(registry["service-alpha"].cloneDir, "/data/home/workspaces/service-alpha");
  assert.equal(registry["service-beta"].cloneDir, "/data/custom/service-beta");
  assert.equal(registry["service-beta"].profile.labels, false);
  assert.equal(registry["service-beta"].profile.relay, false);
  assert.equal(registry["service-beta"].profile.cf, false);
  assert.equal(getWorkspace("project-a", CUSTOM_ENV), null);

  const health = await (
    await handleRequest(new Request("https://bridge.acme.example/healthz"), CUSTOM_ENV)
  ).json();
  assert.deepEqual(health, { ok: true });

  const oldWsRes = await handleRequest(
    new Request("https://bridge.acme.example/mcp/project-a", { method: "POST" }),
    CUSTOM_ENV,
  );
  assert.equal(oldWsRes.status, 404);

  const token = await signBlob(CUSTOM_ENV, {
    typ: "access",
    scope: "mcp",
    workspace: "service-alpha",
    resource: "https://service-alpha.acme.example/mcp",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const listRes = await handleRequest(
    new Request("https://service-alpha.acme.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    CUSTOM_ENV,
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  const finishTool = listJson.result.tools.find((t) => t.name === "finish_task");
  assert.match(finishTool.description, /## Estado actual/);
  assert.match(finishTool.description, /Tareas cruzadas/);
  assert.match(finishTool.inputSchema.properties.relay_section.description, /## Estado actual/);
});

test("init_workspace quotes gitUserName containing spaces and uses externalized cloneDir", async () => {
  _resetTokenCacheForTests();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    ...CUSTOM_ENV,
    INSTABOX_API_KEY: "ibk_test",
    INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
  };
  const commands = [];
  const client = {
    workspaceDir: "",
    withLease: async (_ttl, fn) => fn(),
    exec: async ({ cmd }) => {
      commands.push(cmd);
      if (cmd.startsWith("test -d ")) return { exitCode: 0, stdout: "missing\n", stderr: "" };
      return { exitCode: 0, stdout: "ready\n", stderr: "" };
    },
  };
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({ token: "ghs_test", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    );

  const res = await callTool("init_workspace", {}, env, {
    workspace: "service-alpha",
    client,
    fetchImpl,
  });
  assert.equal(res.isError, false);
  const cloneCmd = commands.find((c) => c.includes("git config user.name"));
  assert.ok(cloneCmd, "clone command executed");
  assert.ok(cloneCmd.includes("'/data/home/workspaces/service-alpha'"));
  assert.ok(cloneCmd.includes("git config user.name 'Release Bot'"));
  _resetTokenCacheForTests();
});

test("invalid WORKSPACES_JSON and MAIN_HOST fail closed without silent fallback", async () => {
  const validEntry = CUSTOM_WORKSPACES_OBJ["service-alpha"];
  const badJsonCases = [
    ["malformed JSON", "{not-valid-json"],
    ["array top-level", "[]"],
    ["empty registry", "{}"],
    ["invalid workspace key", JSON.stringify({ UPPER_ID: validEntry })],
    ["mismatched id", JSON.stringify({ "service-alpha": { ...validEntry, id: "other" } })],
    [
      "missing repoOwner",
      JSON.stringify({
        "service-alpha": (() => {
          const c = { ...validEntry };
          delete c.repoOwner;
          return c;
        })(),
      }),
    ],
    [
      "half-null repo",
      JSON.stringify({ "service-alpha": { ...validEntry, repoName: null } }),
    ],
    [
      "missing baseBranch",
      JSON.stringify({
        "service-alpha": (() => {
          const c = { ...validEntry };
          delete c.baseBranch;
          return c;
        })(),
      }),
    ],
    [
      "missing gitUserName",
      JSON.stringify({
        "service-alpha": (() => {
          const c = { ...validEntry };
          delete c.gitUserName;
          return c;
        })(),
      }),
    ],
    [
      "missing profile",
      JSON.stringify({
        "service-alpha": (() => {
          const c = { ...validEntry };
          delete c.profile;
          return c;
        })(),
      }),
    ],
    [
      "invalid governance",
      JSON.stringify({
        "service-alpha": { ...validEntry, profile: { governance: "enterprise" } },
      }),
    ],
    [
      "relative cloneDir",
      JSON.stringify({
        "service-alpha": { ...validEntry, cloneDir: "relative/path" },
      }),
    ],
    [
      "traversal charterFile",
      JSON.stringify({
        "service-alpha": {
          ...validEntry,
          profile: { governance: "light", charterFile: "../outside.md" },
        },
      }),
    ],
    [
      "unknown relayTerms field",
      JSON.stringify({
        "service-alpha": {
          ...validEntry,
          profile: { governance: "full", relayTerms: { unknownField: ["x"] } },
        },
      }),
    ],
    [
      "empty relayHeadings",
      JSON.stringify({
        "service-alpha": {
          ...validEntry,
          profile: { governance: "full", relayTerms: { relayHeadings: [] } },
        },
      }),
    ],
  ];

  for (const [label, raw] of badJsonCases) {
    assert.throws(() => getWorkspaces({ WORKSPACES_JSON: raw }), /invalid WORKSPACES_JSON/, label);
    const res = await handleRequest(
      new Request("https://workbench.example.com/healthz"),
      { OAUTH_SIGNING_KEY: "k", WORKSPACES_JSON: raw },
    );
    assert.equal(res.status, 500, `HTTP 500 expected for ${label}`);
    const body = await res.json();
    assert.deepEqual(body, { error: "server_error" }, label);
  }

  await assert.rejects(
    callTool(
      "workspace_status",
      {},
      { WORKSPACES_JSON: "{bad", INSTABOX_API_KEY: "ibk", INSTABOX_MACHINE_ID: "m" },
      { fetchImpl: async () => { throw new Error("must not call network"); } },
    ),
    /invalid WORKSPACES_JSON/,
  );

  const badHostRes = await handleRequest(
    new Request("https://workbench.example.com/healthz"),
    { OAUTH_SIGNING_KEY: "k", MAIN_HOST: "https://workbench.example.com/path" },
  );
  assert.equal(badHostRes.status, 500);
  assert.deepEqual(await badHostRes.json(), { error: "server_error" });
});

test("relayTerms injection overrides relay headings, cross-issue items, holder extraction, and finish_task", async () => {
  const ws = getWorkspace("service-alpha", CUSTOM_ENV);
  const fullWidthColon = String.fromCharCode(0xff1a);
  const accentedWord = `gen${String.fromCharCode(0xe9)}`;

  // 1. Python bundle helpers respect WB_RELAY_TERMS for non-English templates.
  const py = [
    ...PY_BUNDLE_HELPERS,
    "body = 'intro\\n' + ('x' * 4500) + '\\n## Estado actual r3\\n- **Responsable actual**" +
      fullWidthColon +
      " agente-uno\\n### Tareas cruzadas\\n- [ ] [traslado #19] revisar rutas'",
    "sec = relay_section(body)",
    "assert sec.startswith('## Estado actual r3'), sec",
    "assert relay_holder(sec) == 'agente-uno', relay_holder(sec)",
    "ex = body_excerpt(body, 3000)",
    "assert '## Estado actual r3' in ex and '[traslado #19]' in ex, ex",
    "cross = cross_section(sec)",
    "assert 'Tareas cruzadas' in cross and '[traslado #19]' in cross, cross",
    "assert is_transfer_text('Nota: movido a #19 para cierre')",
    "assert is_transfer_text('[traslado #19] pendiente')",
    "assert not is_transfer_text('Revision limpia, sin traslados cruzados pendientes')",
    "print('ok')",
  ].join("\n");
  const pyRes = spawnSync("python3", ["-c", py], {
    encoding: "utf8",
    env: { ...process.env, WB_RELAY_TERMS: JSON.stringify(ws.profile.relayTerms) },
  });
  assert.equal(pyRes.status, 0, pyRes.stderr);
  assert.match(pyRes.stdout, /ok/);

  // 2. toolsForWorkspace reflects localized headings.
  const tools = toolsForWorkspace(ws);
  const startTool = tools.find((t) => t.name === "start_task");
  assert.match(startTool.description, /## Estado actual/);

  // 3. finish_task JS pre-validation and Python script enforce localized relayTerms.
  const baseArgs = {
    issue_number: 7,
    pr_title: "feat: externalized config",
    pr_body: "[gemini-app/pro · 1234abc]\n\nRefs #7",
  };
  await assert.rejects(
    callTool(
      "finish_task",
      { ...baseArgs, relay_section: "## Current relay r2\n- Cross-issue todo: none" },
      CUSTOM_ENV,
      { workspace: "service-alpha", fetchImpl: async () => { throw new Error("must not call"); } },
    ),
    /must start with ## Estado actual/,
  );
  await assert.rejects(
    callTool(
      "finish_task",
      { ...baseArgs, relay_section: "## Estado actual r2\n- sin lista" },
      CUSTOM_ENV,
      { workspace: "service-alpha", fetchImpl: async () => { throw new Error("must not call"); } },
    ),
    /must contain the Tareas cruzadas line/,
  );

  _resetTokenCacheForTests();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    ...CUSTOM_ENV,
    INSTABOX_API_KEY: "ibk_test",
    INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
  };
  let capturedExec = null;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("api.github.com/app/installations")) {
      return new Response(
        JSON.stringify({ token: "ghs_test", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.includes("/activity-leases/")) return new Response(null, { status: 200 });
    if (u.endsWith("/exec")) {
      const body = JSON.parse(init.body);
      if (body.cmd.includes("finish_task report")) capturedExec = body;
      return new Response(
        JSON.stringify({
          exitCode: 0,
          stdout: "## finish_task report\ndone: push, PR, labels and relay are in the state reported above",
          stderr: "",
          timedOut: false,
          truncated: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  const localizedRelay = `## Estado actual\n- ${accentedWord}r2\n- Responsable actual: bot\n- Tareas cruzadas: ninguna`;
  const ok = await callTool(
    "finish_task",
    { ...baseArgs, relay_section: localizedRelay, expected_relay_generation: 1 },
    env,
    { workspace: "service-alpha", fetchImpl, sleepImpl: async () => {} },
  );
  assert.equal(ok.isError, false);
  assert.ok(capturedExec, "finish_task exec ran");
  assert.deepEqual(JSON.parse(capturedExec.envs.WB_RELAY_TERMS).relayHeadings, ["Estado actual"]);
  _resetTokenCacheForTests();
});

test("MAIN_HOST derivation, Host header forwarding, and workers.dev path mode", async () => {
  // 1. Unset MAIN_HOST derives from request URL / Host header.
  assert.equal(
    resolveMainHost(CUSTOM_ENV, "https://hub.acme.example/mcp/service-alpha"),
    "hub.acme.example",
  );
  assert.equal(
    resolveMainHost(CUSTOM_ENV, "https://service-alpha.acme.example/mcp"),
    "workbench.acme.example",
  );
  assert.equal(
    resolveMainHost(CUSTOM_ENV, "https://workbench-mcp.team.workers.dev/mcp/service-alpha"),
    "workbench-mcp.team.workers.dev",
  );

  // Custom domain path mode + host mode without MAIN_HOST set.
  const pathRoute = resolveWorkspaceRoute("https://hub.acme.example/mcp/service-alpha", CUSTOM_ENV);
  assert.equal(pathRoute?.mode, "path");
  assert.equal(pathRoute?.workspace.id, "service-alpha");
  assert.equal(resolveWorkspaceRoute("https://hub.acme.example/mcp", CUSTOM_ENV), null);

  const hostRoute = resolveWorkspaceRoute("https://service-alpha.acme.example/mcp", CUSTOM_ENV);
  assert.equal(hostRoute?.mode, "host");
  assert.equal(hostRoute?.workspace.id, "service-alpha");

  // Apex domain does not misfire host mode, while path mode works.
  assert.equal(resolveWorkspaceRoute("https://service-alpha.example/mcp", CUSTOM_ENV), null);
  assert.equal(
    resolveWorkspaceRoute("https://service-alpha.example/mcp/service-alpha", CUSTOM_ENV)?.mode,
    "path",
  );

  // 2. workers.dev supports /mcp/<workspace> path mode and rejects /mcp host mode
  //    even if the worker subdomain starts with a workspace id.
  const workersDevPath = resolveWorkspaceRoute(
    "https://workbench-mcp.team.workers.dev/mcp/service-alpha",
    CUSTOM_ENV,
  );
  assert.equal(workersDevPath?.mode, "path");
  assert.equal(workersDevPath?.workspace.id, "service-alpha");
  assert.equal(
    workspaceIdFromResource("https://workbench-mcp.team.workers.dev/mcp/service-alpha", CUSTOM_ENV),
    "service-alpha",
  );
  assert.equal(
    resolveWorkspaceRoute("https://service-alpha.team.workers.dev/mcp", CUSTOM_ENV),
    null,
  );
  assert.equal(
    resolveWorkspaceRoute("https://service-alpha.team.workers.dev/mcp/service-beta", CUSTOM_ENV)?.workspace.id,
    "service-beta",
  );

  // 3. Request Host header overrides internal URL authority when MAIN_HOST is unset.
  const unauthWorkersDev = await handleRequest(
    new Request("https://internal.invalid/mcp/service-alpha", {
      method: "POST",
      headers: { Host: "workbench-mcp.team.workers.dev", "X-Forwarded-Proto": "https" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    CUSTOM_ENV,
  );
  assert.equal(unauthWorkersDev.status, 401);
  assert.match(
    unauthWorkersDev.headers.get("WWW-Authenticate") || "",
    /https:\/\/workbench-mcp\.team\.workers\.dev\/\.well-known\/oauth-protected-resource\/mcp\/service-alpha/,
  );

  // 4. Explicit MAIN_HOST pins the main host and constrains sibling subdomains.
  const pinnedEnv = { ...CUSTOM_ENV, MAIN_HOST: "service-alpha.acme.example" };
  assert.equal(resolveWorkspaceRoute("https://service-alpha.acme.example/mcp", pinnedEnv), null);
  assert.equal(
    resolveWorkspaceRoute("https://service-alpha.acme.example/mcp/service-alpha", pinnedEnv)?.mode,
    "path",
  );
  assert.equal(
    resolveWorkspaceRoute("https://service-beta.acme.example/mcp", pinnedEnv)?.workspace.id,
    "service-beta",
  );
  assert.equal(
    resolveWorkspaceRoute("https://service-beta.other.example/mcp", pinnedEnv),
    null,
  );
});

test("built Worker configuration declares no deploy-time secret bindings so fresh Deploy Button publishes cleanly", () => {
  const workerConfig = buildWorkerConfig();
  assertNoDeployTimeSecretBindings(workerConfig);
});

test("deploy-time secret binding check rejects an accidental bindings.secret() entry", () => {
  const configSource = fs.readFileSync(path.join(REPO_ROOT, "cloudflare.config.ts"), "utf8");
  const modifiedSource = configSource
    .replace('import { defineConfig } from "cf/config";', 'import { bindings, defineConfig } from "cf/config";')
    .replace(
      "observability: { enabled: true },",
      "observability: { enabled: true },\n    env: { WORKSPACE_DIR: bindings.secret() },",
    );
  assert.notEqual(modifiedSource, configSource, "expected observability block in config");

  const workerConfig = buildWorkerConfig(modifiedSource);
  assert.equal(extractSecretBindings(workerConfig).includes("WORKSPACE_DIR"), true);
  assert.throws(() => assertNoDeployTimeSecretBindings(workerConfig), assert.AssertionError);
});
