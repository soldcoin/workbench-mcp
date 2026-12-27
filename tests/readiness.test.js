import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHmac, generateKeyPairSync, pbkdf2Sync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { handleRequest } from "../src/index.js";
import {
  PASSWORD_HASH_BYTES,
  PASSWORD_HASH_MAX_ITERATIONS,
  PASSWORD_HASH_MIN_ITERATIONS,
  PASSWORD_HASH_MIN_SALT_BYTES,
  parsePasswordHash,
  signBlob,
  validatePasswordHash,
  verifyBlob,
  verifyPassword,
} from "../src/oauth.js";
import {
  _resetTokenCacheForTests,
  getInstallationToken,
  signAppJwt,
} from "../src/github.js";
import { InstaBoxClient } from "../src/instabox.js";
import { LocalRunnerClient } from "../src/local-runner.js";
import {
  REQUIRED_CORE_SECRETS,
  isRuntimeReady,
  validateRuntimeConfig,
} from "../src/config.js";
import { normalizeHttpBaseUrl } from "../src/util.js";
import { createRunnerServer } from "../runner/server.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const HTTPS_SCHEME = "https";
const HTTP_SCHEME = "http";
const buildUrl = (scheme, authority, suffix = "") => `${scheme}://${authority}${suffix}`;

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

// PKCS#8 DER spoofed inside RSA PRIVATE KEY (PKCS#1) boundaries.
const TEST_PKCS8_IN_PKCS1_LABEL = `-----BEGIN RSA PRIVATE KEY-----\n${pkcs8Body}\n-----END RSA PRIVATE KEY-----\n`;

// Mismatched BEGIN/END labels on an otherwise valid RSA key body.
const TEST_MISMATCHED_PEM_LABELS = TEST_PEM_PKCS1.replace(
  "-----END RSA PRIVATE KEY-----",
  "-----END PRIVATE KEY-----",
);

const TEST_ADMIN_PASSWORD = "test-admin-password-01";

function makePasswordHash(password, { iterations = 10000, saltBytes = 16, hashBytes = 32 } = {}) {
  const salt = Buffer.alloc(saltBytes, 0x42);
  const hash = pbkdf2Sync(password, salt, iterations, hashBytes, "sha256");
  return `pbkdf2_sha256:${iterations}:${salt.toString("base64")}:${hash.toString("base64")}`;
}

const TEST_PASSWORD_HASH = makePasswordHash(TEST_ADMIN_PASSWORD, { iterations: 10000 });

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
  RUNNER_URL: buildUrl(HTTPS_SCHEME, "runner.example.com"),
  RUNNER_TOKEN: "runner-token-placeholder",
  WORKBENCH_HOME: "/home/runner/workbench",
  WORKSPACE_DIR: "/home/runner/workbench/workspaces/project-a",
};

const WORKERS_DEV_ORIGIN = buildUrl(HTTPS_SCHEME, "workbench-mcp.team.workers.dev");
const CUSTOM_MAIN_ORIGIN = buildUrl(HTTPS_SCHEME, "workbench.example.com");
const CUSTOM_HOST_ORIGIN = buildUrl(HTTPS_SCHEME, "project-a.example.com");
const CLIENT_CB_URI = buildUrl(HTTPS_SCHEME, "client.example.test", "/cb");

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

async function dumpResponse(res) {
  const text = await res.text();
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    text,
    combined: `${headers}\n${text}`,
  };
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
    "GITHUB_INSTALLATION_ID",
    "project-a",
    "project-b",
    "BEGIN RSA PRIVATE KEY",
    "BEGIN PRIVATE KEY",
    "BEGIN PUBLIC KEY",
    "ibk_test_placeholder",
    "runner-token-placeholder",
    "test-signing-key-placeholder",
  ];
  for (const needle of forbidden) {
    assert.ok(
      !dump.combined.includes(needle),
      `${label}: response leaked ${JSON.stringify(needle)} in:\n${dump.combined}`,
    );
  }
}

async function makeProtectedRequests(origin, signingEnv, mcpUrl = `${origin}/mcp/project-a`) {
  const existingAccessToken = await signBlob(signingEnv, {
    typ: "access",
    scope: "mcp",
    workspace: "project-a",
    resource: mcpUrl,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const existingRefreshToken = await signBlob(signingEnv, {
    typ: "refresh",
    scope: "mcp",
    workspace: "project-a",
    resource: mcpUrl,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const existingAuthCode = await signBlob(signingEnv, {
    typ: "code",
    client_id: "client-1",
    redirect_uri: CLIENT_CB_URI,
    code_challenge: "abc",
    workspace: "project-a",
    resource: mcpUrl,
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  const existingClientId = await signBlob(signingEnv, {
    typ: "client",
    redirect_uris: [CLIENT_CB_URI],
    client_name: "Test Client",
    iat: Math.floor(Date.now() / 1000),
  });
  const existingTxn = await signBlob(signingEnv, {
    typ: "txn",
    client_name: "Test Client",
    redirect_uri: CLIENT_CB_URI,
    code_challenge: "abc",
    exp: Math.floor(Date.now() / 1000) + 600,
  });

  return {
    existingAccessToken,
    existingRefreshToken,
    requests: [
      [
        "POST /oauth/register",
        () =>
          new Request(`${origin}/oauth/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ redirect_uris: [CLIENT_CB_URI] }),
          }),
      ],
      [
        "GET /oauth/authorize",
        () =>
          new Request(
            `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(existingClientId)}&redirect_uri=${encodeURIComponent(CLIENT_CB_URI)}&code_challenge=abc&code_challenge_method=S256`,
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
            body: new URLSearchParams({ txn: existingTxn, password: TEST_ADMIN_PASSWORD }).toString(),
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
              redirect_uri: CLIENT_CB_URI,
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
        `POST ${new URL(mcpUrl).pathname} tools/list with valid existing Bearer token`,
        () =>
          new Request(mcpUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${existingAccessToken}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }),
      ],
      [
        `POST ${new URL(mcpUrl).pathname} tools/call workspace_status with valid existing Bearer token`,
        () =>
          new Request(mcpUrl, {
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

async function assertProtectedMatrixRejected(origin, badEnv, requests, label) {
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
  assert.equal(readyRes.cacheControl, "no-store", `${label}: /readyz must set Cache-Control: no-store`);
  assert.deepEqual(JSON.parse(readyRes.text), { ready: false });
  assertNoPublicDiagnosticLeaks(readyRes, `${label} /readyz`);

  for (const [reqLabel, makeReq] of requests) {
    const res = await dumpResponse(await handleRequest(makeReq(), badEnv, sideEffectDeps));
    assert.equal(res.status, 503, `${label} -> ${reqLabel} must return 503`);
    assert.equal(res.cacheControl, "no-store", `${label} -> ${reqLabel} must set Cache-Control: no-store`);
    assertNoPublicDiagnosticLeaks(res, `${label} -> ${reqLabel}`);
  }
  assert.equal(sideEffects, 0, `${label}: rejected requests must cause zero backend or network calls`);
}

test("empty environment keeps /healthz live while /readyz, OAuth, and MCP fail closed", async () => {
  const emptyEnv = {};
  const status = await validateRuntimeConfig(emptyEnv);
  assert.equal(status.ready, false);
  assert.equal(await isRuntimeReady(emptyEnv), false);
  assert.equal(await isRuntimeReady(undefined), false);
  assert.equal(await isRuntimeReady(null), false);

  const health = await dumpResponse(
    await handleRequest(new Request(`${WORKERS_DEV_ORIGIN}/healthz`), emptyEnv),
  );
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.text), { ok: true });
  assertNoPublicDiagnosticLeaks(health, "empty /healthz");

  const ready = await dumpResponse(
    await handleRequest(new Request(`${WORKERS_DEV_ORIGIN}/readyz`), emptyEnv),
  );
  assert.equal(ready.status, 503);
  assert.equal(ready.cacheControl, "no-store");
  assert.deepEqual(JSON.parse(ready.text), { ready: false });
  assertNoPublicDiagnosticLeaks(ready, "empty /readyz");

  const register = await dumpResponse(
    await handleRequest(
      new Request(`${WORKERS_DEV_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [CLIENT_CB_URI] }),
      }),
      emptyEnv,
    ),
  );
  assert.equal(register.status, 503);
  assert.deepEqual(JSON.parse(register.text), { error: "service_unavailable" });
  assertNoPublicDiagnosticLeaks(register, "empty /oauth/register");

  const mcp = await dumpResponse(
    await handleRequest(
      new Request(`${WORKERS_DEV_ORIGIN}/mcp/project-a`, {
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

test("MCP_OAUTH_PASSWORD_HASH enforces 32-byte verifier, salt >= 16 bytes, 1000..50000 iterations, and strict canonical Base64", async () => {
  assert.equal(PASSWORD_HASH_MIN_ITERATIONS, 1000);
  assert.equal(PASSWORD_HASH_MAX_ITERATIONS, 50000);
  assert.equal(PASSWORD_HASH_MIN_SALT_BYTES, 16);
  assert.equal(PASSWORD_HASH_BYTES, 32);

  // Valid and boundary password hashes: min iterations (1000), default (10000),
  // max iterations (50000), min salt (16B), and larger salt (24B / 32B).
  const validHashes = [
    ["min boundary (1000 iters, 16B salt, 32B hash)", makePasswordHash(TEST_ADMIN_PASSWORD, { iterations: 1000, saltBytes: 16, hashBytes: 32 })],
    ["recommended default (10000 iters, 16B salt, 32B hash)", makePasswordHash(TEST_ADMIN_PASSWORD, { iterations: 10000, saltBytes: 16, hashBytes: 32 })],
    ["max boundary (50000 iters, 16B salt, 32B hash)", makePasswordHash(TEST_ADMIN_PASSWORD, { iterations: 50000, saltBytes: 16, hashBytes: 32 })],
    ["longer 24B salt (1000 iters, 32B hash)", makePasswordHash(TEST_ADMIN_PASSWORD, { iterations: 1000, saltBytes: 24, hashBytes: 32 })],
    ["longer 32B salt (1000 iters, 32B hash)", makePasswordHash(TEST_ADMIN_PASSWORD, { iterations: 1000, saltBytes: 32, hashBytes: 32 })],
  ];

  for (const [label, hash] of validHashes) {
    const parsed = validatePasswordHash(hash);
    assert.equal(parsed.expected.length, 32, `${label}: expected 32-byte verifier`);
    assert.ok(parsed.salt.length >= 16, `${label}: expected >=16-byte salt`);
    assert.ok(parsePasswordHash(hash) !== null, `${label}: parsePasswordHash must accept`);

    const env = { ...INSTABOX_ENV, MCP_OAUTH_PASSWORD_HASH: hash };
    const status = await validateRuntimeConfig(env);
    assert.equal(status.ready, true, `${label}: must be ready (${status.reasons.join("; ")})`);
    assert.equal(await verifyPassword(env, TEST_ADMIN_PASSWORD), true, `${label}: valid password must verify`);
    assert.equal(await verifyPassword(env, "wrong-password"), false, `${label}: wrong password must fail`);
  }

  // Construct strict invalid & boundary fixtures, including a real 1-byte
  // truncated PBKDF2 prefix that would previously verify as true.
  const validSaltB64 = Buffer.alloc(16, 0x42).toString("base64"); // 24 chars, ends with ==
  const validHashB64 = pbkdf2Sync(TEST_ADMIN_PASSWORD, Buffer.alloc(16, 0x42), 10000, 32, "sha256").toString("base64");
  const oneByteMatchingHashB64 = pbkdf2Sync(TEST_ADMIN_PASSWORD, Buffer.alloc(16, 0x42), 10000, 1, "sha256").toString("base64");
  const hash31B64 = pbkdf2Sync(TEST_ADMIN_PASSWORD, Buffer.alloc(16, 0x42), 10000, 31, "sha256").toString("base64");
  const hash33B64 = pbkdf2Sync(TEST_ADMIN_PASSWORD, Buffer.alloc(16, 0x42), 10000, 33, "sha256").toString("base64");
  const salt15B64 = Buffer.alloc(15, 0x42).toString("base64");
  const salt1B64 = Buffer.alloc(1, 0x42).toString("base64");
  const nonCanonicalSaltB64 = "AAAAAAAAAAAAAAAAAAAAAB==";
  const nonCanonicalHashB64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB=";
  const base64UrlHash = Buffer.alloc(32, 0xfb).toString("base64url") + "=";

  const invalidHashes = [
    ["1-byte truncated matching verifier", `pbkdf2_sha256:10000:${validSaltB64}:${oneByteMatchingHashB64}`],
    ["31-byte verifier (below 32B boundary)", `pbkdf2_sha256:10000:${validSaltB64}:${hash31B64}`],
    ["33-byte verifier (above 32B boundary)", `pbkdf2_sha256:10000:${validSaltB64}:${hash33B64}`],
    ["15-byte salt (below 16B boundary)", `pbkdf2_sha256:10000:${salt15B64}:${validHashB64}`],
    ["1-byte salt", `pbkdf2_sha256:10000:${salt1B64}:${validHashB64}`],
    ["999 iterations (below 1000 boundary)", `pbkdf2_sha256:999:${validSaltB64}:${validHashB64}`],
    ["50001 iterations (above 50000 boundary)", `pbkdf2_sha256:50001:${validSaltB64}:${validHashB64}`],
    ["600000 iterations", `pbkdf2_sha256:600000:${validSaltB64}:${validHashB64}`],
    ["zero iterations", `pbkdf2_sha256:0:${validSaltB64}:${validHashB64}`],
    ["negative iterations", `pbkdf2_sha256:-10000:${validSaltB64}:${validHashB64}`],
    ["scientific notation iterations (1e4)", `pbkdf2_sha256:1e4:${validSaltB64}:${validHashB64}`],
    ["hex iterations (0x2710)", `pbkdf2_sha256:0x2710:${validSaltB64}:${validHashB64}`],
    ["leading-plus iterations (+10000)", `pbkdf2_sha256:+10000:${validSaltB64}:${validHashB64}`],
    ["leading-zero iterations (010000)", `pbkdf2_sha256:010000:${validSaltB64}:${validHashB64}`],
    ["float iterations (10000.5)", `pbkdf2_sha256:10000.5:${validSaltB64}:${validHashB64}`],
    ["unpadded Base64 salt", `pbkdf2_sha256:10000:${validSaltB64.replace(/=+$/, "")}:${validHashB64}`],
    ["unpadded Base64 hash", `pbkdf2_sha256:10000:${validSaltB64}:${validHashB64.replace(/=+$/, "")}`],
    ["Base64url alphabet in hash", `pbkdf2_sha256:10000:${validSaltB64}:${base64UrlHash}`],
    ["embedded whitespace in Base64 hash", `pbkdf2_sha256:10000:${validSaltB64}:${validHashB64.slice(0, 10)} ${validHashB64.slice(10)}`],
    ["non-canonical trailing padding bits in salt", `pbkdf2_sha256:10000:${nonCanonicalSaltB64}:${validHashB64}`],
    ["non-canonical trailing padding bits in hash", `pbkdf2_sha256:10000:${validSaltB64}:${nonCanonicalHashB64}`],
    ["trailing newline control character", `${TEST_PASSWORD_HASH}\n`],
    ["embedded NUL control character", `${TEST_PASSWORD_HASH}\0`],
    ["wrong algorithm prefix", `pbkdf2_sha512:10000:${validSaltB64}:${validHashB64}`],
    ["extra colon field", `${TEST_PASSWORD_HASH}:extra`],
    ["missing hash field", `pbkdf2_sha256:10000:${validSaltB64}`],
  ];

  const { requests } = await makeProtectedRequests(WORKERS_DEV_ORIGIN, LOCAL_ENV);

  for (const [label, badHash] of invalidHashes) {
    assert.throws(() => validatePasswordHash(badHash), undefined, `${label}: validatePasswordHash must throw`);
    assert.equal(parsePasswordHash(badHash), null, `${label}: parsePasswordHash must return null`);

    const badEnv = { ...LOCAL_ENV, MCP_OAUTH_PASSWORD_HASH: badHash };
    assert.equal(
      await verifyPassword(badEnv, TEST_ADMIN_PASSWORD),
      false,
      `${label}: verifyPassword must fail closed`,
    );
    const status = await validateRuntimeConfig(badEnv);
    assert.equal(status.ready, false, `${label}: validateRuntimeConfig must report not ready`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badEnv, requests, `password hash (${label})`);
  }
});

test("documented GITHUB_APP_PRIVATE_KEY encodings, App ID formats, and optional installation ID pass readiness", async () => {
  const validCases = [
    ["PKCS#1 PEM + numeric App ID", { GITHUB_APP_PRIVATE_KEY: TEST_PEM_PKCS1, GITHUB_APP_ID: "123456" }],
    ["PKCS#8 PEM + Iv1 Client ID", { GITHUB_APP_PRIVATE_KEY: TEST_PEM_PKCS8, GITHUB_APP_ID: "Iv1.1234567890abcdef" }],
    ["PKCS#1 PEM + Iv23li Client ID", { GITHUB_APP_PRIVATE_KEY: TEST_PEM_PKCS1, GITHUB_APP_ID: "Iv23liAbCdEf012345" }],
    ["literal \\n-escaped PKCS#1 PEM", { GITHUB_APP_PRIVATE_KEY: TEST_PEM_PKCS1.replace(/\n/g, "\\n") }],
    ["literal \\n-escaped PKCS#8 PEM", { GITHUB_APP_PRIVATE_KEY: TEST_PEM_PKCS8.replace(/\n/g, "\\n") }],
    ["base64-encoded PKCS#1 PEM", { GITHUB_APP_PRIVATE_KEY: btoa(TEST_PEM_PKCS1) }],
    ["base64-encoded PKCS#8 PEM", { GITHUB_APP_PRIVATE_KEY: btoa(TEST_PEM_PKCS8) }],
    ["optional GITHUB_INSTALLATION_ID blank string", { GITHUB_INSTALLATION_ID: "" }],
    ["optional GITHUB_INSTALLATION_ID spaces-only", { GITHUB_INSTALLATION_ID: "   " }],
    ["optional GITHUB_INSTALLATION_ID positive integer", { GITHUB_INSTALLATION_ID: "987654321" }],
  ];

  for (const [label, overrides] of validCases) {
    const env = { ...INSTABOX_ENV, ...overrides };
    const status = await validateRuntimeConfig(env);
    assert.equal(status.ready, true, `${label} must pass readiness: ${status.reasons.join("; ")}`);

    const readyRes = await handleRequest(
      new Request(`${WORKERS_DEV_ORIGIN}/readyz`),
      env,
    );
    assert.equal(readyRes.status, 200, `${label} -> /readyz 200`);
    assert.deepEqual(await readyRes.json(), { ready: true });

    const jwt = await signAppJwt(env, 1700000000);
    assert.equal(jwt.split(".").length, 3, `${label} must sign a 3-part JWT`);
  }

  // Blank spaces-only GITHUB_INSTALLATION_ID triggers auto-discovery directly
  // instead of sending a bogus /installations/%20%20%20/access_tokens request.
  _resetTokenCacheForTests();
  const seenUrls = [];
  const token = await getInstallationToken(
    { ...INSTABOX_ENV, GITHUB_INSTALLATION_ID: "   " },
    {
      fetchImpl: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes("/app/installations?per_page=100")) {
          return new Response(JSON.stringify([{ id: 777, account: { login: "example-owner" } }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ token: "ghs_auto_ok", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      },
    },
    "example-owner",
  );
  assert.equal(token, "ghs_auto_ok");
  assert.equal(seenUrls[0], buildUrl(HTTPS_SCHEME, "api.github.com", "/app/installations?per_page=100"));
  assert.equal(seenUrls[1], buildUrl(HTTPS_SCHEME, "api.github.com", "/app/installations/777/access_tokens"));
  _resetTokenCacheForTests();
});

test("invalid GITHUB_APP_PRIVATE_KEY, GITHUB_APP_ID, and GITHUB_INSTALLATION_ID return 503 with zero backend calls even with existing tokens", async () => {
  const { requests } = await makeProtectedRequests(WORKERS_DEV_ORIGIN, LOCAL_ENV);

  const invalidKeys = [
    ["RSA public key (SPKI)", TEST_RSA_PUBLIC_SPKI],
    ["RSA public key (PKCS#1)", TEST_RSA_PUBLIC_PKCS1],
    ["RSA public key spoofed as PRIVATE KEY", TEST_SPOOFED_PUBLIC_AS_PRIVATE],
    ["PKCS#8 DER spoofed as RSA PRIVATE KEY", TEST_PKCS8_IN_PKCS1_LABEL],
    ["truncated Base64-decodable PKCS#8 key", TEST_TRUNCATED_PKCS8],
    ["EC private key (PKCS#8)", TEST_EC_PKCS8],
    ["EC private key (SEC1)", TEST_EC_SEC1],
    ["mismatched PEM labels", TEST_MISMATCHED_PEM_LABELS],
    ["base64-encoded EC private key", btoa(TEST_EC_PKCS8)],
    ["two concatenated PEM blocks", `${TEST_PEM_PKCS1}\n${TEST_PEM_PKCS1}`],
    ["trailing garbage after END marker", `${TEST_PEM_PKCS1}\nextra-garbage`],
  ];

  for (const [label, badKey] of invalidKeys) {
    const badEnv = { ...LOCAL_ENV, GITHUB_APP_PRIVATE_KEY: badKey };
    await assert.rejects(() => signAppJwt(badEnv, 1700000000), `${label}: signAppJwt must reject`);
    assert.equal(await isRuntimeReady(badEnv), false, `${label}: must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badEnv, requests, `private key (${label})`);
  }

  const invalidAppIds = [
    ["blank spaces", "   "],
    ["zero", "0"],
    ["placeholder zeros", "000000"],
    ["single dot", "."],
    ["dots only", "..."],
    ["dash only", "-"],
    ["arbitrary word", "not-an-app-id"],
    ["truncated Iv1 Client ID", "Iv1.1234"],
    ["leading/trailing whitespace", " 123456 "],
    ["internal space", "123 456"],
    ["trailing newline", "123456\n"],
    ["NUL control char", "123456\0"],
    ["slash character", "123/456"],
  ];
  for (const [label, badAppId] of invalidAppIds) {
    const badEnv = { ...LOCAL_ENV, GITHUB_APP_ID: badAppId };
    await assert.rejects(() => signAppJwt(badEnv, 1700000000), `${label}: signAppJwt must reject`);
    assert.equal(await isRuntimeReady(badEnv), false, `${label}: must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badEnv, requests, `GITHUB_APP_ID (${label})`);
  }

  const invalidInstallationIds = [
    ["zero", "0"],
    ["negative", "-1"],
    ["non-numeric", "not-a-number"],
    ["path traversal", "123/../456"],
    ["trailing newline", "999\n"],
    ["leading/trailing whitespace", " 999 "],
  ];
  for (const [label, badInstallId] of invalidInstallationIds) {
    _resetTokenCacheForTests();
    const badEnv = { ...LOCAL_ENV, GITHUB_INSTALLATION_ID: badInstallId };
    let fetched = 0;
    await assert.rejects(
      () =>
        getInstallationToken(badEnv, {
          fetchImpl: async () => {
            fetched++;
            throw new Error("must not fetch");
          },
        }),
      /GITHUB_INSTALLATION_ID/,
      `${label}: getInstallationToken must reject before fetch`,
    );
    assert.equal(fetched, 0);
    assert.equal(await isRuntimeReady(badEnv), false, `${label}: must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badEnv, requests, `GITHUB_INSTALLATION_ID (${label})`);
  }
});

test("each missing or malformed core secret, OAUTH_SIGNING_KEY, and WORKSPACE_DIR marks runtime not ready", async () => {
  const { requests } = await makeProtectedRequests(WORKERS_DEV_ORIGIN, INSTABOX_ENV);

  for (const key of REQUIRED_CORE_SECRETS) {
    const missingEnv = { ...INSTABOX_ENV };
    delete missingEnv[key];
    const check = await validateRuntimeConfig(missingEnv);
    assert.equal(check.ready, false, `missing ${key} must fail readiness`);

    const readyRes = await dumpResponse(
      await handleRequest(new Request(`${WORKERS_DEV_ORIGIN}/readyz`), missingEnv),
    );
    assert.equal(readyRes.status, 503, `missing ${key} -> 503`);
    assert.deepEqual(JSON.parse(readyRes.text), { ready: false });
    assertNoPublicDiagnosticLeaks(readyRes, `missing ${key} /readyz`);
  }

  // OAUTH_SIGNING_KEY preserves raw bytes (including spaces inside) while
  // rejecting whitespace-only / non-string consistently in readiness & OAuth.
  const spacedKeyEnv = { ...INSTABOX_ENV, OAUTH_SIGNING_KEY: "key with spaces preserved" };
  assert.equal(await isRuntimeReady(spacedKeyEnv), true);
  const blob = await signBlob(spacedKeyEnv, { typ: "access", scope: "mcp" });
  assert.equal((await verifyBlob(spacedKeyEnv, blob, "access"))?.scope, "mcp");

  for (const badSigningKey of ["", "   ", "\t\n", 123]) {
    const badEnv = { ...INSTABOX_ENV, OAUTH_SIGNING_KEY: badSigningKey };
    assert.equal(await isRuntimeReady(badEnv), false, `bad OAUTH_SIGNING_KEY ${JSON.stringify(badSigningKey)}`);
    await assert.rejects(() => signBlob(badEnv, { typ: "access" }), /OAUTH_SIGNING_KEY/);
  }

  // Valid WORKSPACE_DIR with trailing slash normalizes cleanly.
  assert.equal(
    await isRuntimeReady({ ...INSTABOX_ENV, WORKSPACE_DIR: "/data/home/workspaces/project-a/" }),
    true,
  );

  // Invalid WORKSPACE_DIR values fail identically in readiness, InstaBoxClient, and LocalRunnerClient.
  const badWorkspaceDirs = [
    ["relative path", "relative/path"],
    ["root /", "/"],
    ["parent traversal", "/data/../etc"],
    ["dot segment", "/data/./project-a"],
    ["empty double slash", "/data//project-a"],
    ["leading space", " /data/home/workspaces/project-a"],
    ["trailing space", "/data/home/workspaces/project-a "],
    ["trailing newline", "/data/home/workspaces/project-a\n"],
    ["embedded tab", "/data/home\t/project-a"],
    ["embedded NUL", "/data/home/project-a\0"],
  ];
  for (const [label, badDir] of badWorkspaceDirs) {
    const badIbEnv = { ...INSTABOX_ENV, WORKSPACE_DIR: badDir };
    assert.equal(await isRuntimeReady(badIbEnv), false, `WORKSPACE_DIR ${label} must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badIbEnv, requests, `WORKSPACE_DIR (${label})`);

    const ibClient = new InstaBoxClient(badIbEnv, {
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(() => ibClient.exec({ cmd: "echo ok" }), /WORKSPACE_DIR/);

    const localClient = new LocalRunnerClient(
      { ...LOCAL_ENV, WORKSPACE_DIR: badDir },
      {
        fetchImpl: async () => {
          throw new Error("must not fetch");
        },
      },
    );
    await assert.rejects(() => localClient.exec({ cmd: "echo ok" }), /WORKSPACE_DIR/);
  }

  // Malformed WORKSPACES_JSON, WORKBENCH_HOME, and MAIN_HOST (including control chars)
  // return 503 no-store on /readyz and generic 500 on /healthz.
  const invalidGlobalCases = [
    ["malformed WORKSPACES_JSON", { ...INSTABOX_ENV, WORKSPACES_JSON: "{broken" }],
    ["MAIN_HOST with URL scheme", { ...INSTABOX_ENV, MAIN_HOST: buildUrl(HTTPS_SCHEME, "bad.example.com", "/path") }],
    ["MAIN_HOST with trailing newline", { ...INSTABOX_ENV, MAIN_HOST: "workbench.example.com\n" }],
    ["WORKBENCH_HOME with trailing newline", { ...INSTABOX_ENV, WORKBENCH_HOME: "/data/home\n" }],
    ["WORKBENCH_HOME with leading space", { ...INSTABOX_ENV, WORKBENCH_HOME: " /data/home" }],
    ["WORKBENCH_HOME with tab", { ...INSTABOX_ENV, WORKBENCH_HOME: "/data/\thome" }],
  ];
  for (const [label, env] of invalidGlobalCases) {
    assert.equal(await isRuntimeReady(env), false, `${label} must not be ready`);
    const readyRes = await dumpResponse(await handleRequest(new Request(`${WORKERS_DEV_ORIGIN}/readyz`), env));
    assert.equal(readyRes.status, 503, `${label} -> /readyz 503`);
    assert.equal(readyRes.cacheControl, "no-store");
    assert.deepEqual(JSON.parse(readyRes.text), { ready: false });
    assertNoPublicDiagnosticLeaks(readyRes, `${label} /readyz`);

    const healthRes = await dumpResponse(await handleRequest(new Request(`${WORKERS_DEV_ORIGIN}/healthz`), env));
    assert.equal(healthRes.status, 500, `${label} -> /healthz 500`);
    assert.deepEqual(JSON.parse(healthRes.text), { error: "server_error" });
    assertNoPublicDiagnosticLeaks(healthRes, `${label} /healthz`);
  }
});

test("each backend can be selected independently without unused backend credentials and enforces strict backend validation", async () => {
  const { requests: localRequests } = await makeProtectedRequests(WORKERS_DEV_ORIGIN, LOCAL_ENV);
  const { requests: ibRequests } = await makeProtectedRequests(WORKERS_DEV_ORIGIN, INSTABOX_ENV);

  // 1. InstaBox only (no RUNNER_* or CF_*)
  const ibCheck = await validateRuntimeConfig(INSTABOX_ENV);
  assert.equal(ibCheck.ready, true);
  assert.equal(ibCheck.backend, "instabox");

  // 2. Local runner only (explicit EXECUTION_BACKEND=local, no INSTABOX_* or CF_*)
  const localCheck = await validateRuntimeConfig(LOCAL_ENV);
  assert.equal(localCheck.ready, true);
  assert.equal(localCheck.backend, "local");

  // 3. Local runner auto-detected without EXECUTION_BACKEND (only RUNNER_URL + RUNNER_TOKEN)
  const autoLocalEnv = { ...LOCAL_ENV };
  delete autoLocalEnv.EXECUTION_BACKEND;
  const autoLocalCheck = await validateRuntimeConfig(autoLocalEnv);
  assert.equal(autoLocalCheck.ready, true);
  assert.equal(autoLocalCheck.backend, "local");

  // 4. Case-insensitive / blank EXECUTION_BACKEND values work; control chars and unknown values fail.
  assert.equal((await validateRuntimeConfig({ ...LOCAL_ENV, EXECUTION_BACKEND: " LOCAL " })).ready, true);
  assert.equal((await validateRuntimeConfig({ ...INSTABOX_ENV, EXECUTION_BACKEND: "   " })).ready, true);
  for (const [label, badBackend] of [
    ["unknown backend", "docker"],
    ["newline control char", "local\n"],
    ["NUL control char", "instabox\0"],
    ["non-string", 42],
  ]) {
    assert.equal(
      await isRuntimeReady({ ...INSTABOX_ENV, EXECUTION_BACKEND: badBackend }),
      false,
      `EXECUTION_BACKEND ${label} must fail readiness`,
    );
  }

  // 5. Partial backend configurations fail closed.
  const partialBackends = [
    ["no backend credentials at all", { ...CORE_ENV }],
    ["instabox missing machine ID", { ...CORE_ENV, INSTABOX_API_KEY: "ibk" }],
    ["instabox missing API key", { ...CORE_ENV, INSTABOX_MACHINE_ID: "m1" }],
    ["instabox invalid API base", { ...INSTABOX_ENV, INSTABOX_API_BASE: "ftp://bad.example" }],
    ["local missing RUNNER_TOKEN", { ...CORE_ENV, EXECUTION_BACKEND: "local", RUNNER_URL: buildUrl(HTTPS_SCHEME, "runner.example.com") }],
    ["local missing RUNNER_URL", { ...CORE_ENV, EXECUTION_BACKEND: "local", RUNNER_TOKEN: "tok" }],
    ["local invalid RUNNER_URL", { ...LOCAL_ENV, RUNNER_URL: "not-a-url" }],
  ];
  for (const [label, env] of partialBackends) {
    assert.equal(await isRuntimeReady(env), false, `${label} must fail readiness`);
  }

  // 6. Invalid header secrets (RUNNER_TOKEN & INSTABOX_API_KEY) fail consistently
  //    in readiness, protected routes, and both backend clients before Fetch.
  const badHeaderSecrets = [
    ["empty string", ""],
    ["spaces only", "   "],
    ["leading space", " tok-123"],
    ["trailing space", "tok-123 "],
    ["internal space", "tok 123"],
    ["newline", "tok\ninj"],
    ["carriage return", "tok\rinj"],
    ["NUL byte", "tok\0inj"],
    ["tab", "tok\tval"],
    ["non-ASCII Latin-1 extended", "tok_\u00e9"],
    ["non-ASCII multi-byte", "tok_\u4e2d"],
  ];
  for (const [label, badSecret] of badHeaderSecrets) {
    const badLocalEnv = { ...LOCAL_ENV, RUNNER_TOKEN: badSecret };
    assert.equal(await isRuntimeReady(badLocalEnv), false, `RUNNER_TOKEN ${label} must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badLocalEnv, localRequests, `RUNNER_TOKEN (${label})`);
    const localClient = new LocalRunnerClient(badLocalEnv, {
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(() => localClient.exec({ cmd: "echo ok", cwd: "/tmp" }), /RUNNER_TOKEN/);

    const badIbEnv = { ...INSTABOX_ENV, INSTABOX_API_KEY: badSecret };
    assert.equal(await isRuntimeReady(badIbEnv), false, `INSTABOX_API_KEY ${label} must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badIbEnv, ibRequests, `INSTABOX_API_KEY (${label})`);
    const ibClient = new InstaBoxClient(badIbEnv, {
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(() => ibClient.exec({ cmd: "echo ok", cwd: "/tmp" }), /INSTABOX_API_KEY/);
  }

  // 7. Invalid INSTABOX_MACHINE_ID fails consistently in readiness, protected routes, and InstaBoxClient.
  const badMachineIds = [
    ["spaces only", "   "],
    ["leading/trailing space", " m1 "],
    ["internal space", "m 1"],
    ["path slash", "m1/exec"],
    ["query char", "m1?x=1"],
    ["hash char", "m1#frag"],
    ["backslash", "m1\\bad"],
    ["dot segment", "."],
    ["parent segment", ".."],
    ["newline", "m1\n"],
    ["non-ASCII Latin-1", "m1_\u00e9"],
    ["non-ASCII multi-byte", "m1_\u4e2d"],
  ];
  for (const [label, badId] of badMachineIds) {
    const badIbEnv = { ...INSTABOX_ENV, INSTABOX_MACHINE_ID: badId };
    assert.equal(await isRuntimeReady(badIbEnv), false, `INSTABOX_MACHINE_ID ${label} must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badIbEnv, ibRequests, `INSTABOX_MACHINE_ID (${label})`);
    const ibClient = new InstaBoxClient(badIbEnv, {
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(() => ibClient.exec({ cmd: "echo ok", cwd: "/tmp" }), /INSTABOX_MACHINE_ID/);
  }
});

test("backend URL validation rejects userinfo, empty authority, queries, fragments, control chars, and malformed authorities in both clients and readiness", async () => {
  const { requests: localRequests } = await makeProtectedRequests(WORKERS_DEV_ORIGIN, LOCAL_ENV);
  const { requests: ibRequests } = await makeProtectedRequests(WORKERS_DEV_ORIGIN, INSTABOX_ENV);
  const host = "runner.example.com";

  const badUrls = [
    ["userinfo user:pass", buildUrl(HTTPS_SCHEME, `user:pass@${host}`), /credentials \(userinfo\)/],
    ["userinfo user only", buildUrl(HTTPS_SCHEME, `user@${host}`), /credentials \(userinfo\)/],
    ["userinfo :pass only", buildUrl(HTTPS_SCHEME, `:pass@${host}`), /credentials \(userinfo\)/],
    ["empty userinfo @", buildUrl(HTTPS_SCHEME, `@${host}`), /credentials \(userinfo\)/],
    ["empty userinfo :@", buildUrl(HTTPS_SCHEME, `:@${host}`), /credentials \(userinfo\)/],
    ["userinfo with subpath", buildUrl(HTTPS_SCHEME, `user:pass@${host}`, "/proxy"), /credentials \(userinfo\)/],
    ["empty authority triple slash", buildUrl(HTTP_SCHEME, "", `/${host}`), /with a host/],
    ["empty authority quad slash", buildUrl(HTTP_SCHEME, "", `//${host}`), /with a host/],
    ["empty authority slash only", buildUrl(HTTPS_SCHEME, "", "/"), /with a host/],
    ["query string", buildUrl(HTTPS_SCHEME, host, "?foo=1"), /query string or fragment/],
    ["bare query delimiter", buildUrl(HTTPS_SCHEME, host, "?"), /query string or fragment/],
    ["fragment", buildUrl(HTTPS_SCHEME, host, "#section"), /query string or fragment/],
    ["bare fragment delimiter", buildUrl(HTTPS_SCHEME, host, "#"), /query string or fragment/],
    ["query on path", buildUrl(HTTPS_SCHEME, host, "/prefix?x=1"), /query string or fragment/],
    ["trailing newline", buildUrl(HTTPS_SCHEME, host, "\n"), /control characters/],
    ["embedded tab", buildUrl(HTTPS_SCHEME, host, "\t"), /control characters/],
    ["embedded NUL", buildUrl(HTTPS_SCHEME, host, "\0"), /control characters/],
    ["backslash in path", buildUrl(HTTPS_SCHEME, host, "\\proxy"), /invalid characters/],
    ["backslash before @", buildUrl(HTTPS_SCHEME, `evil.example\\@${host}`), /invalid characters/],
    ["internal space", buildUrl(HTTPS_SCHEME, host, "/a b"), /invalid characters/],
    ["missing double slash", `${HTTPS_SCHEME}:${host}`, /http:\/\/ or https:\/\//],
    ["unsupported scheme", `ftp://${host}`, /http:\/\/ or https:\/\//],
  ];

  for (const [label, badUrl, expectedPattern] of badUrls) {
    assert.throws(() => normalizeHttpBaseUrl(badUrl, "RUNNER_URL"), expectedPattern, `normalizer ${label}`);

    // Local runner URL rejected in readiness, protected routes, and LocalRunnerClient.
    const badLocalEnv = { ...LOCAL_ENV, RUNNER_URL: badUrl };
    assert.equal(await isRuntimeReady(badLocalEnv), false, `RUNNER_URL ${label} must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badLocalEnv, localRequests, `RUNNER_URL (${label})`);

    let localFetches = 0;
    const localClient = new LocalRunnerClient(badLocalEnv, {
      fetchImpl: async () => {
        localFetches++;
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(() => localClient.exec({ cmd: "echo ok", cwd: "/tmp" }), expectedPattern);
    assert.equal(localFetches, 0);

    // InstaBox API base URL rejected in readiness, protected routes, and InstaBoxClient.
    const badIbEnv = { ...INSTABOX_ENV, INSTABOX_API_BASE: badUrl };
    assert.equal(await isRuntimeReady(badIbEnv), false, `INSTABOX_API_BASE ${label} must fail readiness`);
    await assertProtectedMatrixRejected(WORKERS_DEV_ORIGIN, badIbEnv, ibRequests, `INSTABOX_API_BASE (${label})`);

    let ibFetches = 0;
    const ibClient = new InstaBoxClient(badIbEnv, {
      fetchImpl: async () => {
        ibFetches++;
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(() => ibClient.exec({ cmd: "echo ok", cwd: "/tmp" }), expectedPattern);
    assert.equal(ibFetches, 0);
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
  assert.equal(ibUrls[0], buildUrl(HTTPS_SCHEME, "api.instabox.sh", "/v1/machines/machine-test-01/exec"));

  // Valid URLs (including IPv6 loopback, trailing slashes, subpath prefixes,
  // and '@' in path rather than authority) normalize identically and construct
  // valid Fetch Request objects in both clients.
  const ipv6Loopback = `[${"::1"}]:8788`;
  const validUrls = [
    [`  ${buildUrl(HTTPS_SCHEME, host, "/")}  `, buildUrl(HTTPS_SCHEME, host)],
    [buildUrl(HTTPS_SCHEME, host, "/proxy///"), buildUrl(HTTPS_SCHEME, host, "/proxy")],
    [buildUrl(HTTP_SCHEME, "127.0.0.1:8788", "/"), buildUrl(HTTP_SCHEME, "127.0.0.1:8788")],
    [buildUrl(HTTP_SCHEME, ipv6Loopback, "/"), buildUrl(HTTP_SCHEME, ipv6Loopback)],
    [buildUrl(HTTPS_SCHEME, host, "/tenant@v1/"), buildUrl(HTTPS_SCHEME, host, "/tenant@v1")],
  ];

  for (const [rawUrl, expectedBase] of validUrls) {
    assert.equal(normalizeHttpBaseUrl(rawUrl, "RUNNER_URL"), expectedBase);
    assert.equal(new Request(`${expectedBase}/v1/exec`).url, `${expectedBase}/v1/exec`);

    const localEnv = { ...LOCAL_ENV, RUNNER_URL: rawUrl };
    assert.equal(await isRuntimeReady(localEnv), true, `RUNNER_URL ${rawUrl} must pass readiness`);
    const seenLocal = [];
    const localClient = new LocalRunnerClient(localEnv, {
      fetchImpl: async (url) => {
        seenLocal.push(String(url));
        return new Response(JSON.stringify({ exitCode: 0, stdout: "ok", stderr: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    await localClient.exec({ cmd: "echo ok", cwd: "/home/runner/workbench/workspaces/project-a" });
    assert.equal(seenLocal[0], `${expectedBase}/v1/exec`);

    const ibEnv = { ...INSTABOX_ENV, INSTABOX_API_BASE: rawUrl };
    assert.equal(await isRuntimeReady(ibEnv), true, `INSTABOX_API_BASE ${rawUrl} must pass readiness`);
    const seenIb = [];
    const ibClientOk = new InstaBoxClient(ibEnv, {
      fetchImpl: async (url) => {
        seenIb.push(String(url));
        return new Response(JSON.stringify({ exitCode: 0, stdout: "ok", stderr: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    await ibClientOk.exec({ cmd: "echo ok", cwd: "/data/home/workspaces/project-a" });
    assert.equal(seenIb[0], `${expectedBase}/v1/machines/machine-test-01/exec`);
  }
});

test("source and bundled Worker match across both backends and all three routing modes for valid, degraded, and restored configs", async () => {
  // Build the real production Worker bundle once and import its default entrypoint.
  const nodeModulesDir = findNodeModulesDir(REPO_ROOT);
  const cfBin = path.join(nodeModulesDir, "cf", "bin", "cf");
  const buildTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-bundle-matrix-"));
  const runnerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-runner-matrix-"));
  fs.mkdirSync(path.join(runnerRoot, "workspaces", "project-a"), { recursive: true });

  const runnerToken = "matrix-runner-token-0123456789";
  let runnerHits = 0;
  const runnerServer = createRunnerServer({ token: runnerToken, rootDir: runnerRoot });
  runnerServer.on("request", (req) => {
    if (req.url?.startsWith("/v1/")) runnerHits++;
  });
  await new Promise((resolve) => runnerServer.listen(0, "127.0.0.1", resolve));
  const { port: runnerPort } = runnerServer.address();
  const liveRunnerUrl = buildUrl(HTTP_SCHEME, `127.0.0.1:${runnerPort}`);

  let instaboxHits = 0;
  const instaboxServer = http.createServer((req, res) => {
    instaboxHits++;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url?.includes("/activity-leases/")) {
        res.writeHead(req.method === "DELETE" ? 204 : 200);
        res.end();
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/exec")) {
        const body = JSON.stringify({
          exitCode: 0,
          stdout: "instabox-stub-ok",
          stderr: "",
          timedOut: false,
          truncated: false,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => instaboxServer.listen(0, "127.0.0.1", resolve));
  const { port: instaboxPort } = instaboxServer.address();
  const liveInstaboxUrl = buildUrl(HTTP_SCHEME, `127.0.0.1:${instaboxPort}`);

  try {
    for (const entry of ["package.json", "vite.config.ts", "cloudflare.config.ts", "src"]) {
      fs.symlinkSync(path.join(REPO_ROOT, entry), path.join(buildTmp, entry));
    }
    fs.symlinkSync(nodeModulesDir, path.join(buildTmp, "node_modules"));

    const buildEnv = { ...process.env };
    delete buildEnv.WORKBENCH_DOMAINS;
    delete buildEnv.WORKBENCH_WORKERS_DEV;
    const buildRes = spawnSync(process.execPath, [cfBin, "build"], {
      cwd: buildTmp,
      encoding: "utf8",
      env: buildEnv,
    });
    assert.equal(buildRes.status, 0, `cf build failed:\n${buildRes.stdout}\n${buildRes.stderr}`);

    const outDir = path.join(buildTmp, ".cloudflare", "output", "v1", "workers", "default");
    const workerCfg = JSON.parse(fs.readFileSync(path.join(outDir, "worker.config.json"), "utf8"));
    assert.equal(workerCfg.workersDev, true);
    assert.equal(workerCfg.secrets?.required?.length ?? 0, 0);

    const entryPath = path.join(outDir, "bundle", workerCfg.manifest?.mainModule || "index.js");
    const bundledMod = await import(pathToFileURL(entryPath).href);
    const runBundled = (req, env) => bundledMod.default.fetch(req, env);
    const runSource = (req, env) => handleRequest(req, env);

    const routingModes = [
      {
        name: "workers.dev path mode",
        origin: WORKERS_DEV_ORIGIN,
        mcpUrl: `${WORKERS_DEV_ORIGIN}/mcp/project-a`,
        extraEnv: {},
      },
      {
        name: "custom-domain path mode",
        origin: CUSTOM_MAIN_ORIGIN,
        mcpUrl: `${CUSTOM_MAIN_ORIGIN}/mcp/project-a`,
        extraEnv: { MAIN_HOST: "workbench.example.com" },
      },
      {
        name: "custom-domain host mode",
        origin: CUSTOM_HOST_ORIGIN,
        mcpUrl: `${CUSTOM_HOST_ORIGIN}/mcp`,
        extraEnv: { MAIN_HOST: "workbench.example.com" },
      },
    ];

    const validSaltB64 = Buffer.alloc(16, 0x42).toString("base64");
    const truncatedHash1B = `pbkdf2_sha256:10000:${validSaltB64}:AA==`;
    const truncatedHash31B = `pbkdf2_sha256:10000:${validSaltB64}:${Buffer.alloc(31, 0x11).toString("base64")}`;
    const shortSalt15B = `pbkdf2_sha256:10000:${Buffer.alloc(15, 0x42).toString("base64")}:${Buffer.alloc(32, 0x11).toString("base64")}`;
    const lowIter999 = `pbkdf2_sha256:999:${validSaltB64}:${Buffer.alloc(32, 0x11).toString("base64")}`;

    const backends = [
      {
        name: "local",
        getHits: () => runnerHits,
        expectedExecText: /ok/,
        baseEnv: {
          ...CORE_ENV,
          EXECUTION_BACKEND: "local",
          RUNNER_URL: liveRunnerUrl,
          RUNNER_TOKEN: runnerToken,
          WORKBENCH_HOME: runnerRoot,
          WORKSPACE_DIR: path.join(runnerRoot, "workspaces", "project-a"),
        },
        faults: [
          ["1-byte truncated password hash", { MCP_OAUTH_PASSWORD_HASH: truncatedHash1B }],
          ["31-byte truncated password hash", { MCP_OAUTH_PASSWORD_HASH: truncatedHash31B }],
          ["15-byte salt", { MCP_OAUTH_PASSWORD_HASH: shortSalt15B }],
          ["999 iterations", { MCP_OAUTH_PASSWORD_HASH: lowIter999 }],
          ["RUNNER_URL userinfo user:pass", { RUNNER_URL: buildUrl(HTTP_SCHEME, `user:pass@127.0.0.1:${runnerPort}`) }],
          ["RUNNER_URL empty userinfo @", { RUNNER_URL: buildUrl(HTTP_SCHEME, `@127.0.0.1:${runnerPort}`) }],
          ["RUNNER_URL empty authority", { RUNNER_URL: buildUrl(HTTP_SCHEME, "", `/127.0.0.1:${runnerPort}`) }],
          ["RUNNER_TOKEN newline", { RUNNER_TOKEN: `${runnerToken}\n` }],
          ["RUNNER_TOKEN non-ASCII", { RUNNER_TOKEN: "runner_\u4e2d" }],
          ["unimportable RSA public key", { GITHUB_APP_PRIVATE_KEY: TEST_RSA_PUBLIC_SPKI }],
          ["meaningless GITHUB_APP_ID 0", { GITHUB_APP_ID: "0" }],
          ["WORKSPACE_DIR newline", { WORKSPACE_DIR: `${path.join(runnerRoot, "workspaces", "project-a")}\n` }],
          ["invalid GITHUB_INSTALLATION_ID", { GITHUB_INSTALLATION_ID: "bad-id" }],
        ],
      },
      {
        name: "instabox",
        getHits: () => instaboxHits,
        expectedExecText: /instabox-stub-ok/,
        baseEnv: {
          ...INSTABOX_ENV,
          INSTABOX_API_BASE: liveInstaboxUrl,
        },
        faults: [
          ["1-byte truncated password hash", { MCP_OAUTH_PASSWORD_HASH: truncatedHash1B }],
          ["31-byte truncated password hash", { MCP_OAUTH_PASSWORD_HASH: truncatedHash31B }],
          ["15-byte salt", { MCP_OAUTH_PASSWORD_HASH: shortSalt15B }],
          ["999 iterations", { MCP_OAUTH_PASSWORD_HASH: lowIter999 }],
          ["INSTABOX_API_BASE userinfo user:pass", { INSTABOX_API_BASE: buildUrl(HTTP_SCHEME, `user:pass@127.0.0.1:${instaboxPort}`) }],
          ["INSTABOX_API_BASE empty userinfo @", { INSTABOX_API_BASE: buildUrl(HTTP_SCHEME, `@127.0.0.1:${instaboxPort}`) }],
          ["INSTABOX_API_BASE empty authority", { INSTABOX_API_BASE: buildUrl(HTTP_SCHEME, "", `/127.0.0.1:${instaboxPort}`) }],
          ["INSTABOX_API_KEY newline", { INSTABOX_API_KEY: "ibk_test\ninj" }],
          ["INSTABOX_API_KEY non-ASCII", { INSTABOX_API_KEY: "ibk_\u4e2d" }],
          ["INSTABOX_MACHINE_ID slash", { INSTABOX_MACHINE_ID: "m1/bad" }],
          ["INSTABOX_MACHINE_ID non-ASCII", { INSTABOX_MACHINE_ID: "m1_\u4e2d" }],
          ["unimportable RSA public key", { GITHUB_APP_PRIVATE_KEY: TEST_RSA_PUBLIC_SPKI }],
          ["meaningless GITHUB_APP_ID dot", { GITHUB_APP_ID: "." }],
          ["invalid GITHUB_INSTALLATION_ID", { GITHUB_INSTALLATION_ID: "0" }],
        ],
      },
    ];

    for (const [targetName, run] of [
      ["source", runSource],
      ["bundled", runBundled],
    ]) {
      for (const backend of backends) {
        for (const route of routingModes) {
          const validEnv = { ...backend.baseEnv, ...route.extraEnv };
          const tag = `${targetName}/${backend.name}/${route.name}`;

          // 1. Valid config: /readyz 200 and full OAuth flow (DCR -> authorize -> approve -> token -> refresh).
          const readyOk = await run(new Request(`${route.origin}/readyz`), validEnv);
          assert.equal(readyOk.status, 200, `${tag}: /readyz 200`);
          assert.deepEqual(await readyOk.json(), { ready: true });

          const regRes = await run(
            new Request(`${route.origin}/oauth/register`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ redirect_uris: [CLIENT_CB_URI] }),
            }),
            validEnv,
          );
          assert.equal(regRes.status, 201, `${tag}: /oauth/register 201`);
          const { client_id: clientId } = await regRes.json();

          const verifier = "matrix-pkce-verifier-0123456789-0123456789-0123456789";
          const challengeBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
          const challenge = Buffer.from(challengeBytes).toString("base64url");
          const authRes = await run(
            new Request(
              `${route.origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
                `&redirect_uri=${encodeURIComponent(CLIENT_CB_URI)}` +
                `&code_challenge=${challenge}&code_challenge_method=S256` +
                `&resource=${encodeURIComponent(route.mcpUrl)}`,
            ),
            validEnv,
          );
          assert.equal(authRes.status, 302, `${tag}: /oauth/authorize 302`);
          const txn = new URL(authRes.headers.get("Location")).searchParams.get("txn");
          assert.ok(txn, `${tag}: txn issued`);

          const approveRes = await run(
            new Request(`${route.origin}/oauth/approve`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ txn, password: TEST_ADMIN_PASSWORD }).toString(),
            }),
            validEnv,
          );
          assert.equal(approveRes.status, 302, `${tag}: /oauth/approve 302`);
          const code = new URL(approveRes.headers.get("Location")).searchParams.get("code");
          assert.ok(code, `${tag}: code issued`);

          const tokRes = await run(
            new Request(`${route.origin}/oauth/token`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                code,
                code_verifier: verifier,
                redirect_uri: CLIENT_CB_URI,
              }).toString(),
            }),
            validEnv,
          );
          assert.equal(tokRes.status, 200, `${tag}: /oauth/token 200`);
          const { access_token: accessToken, refresh_token: refreshToken } = await tokRes.json();
          assert.ok(accessToken && refreshToken, `${tag}: access + refresh tokens issued`);

          // Valid MCP tools/list and live loopback tools/call exec succeed for BOTH backends.
          const listOk = await run(
            new Request(route.mcpUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accessToken}`,
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
            }),
            validEnv,
          );
          assert.equal(listOk.status, 200, `${tag}: tools/list 200`);

          const hitsBefore = backend.getHits();
          const execOk = await run(
            new Request(route.mcpUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accessToken}`,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "exec", arguments: { cmd: "printf ok" } },
              }),
            }),
            validEnv,
          );
          assert.equal(execOk.status, 200, `${tag}: live backend exec 200`);
          const execJson = await execOk.json();
          assert.equal(execJson.result.isError, false, `${tag}: live backend exec isError=false`);
          assert.match(execJson.result.content[0].text, backend.expectedExecText);
          assert.ok(backend.getHits() > hitsBefore, `${tag}: expected live backend HTTP hit`);

          // 2. Degraded configs: previously issued access/refresh tokens MUST fail closed with 503
          //    and zero outbound HTTP calls to either backend.
          for (const [faultLabel, faultOverrides] of backend.faults) {
            const badEnv = { ...validEnv, ...faultOverrides };
            const hitsBeforeFault = backend.getHits();

            const badReady = await dumpResponse(await run(new Request(`${route.origin}/readyz`), badEnv));
            assert.equal(badReady.status, 503, `${tag} [${faultLabel}]: /readyz 503`);
            assert.equal(badReady.cacheControl, "no-store");
            assert.deepEqual(JSON.parse(badReady.text), { ready: false });
            assertNoPublicDiagnosticLeaks(badReady, `${tag} [${faultLabel}] /readyz`);

            const badRefresh = await dumpResponse(
              await run(
                new Request(`${route.origin}/oauth/token`, {
                  method: "POST",
                  headers: { "Content-Type": "application/x-www-form-urlencoded" },
                  body: new URLSearchParams({
                    grant_type: "refresh_token",
                    refresh_token: refreshToken,
                  }).toString(),
                }),
                badEnv,
              ),
            );
            assert.equal(badRefresh.status, 503, `${tag} [${faultLabel}]: refresh 503`);
            assert.equal(badRefresh.cacheControl, "no-store");

            const badMcpList = await dumpResponse(
              await run(
                new Request(route.mcpUrl, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accessToken}`,
                  },
                  body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
                }),
                badEnv,
              ),
            );
            assert.equal(badMcpList.status, 503, `${tag} [${faultLabel}]: MCP tools/list 503`);
            assert.equal(badMcpList.cacheControl, "no-store");

            const badMcpCall = await dumpResponse(
              await run(
                new Request(route.mcpUrl, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accessToken}`,
                  },
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 4,
                    method: "tools/call",
                    params: { name: "exec", arguments: { cmd: "printf nope" } },
                  }),
                }),
                badEnv,
              ),
            );
            assert.equal(badMcpCall.status, 503, `${tag} [${faultLabel}]: MCP tools/call 503`);
            assert.equal(badMcpCall.cacheControl, "no-store");
            assert.equal(
              backend.getHits(),
              hitsBeforeFault,
              `${tag} [${faultLabel}]: must cause zero outbound backend HTTP calls`,
            );
          }

          // 3. Restored valid config: the previously issued access & refresh tokens immediately work again.
          const restoredRefresh = await run(
            new Request(`${route.origin}/oauth/token`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: refreshToken,
              }).toString(),
            }),
            validEnv,
          );
          assert.equal(restoredRefresh.status, 200, `${tag}: restored refresh 200`);

          const restoredList = await run(
            new Request(route.mcpUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accessToken}`,
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
            }),
            validEnv,
          );
          assert.equal(restoredList.status, 200, `${tag}: restored MCP tools/list 200`);
        }
      }
    }
  } finally {
    await runnerServer.shutdown({ graceMs: 500, hardTimeoutMs: 1000 });
    await new Promise((resolve) => instaboxServer.close(resolve));
    fs.rmSync(buildTmp, { recursive: true, force: true });
    fs.rmSync(runnerRoot, { recursive: true, force: true });
  }
});

function diagnoseInput(input, expectedStatus, args = []) {
  const result = spawnSync(process.execPath, ["scripts/check-readiness.mjs", ...args], {
    cwd: REPO_ROOT,
    input,
    encoding: "utf8",
  });
  assert.equal(result.status, expectedStatus);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("offline readiness check emits only fixed field and category pairs, even for malformed input", () => {
  for (const input of ["", Buffer.from([0xff]), '{"secret-canary":', "null", "[]", '"secret-canary"']) {
    assert.deepEqual(diagnoseInput(input, 2), [{ field: "INPUT", category: "invalid_input" }]);
  }
  const canary = "private-canary";
  assert.deepEqual(diagnoseInput(JSON.stringify(INSTABOX_ENV), 2, [canary]), [
    { field: "INPUT", category: "invalid_input" },
  ]);
  assert.deepEqual(diagnoseInput(JSON.stringify({
    ...INSTABOX_ENV, WORKSPACES_JSON: { [canary]: {} }, EXECUTION_BACKEND: 123,
  }), 1), [
    { field: "WORKSPACES_JSON", category: "invalid_type" },
    { field: "EXECUTION_BACKEND", category: "invalid_type" },
  ]);
  const env = {
    ...INSTABOX_ENV,
    [canary]: canary,
    WORKSPACES_JSON: JSON.stringify({ [canary]: {} }),
    MAIN_HOST: "https://" + canary,
    GITHUB_APP_PRIVATE_KEY: TEST_PEM_PKCS8.replaceAll("PRIVATE KEY", "CANARY KEY"),
    EXECUTION_BACKEND: canary,
  };
  assert.deepEqual(diagnoseInput(JSON.stringify(env), 1), [
    { field: "WORKSPACES_JSON", category: "invalid" },
    { field: "MAIN_HOST", category: "invalid" },
    { field: "GITHUB_APP_PRIVATE_KEY", category: "key_import_failed" },
    { field: "EXECUTION_BACKEND", category: "invalid" },
  ]);
});

test("offline readiness distinguishes rejected controls from missing or defaulted settings", async () => {
  const optional = ["WORKBENCH_HOME", "MAIN_HOST", "GITHUB_INSTALLATION_ID", "INSTABOX_API_BASE"];
  for (const value of [undefined, "   ", "\n", "\r\n", "\t", " \t "]) {
    const env = { ...INSTABOX_ENV, ...Object.fromEntries(optional.map((field) => [field, value])) };
    const accepted = value === undefined || value === "   ";
    assert.equal((await validateRuntimeConfig(env)).ready, accepted);
    const expected = accepted ? [] : optional.map((field) => ({ field, category: "invalid" }));
    assert.deepEqual(diagnoseInput(JSON.stringify(env), accepted ? 0 : 1), expected);
  }

  // The registry defaults on whitespace. Both key importers treat a blank
  // string as missing, but the path, ID, hash and backend checks reject controls.
  const box = {
    ...INSTABOX_ENV, WORKSPACES_JSON: "\n", WORKSPACE_DIR: "\t", GITHUB_APP_ID: "\r",
    GITHUB_APP_PRIVATE_KEY: "\n", OAUTH_SIGNING_KEY: "\t", MCP_OAUTH_PASSWORD_HASH: "\n",
    INSTABOX_API_KEY: "\t", INSTABOX_MACHINE_ID: "\n",
  };
  assert.deepEqual(diagnoseInput(JSON.stringify(box), 1), [
    { field: "WORKSPACE_DIR", category: "invalid" },
    { field: "GITHUB_APP_ID", category: "invalid" },
    { field: "GITHUB_APP_PRIVATE_KEY", category: "missing" },
    { field: "OAUTH_SIGNING_KEY", category: "missing" },
    { field: "MCP_OAUTH_PASSWORD_HASH", category: "invalid_hash" },
    { field: "INSTABOX_API_KEY", category: "invalid" },
    { field: "INSTABOX_MACHINE_ID", category: "invalid" },
  ]);
  const local = { ...LOCAL_ENV, RUNNER_URL: "\n", RUNNER_TOKEN: "\t" };
  assert.deepEqual(diagnoseInput(JSON.stringify(local), 1), [
    { field: "RUNNER_URL", category: "invalid" },
    { field: "RUNNER_TOKEN", category: "invalid" },
  ]);
  assert.deepEqual(diagnoseInput(JSON.stringify({ ...LOCAL_ENV, EXECUTION_BACKEND: "\n" }), 1), [
    { field: "EXECUTION_BACKEND", category: "invalid" },
  ]);
});

test("offline readiness check follows the selected backend and isolates configuration errors", () => {
  for (const env of [INSTABOX_ENV, { ...LOCAL_ENV, INSTABOX_API_KEY: "unused value" }]) {
    assert.deepEqual(diagnoseInput(JSON.stringify(env), 0), []);
  }
  const local = {
    ...LOCAL_ENV, EXECUTION_BACKEND: undefined, WORKBENCH_HOME: "relative",
    WORKSPACE_DIR: "/", GITHUB_APP_ID: 123456, GITHUB_INSTALLATION_ID: "0",
    RUNNER_URL: "https://runner.example.com/?private", RUNNER_TOKEN: undefined,
  };
  assert.deepEqual(diagnoseInput(JSON.stringify(local), 1), [
    { field: "WORKBENCH_HOME", category: "invalid" },
    { field: "WORKSPACE_DIR", category: "invalid" },
    { field: "GITHUB_APP_ID", category: "invalid_type" },
    { field: "GITHUB_INSTALLATION_ID", category: "invalid" },
    { field: "RUNNER_URL", category: "invalid" },
    { field: "RUNNER_TOKEN", category: "missing" },
  ]);
  const box = {
    ...INSTABOX_ENV, OAUTH_SIGNING_KEY: " ", INSTABOX_API_KEY: "bad header",
    INSTABOX_MACHINE_ID: "a/b", INSTABOX_API_BASE: "bad-url",
    MCP_OAUTH_PASSWORD_HASH: makePasswordHash(TEST_ADMIN_PASSWORD, { saltBytes: 15 }),
  };
  assert.deepEqual(diagnoseInput(JSON.stringify(box), 1), [
    { field: "OAUTH_SIGNING_KEY", category: "missing" },
    { field: "MCP_OAUTH_PASSWORD_HASH", category: "invalid_hash" },
    { field: "INSTABOX_API_KEY", category: "invalid" },
    { field: "INSTABOX_MACHINE_ID", category: "invalid" },
    { field: "INSTABOX_API_BASE", category: "invalid" },
  ]);
});

// Independently reproduce the 36d259d wire format. Using today's signBlob
// here would let a symmetric change to signing and verification go unnoticed.
function legacyToken(key, typ, claims = {}) {
  const body = Buffer.from(JSON.stringify({
    typ, scope: "mcp", jti: "fixture", exp: Math.floor(Date.now() / 1000) + 3600, ...claims,
  })).toString("base64url");
  return body + "." + createHmac("sha256", Buffer.from(key, "utf8")).update(body).digest("base64url");
}

test("legacy access and refresh tokens survive a configuration repair with unchanged key bytes", async () => {
  const key = "  synthetic signing key with edge whitespace\n";
  const oldHash = makePasswordHash(TEST_ADMIN_PASSWORD, { saltBytes: 15 });
  for (const backend of [INSTABOX_ENV, LOCAL_ENV]) {
    for (const origin of [WORKERS_DEV_ORIGIN, CUSTOM_MAIN_ORIGIN, CUSTOM_HOST_ORIGIN]) {
      const resource = origin + (origin === CUSTOM_HOST_ORIGIN ? "/mcp" : "/mcp/project-a");
      const env = {
        ...backend,
        OAUTH_SIGNING_KEY: key,
        MAIN_HOST: origin === WORKERS_DEV_ORIGIN ? undefined : "workbench.example.com",
        GITHUB_INSTALLATION_ID: "1234567",
        GITHUB_APP_PRIVATE_KEY: backend === LOCAL_ENV ? btoa(TEST_PEM_PKCS8) : TEST_PEM_PKCS1,
      };
      const claims = { resource, workspace: "project-a" };
      const access = legacyToken(key, "access", claims);
      const refresh = legacyToken(key, "refresh", claims);
      const list = (settings, token) => handleRequest(new Request(resource, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }), settings);
      const renew = (settings, token = refresh) => handleRequest(new Request(origin + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token }),
      }), settings);

      const blocked = { ...env, MCP_OAUTH_PASSWORD_HASH: oldHash };
      assert.equal((await list(blocked, access)).status, 503);
      assert.equal((await renew(blocked)).status, 503);

      assert.equal((await list(env, access)).status, 200);
      const renewed = await renew(env);
      assert.equal(renewed.status, 200);
      const { access_token } = await renewed.json();
      const discovery = await list(env, access_token);
      assert.equal(discovery.status, 200);
      assert.ok((await discovery.json()).result.tools.some((tool) => tool.name === "health_check"));

      // Clients could omit the resource indicator and thus both claims.
      assert.equal((await list(env, legacyToken(key, "access"))).status, 200);
      const unscoped = await renew(env, legacyToken(key, "refresh"));
      assert.equal(unscoped.status, 200);
      assert.equal((await list(env, (await unscoped.json()).access_token)).status, 200);

      const expired = { ...claims, exp: Math.floor(Date.now() / 1000) - 60 };
      const other = { resource: origin + "/mcp/project-b", workspace: "project-b" };
      assert.equal((await list(env, legacyToken(key, "access", other))).status, 401);
      assert.equal((await list(env, legacyToken(key, "access", expired))).status, 401);
      assert.equal((await renew(env, legacyToken(key, "refresh", expired))).status, 400);
      assert.equal((await list(env, refresh)).status, 401);
      assert.equal((await renew(env, access)).status, 400);

      const changed = { ...env, OAUTH_SIGNING_KEY: key.trim() };
      assert.equal((await list(changed, access)).status, 401);
      assert.equal((await renew(changed)).status, 400);
    }
  }
});
