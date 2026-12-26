import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { handleRequest } from "../src/index.js";
import { signBlob } from "../src/oauth.js";
import { createRunnerServer } from "../runner/server.mjs";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const TEST_PASSWORD_HASH =
  "pbkdf2_sha256:10000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const CANARY_A = "canary-alpha-7x9";
const CANARY_B = "canary-beta-4k2";
const PRIVATE_PATH = "/srv/canary-private-vault/beta-checkout";
const PRIVATE_OWNER = "canary-org-secret";
const PRIVATE_REPO = "canary-repo-hidden";

const CANARY_WORKSPACES = {
  [CANARY_A]: {
    repoOwner: PRIVATE_OWNER,
    repoName: `${PRIVATE_REPO}-a`,
    baseBranch: "main",
    gitUserName: "example-user",
    gitUserEmail: "dev@example.com",
    profile: { governance: "full", cf: false },
  },
  [CANARY_B]: {
    repoOwner: PRIVATE_OWNER,
    repoName: `${PRIVATE_REPO}-b`,
    baseBranch: "main",
    cloneDir: PRIVATE_PATH,
    gitUserName: "example-user",
    gitUserEmail: "dev@example.com",
    profile: { governance: "light" },
  },
};

const CANARY_ENV = {
  WORKSPACE_DIR: `/data/home/workspaces/${CANARY_A}`,
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY: TEST_PEM,
  OAUTH_SIGNING_KEY: "test-signing-key-placeholder",
  MCP_OAUTH_PASSWORD_HASH: TEST_PASSWORD_HASH,
  INSTABOX_API_KEY: "ibk_test_placeholder",
  INSTABOX_MACHINE_ID: "m_test",
  MAIN_HOST: "hub.example.test",
  WORKSPACES_JSON: JSON.stringify(CANARY_WORKSPACES),
};

const FORBIDDEN_ALL = [CANARY_A, CANARY_B, PRIVATE_PATH, PRIVATE_OWNER, PRIVATE_REPO];

async function dumpResponse(res) {
  const text = await res.text();
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return { status: res.status, text, combined: `${headers}\n${text}` };
}

function assertNoLeaks(dump, forbidden, label) {
  for (const needle of forbidden) {
    assert.ok(
      !dump.combined.includes(needle),
      `${label}: response leaked ${JSON.stringify(needle)} in:\n${dump.combined}`,
    );
  }
}

test("unauthenticated endpoints never leak workspace canaries, private paths, or config fragments", async () => {
  // 1. Public /healthz and /readyz (main host and unknown host)
  for (const url of ["https://hub.example.test/healthz", `https://${CANARY_A}.example.test/healthz`]) {
    const dump = await dumpResponse(await handleRequest(new Request(url), CANARY_ENV));
    assert.equal(dump.status, 200);
    assert.deepEqual(JSON.parse(dump.text), { ok: true });
    assertNoLeaks(dump, FORBIDDEN_ALL, `GET ${url}`);
  }
  for (const url of ["https://hub.example.test/readyz", `https://${CANARY_A}.example.test/readyz`]) {
    const dump = await dumpResponse(await handleRequest(new Request(url), CANARY_ENV));
    assert.equal(dump.status, 200);
    assert.deepEqual(JSON.parse(dump.text), { ready: true });
    assertNoLeaks(dump, FORBIDDEN_ALL, `GET ${url}`);
  }

  // 2. Unknown workspace in path mode and host mode (MCP + protected-resource metadata)
  const unknownCases = [
    new Request("https://hub.example.test/mcp/nonexistent-ws", { method: "POST" }),
    new Request("https://hub.example.test/.well-known/oauth-protected-resource/mcp/nonexistent-ws"),
    new Request("https://nonexistent-ws.example.test/mcp", { method: "POST" }),
    new Request("https://nonexistent-ws.example.test/.well-known/oauth-protected-resource/mcp"),
  ];
  for (const req of unknownCases) {
    const dump = await dumpResponse(await handleRequest(req, CANARY_ENV));
    assert.equal(dump.status, 404, req.url);
    assert.deepEqual(JSON.parse(dump.text), { error: "not_found" });
    assertNoLeaks(dump, FORBIDDEN_ALL, `404 ${req.url}`);
  }

  // 3. Malformed WORKSPACES_JSON and MAIN_HOST fail closed with generic 500 on /healthz and 503 on /readyz
  const badEnvs = [
    {
      OAUTH_SIGNING_KEY: "k",
      WORKSPACES_JSON: `{"${CANARY_A}": {"repoOwner": "${PRIVATE_OWNER}", "cloneDir": "relative/${PRIVATE_PATH}"}}`,
    },
    {
      OAUTH_SIGNING_KEY: "k",
      WORKSPACES_JSON: `{broken-${CANARY_B}`,
    },
    {
      OAUTH_SIGNING_KEY: "k",
      MAIN_HOST: `https://${CANARY_A}.example.test/bad-path`,
      WORKSPACES_JSON: JSON.stringify(CANARY_WORKSPACES),
    },
  ];
  for (const env of badEnvs) {
    const dump = await dumpResponse(await handleRequest(new Request("https://hub.example.test/healthz"), env));
    assert.equal(dump.status, 500);
    assert.deepEqual(JSON.parse(dump.text), { error: "server_error" });
    assertNoLeaks(dump, FORBIDDEN_ALL, "malformed config 500");

    const readyDump = await dumpResponse(await handleRequest(new Request("https://hub.example.test/readyz"), env));
    assert.equal(readyDump.status, 503);
    assert.deepEqual(JSON.parse(readyDump.text), { ready: false });
    assertNoLeaks(readyDump, FORBIDDEN_ALL, "malformed config /readyz");
  }

  // 4. Unauthorized requests to known workspaces return 401 with required WWW-Authenticate
  //    for the requested resource only, never leaking the sibling canary or private config.
  const unauthPath = await dumpResponse(
    await handleRequest(new Request(`https://hub.example.test/mcp/${CANARY_A}`, { method: "POST" }), CANARY_ENV),
  );
  assert.equal(unauthPath.status, 401);
  assert.match(unauthPath.combined, new RegExp(`oauth-protected-resource/mcp/${CANARY_A}`));
  assertNoLeaks(unauthPath, [CANARY_B, PRIVATE_PATH, PRIVATE_OWNER, PRIVATE_REPO], "401 path mode");

  const unauthHost = await dumpResponse(
    await handleRequest(new Request(`https://${CANARY_B}.example.test/mcp`, { method: "POST" }), CANARY_ENV),
  );
  assert.equal(unauthHost.status, 401);
  assert.match(unauthHost.combined, /oauth-protected-resource\/mcp/);
  assertNoLeaks(unauthHost, [CANARY_A, PRIVATE_PATH, PRIVATE_OWNER, PRIVATE_REPO], "401 host mode");

  // 5. OAuth discovery metadata remains functional without exposing private details
  const authServer = await dumpResponse(
    await handleRequest(new Request("https://hub.example.test/.well-known/oauth-authorization-server"), CANARY_ENV),
  );
  assert.equal(authServer.status, 200);
  const authServerJson = JSON.parse(authServer.text);
  assert.equal(authServerJson.issuer, "https://hub.example.test");
  assertNoLeaks(authServer, FORBIDDEN_ALL, "oauth-authorization-server");

  const knownMeta = await dumpResponse(
    await handleRequest(
      new Request(`https://hub.example.test/.well-known/oauth-protected-resource/mcp/${CANARY_A}`),
      CANARY_ENV,
    ),
  );
  assert.equal(knownMeta.status, 200);
  assert.equal(JSON.parse(knownMeta.text).resource, `https://hub.example.test/mcp/${CANARY_A}`);
  assertNoLeaks(knownMeta, [CANARY_B, PRIVATE_PATH, PRIVATE_OWNER, PRIVATE_REPO], "known protected-resource");
});

test("authenticated path-mode and host-mode routing and tools/list still pass with canary registry", async () => {
  const tokenA = await signBlob(CANARY_ENV, {
    typ: "access",
    scope: "mcp",
    workspace: CANARY_A,
    resource: `https://hub.example.test/mcp/${CANARY_A}`,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const pathList = await handleRequest(
    new Request(`https://hub.example.test/mcp/${CANARY_A}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    CANARY_ENV,
  );
  assert.equal(pathList.status, 200);
  const pathTools = (await pathList.json()).result.tools;
  assert.ok(pathTools.some((t) => t.name === "workspace_status"));

  const tokenB = await signBlob(CANARY_ENV, {
    typ: "access",
    scope: "mcp",
    workspace: CANARY_B,
    resource: `https://${CANARY_B}.example.test/mcp`,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const hostList = await handleRequest(
    new Request(`https://${CANARY_B}.example.test/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }),
    CANARY_ENV,
  );
  assert.equal(hostList.status, 200);
  const hostTools = (await hostList.json()).result.tools;
  assert.ok(hostTools.some((t) => t.name === "workspace_status"));
});

test("local runner /healthz returns minimal liveness without leaking root path", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-canary-root-"));
  const server = createRunnerServer({ token: "runner-secret-canary", rootDir });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const hz = await dumpResponse(await fetch(`http://127.0.0.1:${port}/healthz`));
    assert.equal(hz.status, 200);
    assert.deepEqual(JSON.parse(hz.text), { ok: true });
    assertNoLeaks(hz, [rootDir, "wb-canary-root", "runner-secret-canary"], "runner /healthz");

    const unauth = await dumpResponse(
      await fetch(`http://127.0.0.1:${port}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd: "pwd", cwd: rootDir }),
      }),
    );
    assert.equal(unauth.status, 401);
    assert.deepEqual(JSON.parse(unauth.text), { error: "unauthorized" });
    assertNoLeaks(unauth, [rootDir, "wb-canary-root", "runner-secret-canary"], "runner 401");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("OAuth routes return generic 503 without leaking diagnostics when signing config is missing", async () => {
  const noKeyEnv = {
    MAIN_HOST: "hub.example.test",
    WORKSPACES_JSON: JSON.stringify(CANARY_WORKSPACES),
  };
  const registerRes = await dumpResponse(
    await handleRequest(
      new Request("https://hub.example.test/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://client.example.test/cb"] }),
      }),
      noKeyEnv,
    ),
  );
  assert.equal(registerRes.status, 503);
  assert.deepEqual(JSON.parse(registerRes.text), { error: "service_unavailable" });
  assertNoLeaks(registerRes, [...FORBIDDEN_ALL, "OAUTH_SIGNING_KEY"], "missing signing key /oauth/register");

  const authorizeRes = await dumpResponse(
    await handleRequest(
      new Request("https://hub.example.test/oauth/authorize?client_id=abc.def&redirect_uri=https://client.example.test/cb"),
      noKeyEnv,
    ),
  );
  assert.equal(authorizeRes.status, 503);
  assert.deepEqual(JSON.parse(authorizeRes.text), { error: "service_unavailable" });
  assertNoLeaks(authorizeRes, [...FORBIDDEN_ALL, "OAUTH_SIGNING_KEY"], "missing signing key /oauth/authorize");
});

test("OAuth registration validates body shape with controlled 400 and preserves valid registration", async () => {
  for (const rawBody of ["null", "[]", "\"string\"", "123", "{not-json"]) {
    const res = await dumpResponse(
      await handleRequest(
        new Request("https://hub.example.test/oauth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: rawBody,
        }),
        CANARY_ENV,
      ),
    );
    assert.equal(res.status, 400, `expected 400 for body ${rawBody}`);
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.error, "invalid_client_metadata");
    assertNoLeaks(res, FORBIDDEN_ALL, `invalid register body ${rawBody}`);
  }

  const okRes = await handleRequest(
    new Request("https://hub.example.test/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Client",
        redirect_uris: ["https://client.example.test/callback"],
      }),
    }),
    CANARY_ENV,
  );
  assert.equal(okRes.status, 201);
  const okJson = await okRes.json();
  assert.ok(typeof okJson.client_id === "string" && okJson.client_id.includes("."));
  assert.deepEqual(okJson.redirect_uris, ["https://client.example.test/callback"]);
});
