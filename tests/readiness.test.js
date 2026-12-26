import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { handleRequest } from "../src/index.js";
import { signBlob } from "../src/oauth.js";
import { signAppJwt } from "../src/github.js";
import { InstaBoxClient } from "../src/instabox.js";
import { LocalRunnerClient } from "../src/local-runner.js";
import {
  REQUIRED_CORE_SECRETS,
  validateRuntimeConfig,
  isRuntimeReady,
} from "../src/config.js";

const { privateKey: TEST_RSA_PRIVATE, publicKey: TEST_RSA_PUBLIC } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const { privateKey: TEST_EC_PRIVATE } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

const TEST_PEM_PKCS1 = TEST_RSA_PRIVATE.export({ type: "pkcs1", format: "pem" });
const TEST_PEM_PKCS8 = TEST_RSA_PRIVATE.export({ type: "pkcs8", format: "pem" });
const TEST_RSA_PUBLIC_SPKI = TEST_RSA_PUBLIC.export({ type: "spki", format: "pem" });
const TEST_RSA_PUBLIC_PKCS1 = TEST_RSA_PUBLIC.export({ type: "pkcs1", format: "pem" });
const TEST_EC_PKCS8 = TEST_EC_PRIVATE.export({ type: "pkcs8", format: "pem" });
const TEST_EC_SEC1 = TEST_EC_PRIVATE.export({ type: "sec1", format: "pem" });

// Truncated but valid Base64-decodable PKCS#8 PEM.
const pkcs8Body = TEST_PEM_PKCS8.replace(/-----BEGIN PRIVATE KEY-----/, "")
  .replace(/-----END PRIVATE KEY-----/, "")
  .replace(/\s+/g, "");
const truncatedB64 = pkcs8Body.slice(0, Math.floor(pkcs8Body.length / 8) * 4);
const TEST_TRUNCATED_PKCS8 = `-----BEGIN PRIVATE KEY-----\n${truncatedB64}\n-----END PRIVATE KEY-----\n`;

// RSA public key DER spoofed inside PRIVATE KEY boundaries.
const spkiBody = TEST_RSA_PUBLIC_SPKI.replace(/-----BEGIN PUBLIC KEY-----/, "")
  .replace(/-----END PUBLIC KEY-----/, "")
  .replace(/\s+/g, "");
const TEST_SPOOFED_PUBLIC_AS_PRIVATE = `-----BEGIN PRIVATE KEY-----\n${spkiBody}\n-----END PRIVATE KEY-----\n`;

// Mismatched BEGIN/END labels on an otherwise valid RSA key body.
const TEST_MISMATCHED_PEM_LABELS = TEST_PEM_PKCS1.replace(
  "-----END RSA PRIVATE KEY-----",
  "-----END PRIVATE KEY-----",
);

const TEST_PASSWORD_HASH =
  "pbkdf2_sha256:10000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const CORE_ENV = {
  WORKSPACE_DIR: "/data/home/workspaces/project-a",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY: TEST_PEM_PKCS1,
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
    "BEGIN PRIVATE KEY",
    "BEGIN PUBLIC KEY",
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

async function makeProtectedRequests(origin, signingEnv) {
  const existingAccessToken = await signBlob(signingEnv, {
    typ: "access",
    scope: "mcp",
    workspace: "project-a",
    resource: `${origin}/mcp/project-a`,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const existingRefreshToken = await signBlob(signingEnv, {
    typ: "refresh",
    scope: "mcp",
    workspace: "project-a",
    resource: `${origin}/mcp/project-a`,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const existingAuthCode = await signBlob(signingEnv, {
    typ: "code",
    client_id: "client-1",
    redirect_uri: "https://client.example.test/cb",
    code_challenge: "abc",
    workspace: "project-a",
    resource: `${origin}/mcp/project-a`,
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  const existingClientId = await signBlob(signingEnv, {
    typ: "client",
    redirect_uris: ["https://client.example.test/cb"],
    client_name: "Test Client",
    iat: Math.floor(Date.now() / 1000),
  });
  const existingTxn = await signBlob(signingEnv, {
    typ: "txn",
    client_name: "Test Client",
    redirect_uri: "https://client.example.test/cb",
    code_challenge: "abc",
    exp: Math.floor(Date.now() / 1000) + 600,
  });

  return {
    existingAccessToken,
    requests: [
      [
        "POST /oauth/register",
        () =>
          new Request(`${origin}/oauth/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ redirect_uris: ["https://client.example.test/cb"] }),
          }),
      ],
      [
        "GET /oauth/authorize",
        () =>
          new Request(
            `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(existingClientId)}&redirect_uri=${encodeURIComponent("https://client.example.test/cb")}&code_challenge=abc&code_challenge_method=S256`,
          ),
      ],
      [
        "GET /oauth/approve",
        () => new Request(`${origin}/oauth/approve?txn=${encodeURIComponent(existingTxn)}`),
      ],
      [
        "POST /oauth/approve",
        () =>
          new Request(`${origin}/oauth/approve`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ txn: existingTxn, password: "any" }).toString(),
          }),
      ],
      [
        "POST /oauth/token (authorization_code)",
        () =>
          new Request(`${origin}/oauth/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code: existingAuthCode,
              code_verifier: "verifier",
              redirect_uri: "https://client.example.test/cb",
            }).toString(),
          }),
      ],
      [
        "POST /oauth/token (refresh_token)",
        () =>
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
        () =>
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
        "POST /mcp/project-a tools/call workspace_status with valid existing Bearer token",
        () =>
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
              params: { name: "workspace_status", arguments: {} },
            }),
          }),
      ],
    ],
  };
}

test("empty environment keeps /healthz live while /readyz, OAuth, and MCP fail closed", async () => {
  const emptyEnv = {};
  const status = await validateRuntimeConfig(emptyEnv);
  assert.equal(status.ready, false);
  assert.equal(await isRuntimeReady(emptyEnv), false);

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

test("documented GITHUB_APP_PRIVATE_KEY encodings pass readiness and sign a GitHub App JWT", async () => {
  const validEncodings = [
    ["PKCS#1 PEM", TEST_PEM_PKCS1],
    ["PKCS#8 PEM", TEST_PEM_PKCS8],
    ["literal \\n-escaped PKCS#1 PEM", TEST_PEM_PKCS1.replace(/\n/g, "\\n")],
    ["literal \\n-escaped PKCS#8 PEM", TEST_PEM_PKCS8.replace(/\n/g, "\\n")],
    ["base64-encoded PKCS#1 PEM", btoa(TEST_PEM_PKCS1)],
    ["base64-encoded PKCS#8 PEM", btoa(TEST_PEM_PKCS8)],
  ];

  for (const [label, keyPem] of validEncodings) {
    const env = { ...INSTABOX_ENV, GITHUB_APP_PRIVATE_KEY: keyPem };
    const status = await validateRuntimeConfig(env);
    assert.equal(status.ready, true, `${label} must pass readiness: ${status.reasons.join("; ")}`);

    const readyRes = await handleRequest(
      new Request("https://workbench-mcp.team.workers.dev/readyz"),
      env,
    );
    assert.equal(readyRes.status, 200, `${label} -> /readyz 200`);
    assert.deepEqual(await readyRes.json(), { ready: true });

    const jwt = await signAppJwt(env, 1700000000);
    assert.equal(jwt.split(".").length, 3, `${label} must sign a 3-part JWT`);
  }
});

test("unimportable or mismatched GITHUB_APP_PRIVATE_KEY fixtures return 503 with zero backend calls even with existing tokens", async () => {
  const origin = "https://workbench-mcp.team.workers.dev";
  const { requests } = await makeProtectedRequests(origin, LOCAL_ENV);

  const invalidKeys = [
    ["RSA public key (SPKI)", TEST_RSA_PUBLIC_SPKI],
    ["RSA public key (PKCS#1)", TEST_RSA_PUBLIC_PKCS1],
    ["RSA public key spoofed as PRIVATE KEY", TEST_SPOOFED_PUBLIC_AS_PRIVATE],
    ["truncated Base64-decodable PKCS#8 key", TEST_TRUNCATED_PKCS8],
    ["EC private key (PKCS#8)", TEST_EC_PKCS8],
    ["EC private key (SEC1)", TEST_EC_SEC1],
    ["mismatched PEM labels", TEST_MISMATCHED_PEM_LABELS],
    ["base64-encoded EC private key", btoa(TEST_EC_PKCS8)],
  ];

  for (const [label, badKey] of invalidKeys) {
    const badEnv = { ...LOCAL_ENV, GITHUB_APP_PRIVATE_KEY: badKey };
    await assert.rejects(() => signAppJwt(badEnv, 1700000000), `${label}: signAppJwt must reject`);

    const status = await validateRuntimeConfig(badEnv);
    assert.equal(status.ready, false, `${label}: validateRuntimeConfig must report not ready`);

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

    const readyRes = await dumpResponse(
      await handleRequest(new Request(`${origin}/readyz`), badEnv, sideEffectDeps),
    );
    assert.equal(readyRes.status, 503, `${label}: /readyz must return 503`);
    assert.deepEqual(JSON.parse(readyRes.text), { ready: false });
    assertNoPublicDiagnosticLeaks(readyRes, `${label} /readyz`);

    for (const [reqLabel, makeReq] of requests) {
      const res = await dumpResponse(await handleRequest(makeReq(), badEnv, sideEffectDeps));
      assert.equal(res.status, 503, `${label} -> ${reqLabel} must return 503`);
      assertNoPublicDiagnosticLeaks(res, `${label} -> ${reqLabel}`);
    }
    assert.equal(sideEffects, 0, `${label}: rejected requests must cause zero backend or network calls`);
  }
});

test("each missing or malformed core secret marks runtime not ready", async () => {
  for (const key of REQUIRED_CORE_SECRETS) {
    const missingEnv = { ...INSTABOX_ENV };
    delete missingEnv[key];
    const check = await validateRuntimeConfig(missingEnv);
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
    assert.equal(await isRuntimeReady(env), false, `${label} must not be ready`);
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
  const ibCheck = await validateRuntimeConfig(INSTABOX_ENV);
  assert.equal(ibCheck.ready, true);
  assert.equal(ibCheck.backend, "instabox");
  const ibReady = await handleRequest(
    new Request("https://workbench-mcp.team.workers.dev/readyz"),
    INSTABOX_ENV,
  );
  assert.equal(ibReady.status, 200);
  assert.deepEqual(await ibReady.json(), { ready: true });

  // 2. Local runner only (explicit EXECUTION_BACKEND=local, no INSTABOX_* or CF_*)
  const localCheck = await validateRuntimeConfig(LOCAL_ENV);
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
  const autoLocalCheck = await validateRuntimeConfig(autoLocalEnv);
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
    assert.equal(await isRuntimeReady(env), false, `${label} must fail readiness`);
  }
});

test("backend URL validation rejects queries and fragments and normalizes blank overrides consistently", async () => {
  const origin = "https://workbench-mcp.team.workers.dev";
  const { existingAccessToken } = await makeProtectedRequests(origin, LOCAL_ENV);

  const badUrls = [
    ["query string", "https://runner.example.com?foo=1"],
    ["bare query delimiter", "https://runner.example.com?"],
    ["fragment", "https://runner.example.com#section"],
    ["bare fragment delimiter", "https://runner.example.com#"],
    ["query on path", "https://runner.example.com/prefix?x=1"],
  ];

  for (const [label, badUrl] of badUrls) {
    // Local runner URL rejected in readiness, MCP, and LocalRunnerClient.
    const badLocalEnv = { ...LOCAL_ENV, RUNNER_URL: badUrl };
    assert.equal(await isRuntimeReady(badLocalEnv), false, `RUNNER_URL ${label} must fail readiness`);

    let called = 0;
    const mcpRes = await handleRequest(
      new Request(`${origin}/mcp/project-a`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${existingAccessToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "workspace_status", arguments: {} },
        }),
      }),
      badLocalEnv,
      {
        fetchImpl: async () => {
          called++;
          throw new Error("must not fetch");
        },
      },
    );
    assert.equal(mcpRes.status, 503, `RUNNER_URL ${label} must return 503`);
    assert.equal(called, 0, `RUNNER_URL ${label} must not call fetch`);

    const localClient = new LocalRunnerClient(badLocalEnv, {
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(
      () => localClient.exec({ cmd: "echo ok", cwd: "/tmp" }),
      /query string or fragment/,
      `LocalRunnerClient must reject ${label}`,
    );

    // InstaBox API base URL rejected in readiness and InstaBoxClient.
    const badIbEnv = { ...INSTABOX_ENV, INSTABOX_API_BASE: badUrl };
    assert.equal(await isRuntimeReady(badIbEnv), false, `INSTABOX_API_BASE ${label} must fail readiness`);

    const ibClient = new InstaBoxClient(badIbEnv, {
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(
      () => ibClient.exec({ cmd: "echo ok", cwd: "/tmp" }),
      /query string or fragment/,
      `InstaBoxClient must reject ${label}`,
    );
  }

  // Whitespace-only INSTABOX_API_BASE falls back cleanly to https://api.instabox.sh
  // in both readiness validation and InstaBoxClient requests.
  const blankApiBaseEnv = { ...INSTABOX_ENV, INSTABOX_API_BASE: "   " };
  assert.equal(await isRuntimeReady(blankApiBaseEnv), true, "blank INSTABOX_API_BASE should fall back to default");
  const ibUrls = [];
  const ibClient = new InstaBoxClient(blankApiBaseEnv, {
    fetchImpl: async (url) => {
      ibUrls.push(String(url));
      return new Response(JSON.stringify({ exitCode: 0, stdout: "ok", stderr: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  await ibClient.exec({ cmd: "echo ok", cwd: "/data/home/workspaces/project-a" });
  assert.equal(ibUrls[0], "https://api.instabox.sh/v1/machines/machine-test-01/exec");

  // Valid trailing slash and subpath prefix normalize identically in LocalRunnerClient.
  const runnerUrls = [];
  for (const [rawUrl, expectedExecUrl] of [
    ["  https://runner.example.com/  ", "https://runner.example.com/v1/exec"],
    ["https://runner.example.com/proxy///", "https://runner.example.com/proxy/v1/exec"],
  ]) {
    const env = { ...LOCAL_ENV, RUNNER_URL: rawUrl };
    assert.equal(await isRuntimeReady(env), true, `${rawUrl} must pass readiness`);
    const client = new LocalRunnerClient(env, {
      fetchImpl: async (url) => {
        runnerUrls.push(String(url));
        return new Response(JSON.stringify({ exitCode: 0, stdout: "ok", stderr: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    await client.exec({ cmd: "echo ok", cwd: "/home/runner/workbench/workspaces/project-a" });
    assert.equal(runnerUrls.at(-1), expectedExecUrl);
  }
});

test("incomplete configuration rejects OAuth flows and MCP calls even with an existing valid token and causes zero side effects", async () => {
  // Mint valid signed blobs using OAUTH_SIGNING_KEY, then simulate a partial env
  // (only OAUTH_SIGNING_KEY set, missing other core/backend settings).
  const origin = "https://workbench-mcp.team.workers.dev";
  const partialEnv = { OAUTH_SIGNING_KEY: INSTABOX_ENV.OAUTH_SIGNING_KEY };
  const { existingAccessToken, requests } = await makeProtectedRequests(origin, INSTABOX_ENV);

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

  for (const [label, makeReq] of requests) {
    const res = await dumpResponse(await handleRequest(makeReq(), partialEnv, sideEffectDeps));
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
