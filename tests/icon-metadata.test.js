import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { validateRuntimeConfig } from "../src/config.js";
import { ICON_DATA_URI, ICON_PNG_BASE64 } from "../src/icon.js";
import { handleRequest } from "../src/index.js";
import {
  authorizationServerMetadata,
  normalizeLogoUri,
  protectedResourceMetadata,
  signBlob,
} from "../src/oauth.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_READINESS_SCRIPT = path.join(REPO_ROOT, "scripts", "check-readiness.mjs");

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const BASE_ENV = {
  WORKSPACE_DIR: "/data/home/workspaces/project-a",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  OAUTH_SIGNING_KEY: "test-signing-key-placeholder",
  MCP_OAUTH_PASSWORD_HASH:
    "pbkdf2_sha256:10000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  INSTABOX_API_KEY: "ibk_test_placeholder",
  INSTABOX_MACHINE_ID: "m_test",
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseAndValidatePng(buf) {
  assert.ok(buf.length >= 33, "PNG buffer too small");
  assert.deepEqual(buf.subarray(0, 8), PNG_MAGIC, "PNG magic signature mismatch");

  let pos = 8;
  const chunks = [];
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;

  while (pos < buf.length) {
    assert.ok(pos + 12 <= buf.length, "truncated PNG chunk header");
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    assert.ok(pos + 12 + len <= buf.length, `truncated PNG chunk ${type}`);
    const typeAndData = buf.subarray(pos + 4, pos + 8 + len);
    const expectedCrc = buf.readUInt32BE(pos + 8 + len);
    const actualCrc = crc32(typeAndData) >>> 0;
    assert.equal(actualCrc, expectedCrc, `CRC32 mismatch for PNG chunk ${type}`);
    chunks.push(type);
    if (type === "IHDR") {
      assert.equal(len, 13, "IHDR chunk must be 13 bytes");
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
      bitDepth = buf[pos + 16];
      colorType = buf[pos + 17];
    }
    pos += 12 + len;
  }

  assert.equal(pos, buf.length, "trailing bytes after IEND");
  assert.equal(chunks[0], "IHDR");
  assert.equal(chunks[chunks.length - 1], "IEND");
  return { width, height, bitDepth, colorType, chunks, byteLength: buf.length };
}

async function tokenFor(env, workspace, resource) {
  return signBlob(env, {
    typ: "access",
    scope: "mcp",
    workspace,
    resource,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
}

async function mcpPost(url, env, token, payload) {
  return handleRequest(new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  }), env);
}

test("embedded PNG assets are valid and match their advertised sizes and MIME types", () => {
  const fullPng = parseAndValidatePng(Buffer.from(ICON_PNG_BASE64, "base64"));
  assert.equal(fullPng.width, 256);
  assert.equal(fullPng.height, 256);
  assert.equal(fullPng.bitDepth, 8);
  assert.equal(fullPng.colorType, 6, "256x256 icon should be RGBA");

  assert.ok(ICON_DATA_URI.startsWith("data:image/png;base64,"));
  const inlinePng = parseAndValidatePng(
    Buffer.from(ICON_DATA_URI.slice("data:image/png;base64,".length), "base64"),
  );
  assert.equal(inlinePng.width, 64);
  assert.equal(inlinePng.height, 64);
  assert.equal(inlinePng.bitDepth, 8);
  assert.ok(inlinePng.chunks.includes("tRNS") || inlinePng.colorType === 6, "64x64 icon keeps transparency");
});

test("icon endpoints and homepage serve valid headers, HEAD responses, and 405 on unsupported methods in path and host modes", async () => {
  const expectedLen = Buffer.from(ICON_PNG_BASE64, "base64").byteLength;
  const hosts = ["https://workbench.example.com", "https://project-a.example.com"];

  for (const origin of hosts) {
    for (const route of ["/icon.png", "/favicon.png", "/favicon.ico"]) {
      const getRes = await handleRequest(new Request(`${origin}${route}`, { method: "GET" }), BASE_ENV);
      assert.equal(getRes.status, 200, `${origin}${route} GET`);
      assert.equal(getRes.headers.get("content-type"), "image/png");
      assert.equal(getRes.headers.get("content-length"), String(expectedLen));
      assert.equal(getRes.headers.get("cache-control"), "public, max-age=86400");
      assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
      const bytes = Buffer.from(await getRes.arrayBuffer());
      assert.equal(bytes.byteLength, expectedLen);
      assert.equal(parseAndValidatePng(bytes).width, 256);

      const headRes = await handleRequest(new Request(`${origin}${route}`, { method: "HEAD" }), BASE_ENV);
      assert.equal(headRes.status, 200, `${origin}${route} HEAD`);
      assert.equal(headRes.headers.get("content-type"), "image/png");
      assert.equal(headRes.headers.get("content-length"), String(expectedLen));
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      const postRes = await handleRequest(new Request(`${origin}${route}`, { method: "POST" }), BASE_ENV);
      assert.equal(postRes.status, 405, `${origin}${route} POST`);
      assert.equal(postRes.headers.get("allow"), "GET, HEAD");
    }

    const rootGet = await handleRequest(new Request(`${origin}/`, { method: "GET" }), BASE_ENV);
    assert.equal(rootGet.status, 200, `${origin}/ GET`);
    assert.match(rootGet.headers.get("content-type") || "", /^text\/html/);
    const html = await rootGet.text();
    assert.match(html, /<link rel="icon" type="image\/png" sizes="256x256" href="\/icon\.png">/);
    assert.match(html, /<link rel="shortcut icon" href="\/favicon\.ico">/);

    const rootHead = await handleRequest(new Request(`${origin}/`, { method: "HEAD" }), BASE_ENV);
    assert.equal(rootHead.status, 200, `${origin}/ HEAD`);
    assert.equal((await rootHead.text()).length, 0);

    const rootPost = await handleRequest(new Request(`${origin}/`, { method: "POST" }), BASE_ENV);
    assert.equal(rootPost.status, 405, `${origin}/ POST`);
    assert.equal(rootPost.headers.get("allow"), "GET, HEAD");
  }
});

test("OAUTH_LOGO_URI overrides OAuth metadata logo_uri in both path and host modes while preserving s2/favicons default", async () => {
  const customLogo = "https://storage.googleapis.com/example-bucket/workbench-icon.png";
  const customEnv = { ...BASE_ENV, OAUTH_LOGO_URI: `  ${customLogo}  ` };

  // Default behavior when unset or whitespace-only.
  for (const unsetEnv of [BASE_ENV, { ...BASE_ENV, OAUTH_LOGO_URI: "   " }]) {
    const authPath = await (await handleRequest(
      new Request("https://workbench.example.com/.well-known/oauth-authorization-server"),
      unsetEnv,
    )).json();
    assert.equal(authPath.logo_uri, "https://www.google.com/s2/favicons?domain=workbench.example.com&sz=128");

    const resHost = await (await handleRequest(
      new Request("https://project-a.example.com/.well-known/oauth-protected-resource/mcp"),
      unsetEnv,
    )).json();
    assert.equal(resHost.logo_uri, "https://www.google.com/s2/favicons?domain=project-a.example.com&sz=128");
  }

  // Configured override applies across authorization-server and protected-resource
  // metadata in both path mode and host (subdomain) mode.
  const endpoints = [
    "https://workbench.example.com/.well-known/oauth-authorization-server",
    "https://workbench.example.com/.well-known/oauth-protected-resource/mcp/project-a",
    "https://project-a.example.com/.well-known/oauth-authorization-server",
    "https://project-a.example.com/.well-known/oauth-protected-resource/mcp",
  ];
  for (const endpoint of endpoints) {
    const res = await handleRequest(new Request(endpoint), customEnv);
    assert.equal(res.status, 200, endpoint);
    const body = await res.json();
    assert.equal(body.logo_uri, customLogo, endpoint);
  }

  // Direct helper callers without env remain backward compatible.
  assert.equal(
    authorizationServerMetadata("https://workbench.example.com").logo_uri,
    "https://www.google.com/s2/favicons?domain=workbench.example.com&sz=128",
  );
  assert.equal(
    protectedResourceMetadata("https://workbench.example.com", null).logo_uri,
    "https://www.google.com/s2/favicons?domain=workbench.example.com&sz=128",
  );
});

test("invalid OAUTH_LOGO_URI fails closed across validator, readiness, OAuth metadata, and offline CLI without leaking values", async () => {
  const canary = "https://user:secret-canary@icon.example.test/private.png";
  const invalidValues = [
    123,
    "not-a-url",
    "http://storage.googleapis.com/example-bucket/icon.png",
    "data:image/png;base64,AAAA",
    "javascript:alert(1)",
    canary,
    "https://storage.googleapis.com/example-bucket/icon.png\n",
    "\t",
  ];

  for (const bad of invalidValues) {
    assert.throws(() => normalizeLogoUri(bad), /invalid OAUTH_LOGO_URI/, String(bad));

    const badEnv = { ...BASE_ENV, OAUTH_LOGO_URI: bad };
    const status = await validateRuntimeConfig(badEnv);
    assert.equal(status.ready, false, `validateRuntimeConfig should reject ${String(bad)}`);

    const readyRes = await handleRequest(new Request("https://workbench.example.com/readyz"), badEnv);
    assert.equal(readyRes.status, 503);
    const readyText = await readyRes.text();
    assert.equal(readyText, '{"ready":false}');
    assert.ok(!readyText.includes("secret-canary"));

    const metaRes = await handleRequest(
      new Request("https://workbench.example.com/.well-known/oauth-authorization-server"),
      badEnv,
    );
    assert.equal(metaRes.status, 500);
    const metaText = await metaRes.text();
    assert.equal(metaText, '{"error":"server_error"}');
    assert.ok(!metaText.includes("secret-canary"));
  }

  // Offline readiness CLI reports OAUTH_LOGO_URI without echoing the secret canary.
  const cli = spawnSync(process.execPath, [CHECK_READINESS_SCRIPT], {
    input: JSON.stringify({ ...BASE_ENV, OAUTH_LOGO_URI: canary }),
    encoding: "utf8",
  });
  assert.equal(cli.status, 1);
  assert.ok(!cli.stdout.includes("secret-canary"));
  assert.ok(!cli.stderr.includes("secret-canary"));
  assert.deepEqual(JSON.parse(cli.stdout), [{ field: "OAUTH_LOGO_URI", category: "invalid" }]);
});

test("MCP initialize negotiates 2025-11-25 and preserves 2025-03-26 with matching 64x64 data-URI icons in path and host modes", async () => {
  const customEnv = {
    ...BASE_ENV,
    OAUTH_LOGO_URI: "https://storage.googleapis.com/example-bucket/workbench-icon.png",
  };
  const targets = [
    { label: "path", url: "https://workbench.example.com/mcp/project-a" },
    { label: "host", url: "https://project-a.example.com/mcp" },
  ];

  for (const { label, url } of targets) {
    const token = await tokenFor(customEnv, "project-a", url);

    for (const protocolVersion of ["2025-11-25", "2025-03-26"]) {
      const initRes = await mcpPost(url, customEnv, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion },
      });
      assert.equal(initRes.status, 200, `${label} initialize ${protocolVersion}`);
      const init = await initRes.json();
      assert.equal(init.result.protocolVersion, protocolVersion);
      assert.deepEqual(init.result.serverInfo.icons, [
        { src: ICON_DATA_URI, mimeType: "image/png", sizes: ["64x64"] },
      ]);
    }

    const listRes = await mcpPost(url, customEnv, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    assert.equal(listRes.status, 200, `${label} tools/list`);
    const listed = await listRes.json();
    assert.ok(listed.result.tools.length > 0);
    for (const tool of listed.result.tools) {
      assert.deepEqual(tool.icons, [
        { src: ICON_DATA_URI, mimeType: "image/png", sizes: ["64x64"] },
      ], `${label} tool ${tool.name} icon`);
    }

    const pingRes = await mcpPost(url, customEnv, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "ping",
    });
    assert.equal(pingRes.status, 200, `${label} ping`);
    assert.deepEqual((await pingRes.json()).result, {});
  }
});
