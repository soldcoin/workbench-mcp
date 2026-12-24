import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { signAppJwt, getInstallationToken, _resetTokenCacheForTests } from "../src/github.js";
import { base64UrlDecodeToString, base64UrlDecodeToBytes } from "../src/util.js";

// Throwaway test keypair generated in-process; not a real credential.
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }); // GitHub's format
const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" });

test("signAppJwt produces a verifiable RS256 JWT from a PKCS#1 PEM (GitHub format)", async () => {
  const jwt = await signAppJwt({ GITHUB_APP_ID: "123456", GITHUB_APP_PRIVATE_KEY: pkcs1Pem }, 1_700_000_000);
  const [header, payload, signature] = jwt.split(".");
  assert.deepEqual(JSON.parse(base64UrlDecodeToString(header)), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(base64UrlDecodeToString(payload));
  assert.equal(claims.iss, "123456");
  assert.equal(claims.iat, 1_700_000_000 - 60);
  assert.equal(claims.exp, 1_700_000_000 + 540);
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  assert.ok(verifier.verify(publicKey, Buffer.from(base64UrlDecodeToBytes(signature))));
});

test("signAppJwt also accepts PKCS#8 PEM and literal \\n escapes", async () => {
  const escaped = pkcs8Pem.replace(/\n/g, "\\n");
  const jwt = await signAppJwt({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: escaped }, 1_700_000_000);
  assert.equal(jwt.split(".").length, 3);
});

test("getInstallationToken exchanges JWT and caches until near expiry", async () => {
  _resetTokenCacheForTests();
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    assert.match(String(url), /\/app\/installations\/999\/access_tokens$/);
    assert.match(init.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    return new Response(
      JSON.stringify({ token: "ghs_test_placeholder", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    );
  };
  const env = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: pkcs1Pem, GITHUB_INSTALLATION_ID: "999" };
  assert.equal(await getInstallationToken(env, { fetchImpl }), "ghs_test_placeholder");
  assert.equal(await getInstallationToken(env, { fetchImpl }), "ghs_test_placeholder");
  assert.equal(calls, 1); // second call served from memory cache
  _resetTokenCacheForTests();
});
