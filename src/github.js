// GitHub App auth: RS256 JWT (WebCrypto) -> installation access token.
// The private key only ever lives in the Worker secret
// env.GITHUB_APP_PRIVATE_KEY; installation tokens are cached in memory
// until shortly before expiry and never written anywhere.

import { CONTROL_CHAR_RE, base64UrlEncode } from "./util.js";

// Fallback repo for callers that do not pass owner/repo explicitly.
// Real deployments pass the workspace repo from src/workspaces.js.
export const REPO_OWNER = "example-owner";
export const REPO_NAME = "project-a";

const ALLOWED_PRIVATE_KEY_LABELS = new Set(["RSA PRIVATE KEY", "PRIVATE KEY"]);
const GITHUB_APP_ID_RE = /^(?:[1-9]\d*|Iv\d+(?:\.[0-9a-fA-F]{16}|[A-Za-z]{2}[A-Za-z0-9]{10,}))$/;

// Validate GITHUB_APP_ID (positive numeric App ID or GitHub App Client ID such as Iv1.* / Iv23li*).
export function normalizeGitHubAppId(raw) {
  if (raw === undefined || raw === null) {
    throw new Error("GITHUB_APP_ID secret is not set");
  }
  if (typeof raw !== "string") {
    throw new Error("invalid GITHUB_APP_ID: must be a string");
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error("invalid GITHUB_APP_ID: contains control characters");
  }
  if (raw.trim() === "") {
    throw new Error("GITHUB_APP_ID secret is not set");
  }
  if (!GITHUB_APP_ID_RE.test(raw)) {
    throw new Error(
      "invalid GITHUB_APP_ID: must be a positive numeric GitHub App ID or Client ID (Iv1.* / Iv23li*)",
    );
  }
  return raw;
}

// Validate optional GITHUB_INSTALLATION_ID (blank/unset falls back to auto-discovery).
export function normalizeGitHubInstallationId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error("invalid GITHUB_INSTALLATION_ID: expected a positive numeric ID");
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error("invalid GITHUB_INSTALLATION_ID: contains control characters");
  }
  if (raw.trim() === "") return null;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error("invalid GITHUB_INSTALLATION_ID: expected a positive numeric ID");
  }
  return raw;
}

// GitHub issues App private keys as PKCS#1 PEM ("BEGIN RSA PRIVATE KEY"),
// but WebCrypto importKey only accepts PKCS#8. Wrap PKCS#1 DER in the
// PKCS#8 envelope: SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption,
// NULL }, OCTET STRING <pkcs1> }.
function derLength(len) {
  if (len < 128) return [len];
  const bytes = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return [0x80 | bytes.length, ...bytes];
}

export function pkcs1DerToPkcs8(pkcs1Der) {
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const version = [0x02, 0x01, 0x00];
  const octetString = [0x04, ...derLength(pkcs1Der.length), ...pkcs1Der];
  const body = [...version, ...algId, ...octetString];
  return new Uint8Array([0x30, ...derLength(body.length), ...body]);
}

export function pemToPkcs8Der(pem) {
  if (typeof pem !== "string") {
    throw new Error("GITHUB_APP_PRIVATE_KEY is empty or not a PEM");
  }
  // Secrets pasted via CLI sometimes arrive with literal "\n" escapes.
  let normalized = pem.replace(/\\n/g, "\n").trim();
  if (!normalized) {
    throw new Error("GITHUB_APP_PRIVATE_KEY is empty or not a PEM");
  }
  // cf CLI arg parsing chokes on multi-line --text values, so the owner may
  // paste the whole PEM base64-encoded as one line; unwrap that here.
  if (!normalized.includes("-----BEGIN ")) {
    try {
      const decoded = atob(normalized.replace(/\s+/g, ""));
      if (decoded.includes("-----BEGIN ")) {
        normalized = decoded.replace(/\\n/g, "\n").trim();
      }
    } catch { /* not base64; fall through to the PEM path and its error */ }
  }
  const match = /^-----BEGIN ([A-Z0-9 ]+)-----\s*([\s\S]*?)\s*-----END ([A-Z0-9 ]+)-----$/.exec(normalized);
  if (!match) {
    throw new Error("GITHUB_APP_PRIVATE_KEY is empty or not a PEM");
  }
  const [, beginLabel, body, endLabel] = match;
  if (beginLabel !== endLabel) {
    throw new Error("GITHUB_APP_PRIVATE_KEY has mismatched PEM labels");
  }
  if (!ALLOWED_PRIVATE_KEY_LABELS.has(beginLabel)) {
    throw new Error(`GITHUB_APP_PRIVATE_KEY has unsupported PEM label: ${beginLabel}`);
  }
  const b64 = body.replace(/\s+/g, "");
  if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64) || b64.length % 4 === 1) {
    throw new Error("GITHUB_APP_PRIVATE_KEY is empty or not a PEM");
  }
  let bin;
  try {
    bin = atob(b64);
  } catch {
    throw new Error("GITHUB_APP_PRIVATE_KEY is empty or not a PEM");
  }
  if (!bin.length) throw new Error("GITHUB_APP_PRIVATE_KEY is empty or not a PEM");
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return beginLabel === "RSA PRIVATE KEY" ? pkcs1DerToPkcs8(der) : der;
}

// Local WebCrypto RSA signing-key import shared by readiness checks and JWT signing.
export async function importGitHubAppPrivateKey(pem) {
  if (typeof pem !== "string" || !pem.trim()) {
    throw new Error("GITHUB_APP_PRIVATE_KEY secret is not set");
  }
  return crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8Der(pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function signAppJwt(env, nowSeconds = Math.floor(Date.now() / 1000)) {
  const appId = normalizeGitHubAppId(env?.GITHUB_APP_ID);
  const key = await importGitHubAppPrivateKey(env?.GITHUB_APP_PRIVATE_KEY);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(JSON.stringify({
    iat: nowSeconds - 60, // clock-skew allowance, per GitHub docs
    exp: nowSeconds + 540, // 9 minutes, under GitHub's 10-minute cap
    iss: appId,
  }));
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

// In-memory cache only; a Worker isolate restart simply re-mints.
let cachedToken = null; // {token, expiresAtMs}

export function _resetTokenCacheForTests() {
  cachedToken = null;
}

export async function getInstallationToken(env, deps = {}, owner = REPO_OWNER) {
  const fetchImpl = deps.fetchImpl || fetch.bind(globalThis);
  const now = deps.nowMs ?? Date.now();
  if (cachedToken && cachedToken.expiresAtMs - now > 5 * 60 * 1000) {
    return cachedToken.token;
  }
  const configuredInstallationId = normalizeGitHubInstallationId(env?.GITHUB_INSTALLATION_ID);
  const jwt = await signAppJwt(env, Math.floor(now / 1000));
  const headers = {
    Authorization: `Bearer ${jwt}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "workbench-mcp",
  };
  async function exchange(installationId) {
    return fetchImpl(
      `https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      { method: "POST", headers },
    );
  }
  let res = configuredInstallationId ? await exchange(configuredInstallationId) : null;
  if (!res || res.status === 404) {
    // Configured installation id may be wrong (e.g. App ID pasted instead).
    // Discover the real installation(s) for this App JWT and retry with the
    // one on the repo owner's account.
    const listRes = await fetchImpl("https://api.github.com/app/installations?per_page=100", { headers });
    if (!listRes.ok) {
      const text = await listRes.text().catch(() => "");
      throw new Error(`GitHub list installations -> ${listRes.status}: ${text.slice(0, 300)} (check GITHUB_APP_ID / private key pair)`);
    }
    const installations = await listRes.json();
    const match =
      installations.find((i) => i.account && i.account.login === owner) ||
      (installations.length === 1 ? installations[0] : null);
    if (!match) {
      const seen = installations.map((i) => `${i.id}@${i.account?.login}`).join(", ") || "none";
      throw new Error(`GitHub App has no installation on ${owner} (found: ${seen}); install your GitHub App on the repo first`);
    }
    res = await exchange(match.id);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub installation token exchange -> ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  cachedToken = { token: data.token, expiresAtMs: Date.parse(data.expires_at) };
  return data.token;
}

export async function createPullRequest(env, { title, body, head, base, owner = REPO_OWNER, repo = REPO_NAME }, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch.bind(globalThis);
  const token = await getInstallationToken(env, deps, owner);
  const res = await fetchImpl(
    `https://api.github.com/repos/${owner}/${repo}/pulls`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "workbench-mcp",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title, body: body || "", head, base }),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`GitHub create PR -> ${res.status}: ${data.message || JSON.stringify(data).slice(0, 300)}`);
  }
  return { number: data.number, url: data.html_url, head, base };
}
