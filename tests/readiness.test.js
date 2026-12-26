import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { handleRequest } from "../src/index.js";
import { signBlob } from "../src/oauth.js";
import {
  REQUIRED_CORE_SECRETS,
  validateRuntimeConfig,
  isRuntimeReady,
} from "../src/config.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const TEST_PASSWORD_HASH =
  "pbkdf2_sha256:10000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const CORE_ENV = {
  WORKSPACE_DIR: "/data/home/workspaces/project-a",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY: TEST_PEM,
  OAUTH_SIGNING_KEY: "test-signing-key-placeholder",
  MCP_OAUTH_PASSWORD_HASH: TEST_PASSWORD_HASH,
};

const INSTABOX_ENV = {
  ...CORE_ENV,
  INSTABOX_API_KEY: "ibk_test_placeholder",
  INSTABOX_MACHINE_ID: "machine-test-01",
};

const LOCAL_ENV = {
  ...CORE_ENV,
  EXECUTION_BACKEND: "local",
  RUNNER_URL: "https://runner.example.com",
  RUNNER_TOKEN: "runner-token-placeholder",
  WORKBENCH_HOME: "/home/runner/workbench",
  WORKSPACE_DIR: "/home/runner/workbench/workspaces/project-a",
};

async function dumpResponse(res) {
  const text = await res.text();
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return { status: res.status, text, combined: `${headers}\n${text}` };
}

function assertNoPublicDiagnosticLeaks(dump, label) {
  const forbidden = [
    ...REQUIRED_CORE_SECRETS,
    "INSTABOX_API_KEY",
    "INSTABOX_MACHINE_ID",
    "RUNNER_URL",
    "RUNNER_TOKEN",
    "WORKSPACES_JSON",
    "MAIN_HOST",
    "project-a",
    "project-b",
    "BEGIN RSA PRIVATE KEY",
    "ibk_test_placeholder",
    "runner-token-placeholder",
  ];
  for (const needle of forbidden) {
    assert.ok(
      !dump.combined.includes(needle),
      `${label}: response leaked ${JSON.stringify(needle)} in:\n${dump.combined}`,
    );
  }
}

test("empty environment keeps /healthz live while /readyz, OAuth, and MCP fail closed", async () => {
  const emptyEnv = {};
  const status = validateRuntimeConfig(emptyEnv);
  assert.equal(status.ready, false);
  assert.equal(isRuntimeReady(emptyEnv), false);

  const health = await dumpResponse(
    await handleRequest(new Request("https://workbench-mcp.team.workers.dev/healthz"), emptyEnv),
  );
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.text), { ok: true });
  assertNoPublicDiagnosticLeaks(health, "empty /healthz");

  const ready = await dumpResponse(
    await handleRequest(new Request("https://workbench-mcp.team.workers.dev/readyz"), emptyEnv),
  );
  assert.equal(ready.status, 503);
  assert.deepEqual(JSON.parse(ready.text), { ready: false });
  assertNoPublicDiagnosticLeaks(ready, "empty /readyz");

  const register = await dumpResponse(
    await handleRequest(
      new Request("https://workbench-mcp.team.workers.dev/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://client.example.test/cb"] }),
      }),
      emptyEnv,
    ),
  );
  assert.equal(register.status, 503);
  assert.deepEqual(JSON.parse(register.text), { error: "service_unavailable" });
  assertNoPublicDiagnosticLeaks(register, "empty /oauth/register");

  const mcp = await dumpResponse(
    await handleRequest(
      new Request("https://workbench-mcp.team.workers.dev/mcp/project-a", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      emptyEnv,
    ),
  );
  assert.equal(mcp.status, 503);
  assertNoPublicDiagnosticLeaks(mcp, "empty /mcp/project-a");
});

test("each missing or malformed core secret marks runtime not ready", async () => {
  for (const key of REQUIRED_CORE_SECRETS) {
    const missingEnv = { ...INSTABOX_ENV };
    delete missingEnv[key];
    const check = validateRuntimeConfig(missingEnv);
    assert.equal(check.ready, false, `missing ${key} must fail readiness`);

    const readyRes = await dumpResponse(
      await handleRequest(new Request("https://workbench-mcp.team.workers.dev/readyz"), missingEnv),
    );
    assert.equal(readyRes.status, 503, `missing ${key} -> 503`);
    assert.deepEqual(JSON.parse(readyRes.text), { ready: false });
    assertNoPublicDiagnosticLeaks(readyRes, `missing ${key} /readyz`);
  }

  const malformedCases = [
    ["relative WORKSPACE_DIR", { ...INSTABOX_ENV, WORKSPACE_DIR: "relative/path" }],
    ["root WORKSPACE_DIR", { ...INSTABOX_ENV, WORKSPACE_DIR: "/" }],
    ["traversal WORKSPACE_DIR", { ...INSTABOX_ENV, WORKSPACE_DIR: "/data/../etc" }],
    ["bad PEM", { ...INSTABOX_ENV, GITHUB_APP_PRIVATE_KEY: "not-a-pem" }],
    ["bad password hash format", { ...INSTABOX_ENV, MCP_OAUTH_PASSWORD_HASH: "sha256:bad" }],
    [
      "password hash iterations too high",
      {
        ...INSTABOX_ENV,
        MCP_OAUTH_PASSWORD_HASH:
          "pbkdf2_sha256:600000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
    ],
    ["malformed WORKSPACES_JSON", { ...INSTABOX_ENV, WORKSPACES_JSON: "{broken" }],
    ["malformed MAIN_HOST", { ...INSTABOX_ENV, MAIN_HOST: "https://bad.example.com/path" }],
  ];
  for (const [label, env] of malformedCases) {
    assert.equal(isRuntimeReady(env), false, `${label} must not be ready`);
    const readyRes = await dumpResponse(
      await handleRequest(new Request("https://workbench-mcp.team.workers.dev/readyz"), env),
    );
    assert.equal(readyRes.status, 503, `${label} -> 503`);
    assert.deepEqual(JSON.parse(readyRes.text), { ready: false });
    assertNoPublicDiagnosticLeaks(readyRes, `${label} /readyz`);
  }
});

test("each backend can be selected independently without unused backend credentials", async () => {
  // 1. InstaBox only (no RUNNER_* or CF_*)
  const ibCheck = validateRuntimeConfig(INSTABOX_ENV);
  assert.equal(ibCheck.ready, true);
  assert.equal(ibCheck.backend, "instabox");
  const ibReady = await handleRequest(
    new Request("https://workbench-mcp.team.workers.dev/readyz"),
    INSTABOX_ENV,
  );
  assert.equal(ibReady.status, 200);
  assert.deepEqual(await ibReady.json(), { ready: true });

  // 2. Local runner only (explicit EXECUTION_BACKEND=local, no INSTABOX_* or CF_*)
  const localCheck = validateRuntimeConfig(LOCAL_ENV);
  assert.equal(localCheck.ready, true);
  assert.equal(localCheck.backend, "local");
  const localReady = await handleRequest(
    new Request("https://workbench-mcp.team.workers.dev/readyz"),
    LOCAL_ENV,
  );
  assert.equal(localReady.status, 200);
  assert.deepEqual(await localReady.json(), { ready: true });

  // 3. Local runner auto-detected without EXECUTION_BACKEND (only RUNNER_URL + RUNNER_TOKEN)
  const autoLocalEnv = { ...LOCAL_ENV };
  delete autoLocalEnv.EXECUTION_BACKEND;
  const autoLocalCheck = validateRuntimeConfig(autoLocalEnv);
  assert.equal(autoLocalCheck.ready, true);
  assert.equal(autoLocalCheck.backend, "local");

  // 4. Partial backend configurations fail closed
  const partialBackends = [
    ["no backend credentials at all", { ...CORE_ENV }],
    ["instabox missing machine ID", { ...CORE_ENV, INSTABOX_API_KEY: "ibk" }],
    ["instabox missing API key", { ...CORE_ENV, INSTABOX_MACHINE_ID: "m1" }],
    ["instabox invalid API base", { ...INSTABOX_ENV, INSTABOX_API_BASE: "ftp://bad.example" }],
    ["local missing RUNNER_TOKEN", { ...CORE_ENV, EXECUTION_BACKEND: "local", RUNNER_URL: "https://runner.example.com" }],
    ["local missing RUNNER_URL", { ...CORE_ENV, EXECUTION_BACKEND: "local", RUNNER_TOKEN: "tok" }],
    ["local invalid RUNNER_URL", { ...LOCAL_ENV, RUNNER_URL: "not-a-url" }],
    ["invalid EXECUTION_BACKEND", { ...INSTABOX_ENV, EXECUTION_BACKEND: "docker" }],
  ];
  for (const [label, env] of partialBackends) {
    assert.equal(isRuntimeReady(env), false, `${label} must fail readiness`);
  }
});

test("incomplete configuration rejects OAuth flows and MCP calls even with an existing valid token and causes zero side effects", async () => {
  // Mint valid signed blobs using OAUTH_SIGNING_KEY, then simulate a partial env
  // (only OAUTH_SIGNING_KEY set, missing other core/backend settings).
  const partialEnv = { OAUTH_SIGNING_KEY: INSTABOX_ENV.OAUTH_SIGNING_KEY };
  const existingAccessToken = await signBlob(INSTABOX_ENV, {
    typ: "access",
    scope: "mcp",
    workspace: "project-a",
    resource: "https://workbench-mcp.team.workers.dev/mcp/project-a",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const existingRefreshToken = await signBlob(INSTABOX_ENV, {
    typ: "refresh",
    scope: "mcp",
    workspace: "project-a",
    resource: "https://workbench-mcp.team.workers.dev/mcp/project-a",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const existingClientId = await signBlob(INSTABOX_ENV, {
    typ: "client",
    redirect_uris: ["https://client.example.test/cb"],
    client_name: "Test Client",
    iat: Math.floor(Date.now() / 1000),
  });
  const existingTxn = await signBlob(INSTABOX_ENV, {
    typ: "txn",
    client_name: "Test Client",
    redirect_uri: "https://client.example.test/cb",
    code_challenge: "abc",
    exp: Math.floor(Date.now() / 1000) + 600,
  });

  let sideEffects = 0;
  const sideEffectDeps = {
    fetchImpl: async () => {
      sideEffects++;
      throw new Error("must not call network");
    },
    client: {
      withLease: async () => {
        sideEffects++;
        throw new Error("must not wake backend");
      },
      exec: async () => {
        sideEffects++;
        throw new Error("must not execute commands");
      },
    },
  };

  const origin = "https://workbench-mcp.team.workers.dev";
  const checks = [
    [
      "POST /oauth/register",
      new Request(`${origin}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://client.example.test/cb"] }),
      }),
    ],
    [
      "GET /oauth/authorize",
      new Request(
        `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(existingClientId)}&redirect_uri=${encodeURIComponent("https://client.example.test/cb")}&code_challenge=abc&code_challenge_method=S256`,
      ),
    ],
    ["GET /oauth/approve", new Request(`${origin}/oauth/approve?txn=${encodeURIComponent(existingTxn)}`)],
    [
      "POST /oauth/approve",
      new Request(`${origin}/oauth/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ txn: existingTxn, password: "any" }).toString(),
      }),
    ],
    [
      "POST /oauth/token (refresh_token)",
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: existingRefreshToken,
        }).toString(),
      }),
    ],
    [
      "POST /mcp/project-a tools/list with valid existing Bearer token",
      new Request(`${origin}/mcp/project-a`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${existingAccessToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    ],
    [
      "POST /mcp/project-a tools/call health_check with valid existing Bearer token",
      new Request(`${origin}/mcp/project-a`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${existingAccessToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "health_check", arguments: {} },
        }),
      }),
    ],
  ];

  for (const [label, req] of checks) {
    const res = await dumpResponse(await handleRequest(req, partialEnv, sideEffectDeps));
    assert.equal(res.status, 503, `${label} must return 503`);
    assertNoPublicDiagnosticLeaks(res, label);
  }
  assert.equal(sideEffects, 0, "rejected requests must have zero backend or network side effects");

  // Once configuration is complete, the existing token works on /mcp/project-a.
  const okRes = await handleRequest(
    new Request(`${origin}/mcp/project-a`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${existingAccessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    }),
    INSTABOX_ENV,
    sideEffectDeps,
  );
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.ok(okJson.result.tools.some((t) => t.name === "health_check"));
});
