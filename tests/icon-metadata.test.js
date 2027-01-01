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

async function tokenFor(env, typ, workspace, resource) {
  return signBlob(env, {
    typ,
    scope: "mcp",
    workspace,
    resource,
    jti: `pre-upgrade-${typ}`,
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

test("normalizeLogoUri enforces query-free public HTTPS syntax, rejects control characters and malformed authorities, and preserves versioned paths, path @, and IPv6", () => {
  for (const unset of [undefined, null, "", "   "]) {
    assert.equal(normalizeLogoUri(unset), null, String(unset));
  }

  const validCases = [
    [
      "https://storage.googleapis.com/example-bucket/v1/workbench-icon.png",
      "https://storage.googleapis.com/example-bucket/v1/workbench-icon.png",
    ],
    [
      "  HTTPS://STORAGE.GOOGLEAPIS.COM/example-bucket/v2/@team/icon@2x.png  ",
      "https://storage.googleapis.com/example-bucket/v2/@team/icon@2x.png",
    ],
    [
      "https://cdn.example.com:8443/@org/workbench@2x.png",
      "https://cdn.example.com:8443/@org/workbench@2x.png",
    ],
    [
      "https://[2001:db8::1]/v1/icon.png",
      "https://[2001:db8::1]/v1/icon.png",
    ],
    [
      "https://[2001:db8::1]:8443/@team/icon@2x.png",
      "https://[2001:db8::1]:8443/@team/icon@2x.png",
    ],
  ];
  for (const [input, expected] of validCases) {
    assert.equal(normalizeLogoUri(input), expected, input);
  }

  const invalidCases = [
    123,
    {},
    "not-a-url",
    "http://storage.googleapis.com/example-bucket/icon.png",
    "data:image/png;base64,AAAA",
    "javascript:alert(1)",
    "https:storage.googleapis.com/example-bucket/icon.png",
    "https:/storage.googleapis.com/example-bucket/icon.png",
    "https:///storage.googleapis.com/example-bucket/icon.png",
    "https:////storage.googleapis.com/example-bucket/icon.png",
    "https://?query=only",
    "https://#frag",
    "https://storage.googleapis.com/example-bucket/icon.png?",
    "https://storage.googleapis.com/example-bucket/icon.png?v=1",
    "https://storage.googleapis.com/example-bucket/icon.png?token=secret-query-canary",
    "https://storage.googleapis.com/example-bucket/icon.png?X-Goog-Signature=secret-query-canary&X-Goog-Expires=3600",
    "https://storage.googleapis.com/example-bucket/icon.png#",
    "https://storage.googleapis.com/example-bucket/icon.png#frag",
    "https:\\\\storage.googleapis.com/example-bucket/icon.png",
    "https://storage.googleapis.com\\evil.example/icon.png",
    "https://storage.googleapis.com/example\\icon.png",
    "https://@storage.googleapis.com/example-bucket/icon.png",
    "https://user@storage.googleapis.com/example-bucket/icon.png",
    "https://user:pass@storage.googleapis.com/example-bucket/icon.png",
    "https://storage.googleapis.com:/example-bucket/icon.png",
    "https://storage.googleapis.com:0/example-bucket/icon.png",
    "https://storage.googleapis.com:0443/example-bucket/icon.png",
    "https://storage.googleapis.com:99999/example-bucket/icon.png",
    "https://:443/example-bucket/icon.png",
    "https://.example.com/icon.png",
    "https://example..com/icon.png",
    "https://example.com./icon.png",
    "https://-example.com/icon.png",
    "https://2130706433/icon.png",
    "https://0x7f.0.0.1/icon.png",
    "https://[2001:db8::1]:/icon.png",
    "https://[2001:db8::1]extra/icon.png",
    "https://storage.googleapis.com /icon.png",
    "https://storage.googleapis.com/my icon.png",
    "\u00a0https://storage.googleapis.com/example-bucket/icon.png",
    "\u00a0",
    "\nhttps://storage.googleapis.com/example-bucket/icon.png",
    "https://storage.googleapis.com/example-bucket/icon.png\n",
    "https://storage.googleapis.com/example-bucket/icon\0.png",
    "https://storage.googleapis.com/example-bucket/icon\x7f.png",
    "https://storage.googleapis.com/example-bucket/icon\u0085.png",
    "https://storage.googleapis.com/example-bucket/icon\u009f.png",
    "\n",
    "\r\n",
    "\t",
    " \t ",
    "\u0085",
  ];
  for (const bad of invalidCases) {
    assert.throws(() => normalizeLogoUri(bad), /invalid OAUTH_LOGO_URI/, JSON.stringify(bad));
  }
});

test("OAUTH_LOGO_URI overrides OAuth metadata logo_uri in both path and host modes while preserving s2/favicons default", async () => {
  const customLogo = "https://storage.googleapis.com/example-bucket/v2/@team/workbench-icon@2x.png";
  const customEnv = { ...BASE_ENV, OAUTH_LOGO_URI: `  ${customLogo}  ` };

  for (const unsetEnv of [BASE_ENV, { ...BASE_ENV, OAUTH_LOGO_URI: "" }, { ...BASE_ENV, OAUTH_LOGO_URI: "   " }]) {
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

test("rejected OAUTH_LOGO_URI (including query-string, userinfo, and control-char values) omits logo_uri and is flagged offline without leaking values or breaking readiness and pre-upgrade sessions", async () => {
  const pathMcpUrl = "https://workbench.example.com/mcp/project-a";
  const hostMcpUrl = "https://project-a.example.com/mcp";

  // Mint pre-upgrade access and refresh tokens before introducing rejected overrides.
  const preAccessPath = await tokenFor(BASE_ENV, "access", "project-a", pathMcpUrl);
  const preRefreshPath = await tokenFor(BASE_ENV, "refresh", "project-a", pathMcpUrl);
  const preAccessHost = await tokenFor(BASE_ENV, "access", "project-a", hostMcpUrl);

  const userinfoCanary = "https://user:secret-userinfo-canary@icon.example.test/private.png";
  const queryCanary = "https://storage.googleapis.com/example-bucket/workbench-icon.png?X-Goog-Signature=secret-query-canary";
  const controlCanary = "https://storage.googleapis.com/example-bucket/secret-control-canary\u0085.png";
  const canaries = ["secret-userinfo-canary", "secret-query-canary", "secret-control-canary"];

  const badCases = [
    [userinfoCanary, "invalid"],
    [queryCanary, "invalid"],
    ["https://storage.googleapis.com/example-bucket/workbench-icon.png?v=1", "invalid"],
    ["https://storage.googleapis.com/example-bucket/workbench-icon.png?", "invalid"],
    [controlCanary, "invalid"],
    ["https:///storage.googleapis.com/icon.png", "invalid"],
    ["https://@storage.googleapis.com/icon.png", "invalid"],
    ["https://storage.googleapis.com\\evil.example/icon.png", "invalid"],
    ["http://storage.googleapis.com/icon.png", "invalid"],
    ["\t", "invalid"],
    ["\u00a0", "invalid"],
    [123, "invalid_type"],
  ];

  for (const [bad, expectedCategory] of badCases) {
    assert.throws(() => normalizeLogoUri(bad), /invalid OAUTH_LOGO_URI/, JSON.stringify(bad));

    const badEnv = { ...BASE_ENV, OAUTH_LOGO_URI: bad };

    // Runtime readiness remains available (does not take down existing traffic).
    const status = await validateRuntimeConfig(badEnv);
    assert.equal(status.ready, true, `validateRuntimeConfig should stay ready for ${JSON.stringify(bad)}`);
    const readyRes = await handleRequest(new Request("https://workbench.example.com/readyz"), badEnv);
    assert.equal(readyRes.status, 200);
    assert.equal(await readyRes.text(), '{"ready":true}');

    // Both discovery documents stay 200 and omit logo_uri without leaking any canary.
    const discoveryUrls = [
      "https://workbench.example.com/.well-known/oauth-authorization-server",
      "https://workbench.example.com/.well-known/oauth-protected-resource/mcp/project-a",
      "https://project-a.example.com/.well-known/oauth-authorization-server",
      "https://project-a.example.com/.well-known/oauth-protected-resource/mcp",
    ];
    for (const url of discoveryUrls) {
      const res = await handleRequest(new Request(url), badEnv);
      assert.equal(res.status, 200, `${url} with rejected OAUTH_LOGO_URI`);
      const text = await res.text();
      for (const marker of canaries) {
        assert.ok(!text.includes(marker), `${url} must not leak ${marker}`);
      }
      const parsed = JSON.parse(text);
      assert.equal(Object.hasOwn(parsed, "logo_uri"), false, `${url} must omit logo_uri on rejected override`);
    }

    // Offline readiness CLI flags OAUTH_LOGO_URI specifically without printing values.
    const cli = spawnSync(process.execPath, [CHECK_READINESS_SCRIPT], {
      input: JSON.stringify(badEnv),
      encoding: "utf8",
    });
    assert.equal(cli.status, 1, `check-readiness should flag ${JSON.stringify(bad)}`);
    for (const marker of canaries) {
      assert.ok(!cli.stdout.includes(marker), `check-readiness stdout must not leak ${marker}`);
      assert.ok(!cli.stderr.includes(marker), `check-readiness stderr must not leak ${marker}`);
    }
    assert.deepEqual(JSON.parse(cli.stdout), [{ field: "OAUTH_LOGO_URI", category: expectedCategory }]);
  }

  // Existing pre-upgrade refresh and access tokens continue working under rejected overrides
  // (including a signed query-string URL and a userinfo URL).
  for (const rejectedOverride of [queryCanary, userinfoCanary]) {
    const degradedEnv = { ...BASE_ENV, OAUTH_LOGO_URI: rejectedOverride };
    const refreshForm = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: preRefreshPath,
    });
    const refreshRes = await handleRequest(new Request("https://workbench.example.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: refreshForm,
    }), degradedEnv);
    assert.equal(refreshRes.status, 200);
    const refreshed = await refreshRes.json();
    assert.ok(typeof refreshed.access_token === "string" && refreshed.access_token.length > 0);
    assert.ok(typeof refreshed.refresh_token === "string" && refreshed.refresh_token.length > 0);

    for (const [label, url, token] of [
      ["path pre-upgrade", pathMcpUrl, preAccessPath],
      ["path refreshed", pathMcpUrl, refreshed.access_token],
      ["host pre-upgrade", hostMcpUrl, preAccessHost],
    ]) {
      const initRes = await mcpPost(url, degradedEnv, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      });
      assert.equal(initRes.status, 200, `${label} initialize`);
      const init = await initRes.json();
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.deepEqual(init.result.serverInfo.icons, [
        { src: ICON_DATA_URI, mimeType: "image/png", sizes: ["64x64"] },
      ]);

      const listRes = await mcpPost(url, degradedEnv, token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      assert.equal(listRes.status, 200, `${label} tools/list`);
      assert.ok((await listRes.json()).result.tools.length > 0);

      const pingRes = await mcpPost(url, degradedEnv, token, {
        jsonrpc: "2.0",
        id: 3,
        method: "ping",
      });
      assert.equal(pingRes.status, 200, `${label} ping`);
      assert.deepEqual((await pingRes.json()).result, {});
    }
  }

  // Existing auth/backend failures are still enforced even with a rejected OAUTH_LOGO_URI.
  const brokenBackendEnv = { ...BASE_ENV, OAUTH_LOGO_URI: queryCanary, INSTABOX_API_KEY: "" };
  assert.equal((await validateRuntimeConfig(brokenBackendEnv)).ready, false);
  const brokenCli = spawnSync(process.execPath, [CHECK_READINESS_SCRIPT], {
    input: JSON.stringify(brokenBackendEnv),
    encoding: "utf8",
  });
  assert.equal(brokenCli.status, 1);
  assert.ok(!brokenCli.stdout.includes("secret-query-canary"));
  assert.deepEqual(JSON.parse(brokenCli.stdout), [
    { field: "OAUTH_LOGO_URI", category: "invalid" },
    { field: "INSTABOX_API_KEY", category: "missing" },
  ]);
});

test("MCP initialize preserves existing supported protocol versions and returns matching 64x64 data-URI icons in path and host modes", async () => {
  const customEnv = {
    ...BASE_ENV,
    OAUTH_LOGO_URI: "https://storage.googleapis.com/example-bucket/v1/workbench-icon.png",
  };
  const targets = [
    { label: "path", url: "https://workbench.example.com/mcp/project-a" },
    { label: "host", url: "https://project-a.example.com/mcp" },
  ];

  for (const { label, url } of targets) {
    const token = await tokenFor(customEnv, "access", "project-a", url);

    for (const [requested, expected] of [
      ["2025-06-18", "2025-06-18"],
      ["2025-03-26", "2025-03-26"],
      ["2024-11-05", "2024-11-05"],
      ["2025-11-25", "2025-06-18"],
      ["2099-01-01", "2025-06-18"],
    ]) {
      const initRes = await mcpPost(url, customEnv, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: requested },
      });
      assert.equal(initRes.status, 200, `${label} initialize ${requested}`);
      const init = await initRes.json();
      assert.equal(init.result.protocolVersion, expected);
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
  }
});
