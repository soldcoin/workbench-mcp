// Minimal single-user OAuth 2.1 authorization server, stateless edition.
//
// External shape: dynamic client registration, /oauth/authorize ->
// password approve page, PKCE S256 authorization code, 1h access token +
// 30d refresh token.
//
// A Worker has no disk, so instead of persisting hashed clients/codes/
// tokens in a file, every
// artifact (client_id, pending txn, code, access/refresh token) is an
// HMAC-SHA256-signed blob keyed by env.OAUTH_SIGNING_KEY. Consequences,
// spelled out in README: no revocation list (rotate OAUTH_SIGNING_KEY to
// revoke everything), refresh tokens are not rotated-on-use tracked, and
// approve-page password attempts are not rate-limited across isolates.
//
// Admin password check uses env.MCP_OAUTH_PASSWORD_HASH in the format
// "pbkdf2_sha256:<iterations>:<salt_b64>:<hash_b64>" with 1000..50000
// iterations, at least 16 bytes of salt, and a 32-byte SHA-256 verifier.

import {
  CONTROL_CHAR_RE,
  base64UrlEncode,
  base64UrlDecodeToBytes,
  base64UrlDecodeToString,
  escapeHtml,
  randomToken,
} from "./util.js";
import { SERVICE_NAME, workspaceIdFromResource, getWorkspace } from "./workspaces.js";

export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 30 * 24 * 3600;
export const CODE_TTL = 300;
const TXN_TTL = 600;
export const SCOPE = "mcp";

export const PASSWORD_HASH_MIN_ITERATIONS = 1000;
export const PASSWORD_HASH_MAX_ITERATIONS = 50000;
export const PASSWORD_HASH_MIN_SALT_BYTES = 16;
export const PASSWORD_HASH_BYTES = 32;

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const LOGO_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LOGO_HOST_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const LOGO_IPV6_AUTHORITY_RE = /^\[[0-9a-fA-F:.]+\](?::[1-9]\d{0,4})?$/;
const LOGO_PORT_RE = /^[1-9]\d{0,4}$/;

function decodeStrictBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) {
    return null;
  }
  if (!STRICT_BASE64_RE.test(value)) {
    return null;
  }
  let bin;
  try {
    bin = atob(value);
  } catch {
    return null;
  }
  // Reject non-canonical trailing bits (e.g. "AB==" whose discarded bits decode to "AA==").
  if (btoa(bin) !== value) {
    return null;
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Local WebCrypto HMAC signing-key import shared by readiness checks and OAuth
// blob signing/verification. Raw bytes are preserved unchanged so existing
// signing keys and issued tokens remain backward compatible.
export async function importOAuthSigningKey(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("OAUTH_SIGNING_KEY secret is not set");
  }
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(raw),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function hmacKey(env) {
  return importOAuthSigningKey(env?.OAUTH_SIGNING_KEY);
}

// Signed blob: base64url(JSON payload incl. typ/exp) + "." + base64url(HMAC)
export async function signBlob(env, payload) {
  const body = base64UrlEncode(JSON.stringify(payload));
  const key = await hmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyBlob(env, blob, expectedType, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof blob !== "string") return null;
  const [body, sig, ...rest] = blob.split(".");
  if (!body || !sig || rest.length > 0) return null;
  const key = await hmacKey(env);
  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", key, base64UrlDecodeToBytes(sig), new TextEncoder().encode(body));
  } catch { return null; }
  if (!ok) return null;
  let payload;
  try { payload = JSON.parse(base64UrlDecodeToString(body)); } catch { return null; }
  if (payload.typ !== expectedType) return null;
  if (payload.exp && payload.exp < nowSeconds) return null;
  return payload;
}

// Strict validator shared by readiness checks and password verification.
// Throws a descriptive internal Error on any missing, malformed, truncated, or
// out-of-bounds password hash.
export function validatePasswordHash(stored) {
  if (typeof stored !== "string") {
    throw new Error("MCP_OAUTH_PASSWORD_HASH is missing");
  }
  if (CONTROL_CHAR_RE.test(stored)) {
    throw new Error("MCP_OAUTH_PASSWORD_HASH contains control characters");
  }
  const trimmed = stored.trim();
  if (!trimmed) {
    throw new Error("MCP_OAUTH_PASSWORD_HASH is missing");
  }
  const parts = trimmed.split(":");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") {
    throw new Error("MCP_OAUTH_PASSWORD_HASH must use pbkdf2_sha256:<iterations>:<salt_b64>:<hash_b64>");
  }
  if (!/^[1-9]\d*$/.test(parts[1])) {
    throw new Error("MCP_OAUTH_PASSWORD_HASH iterations must be a positive base-10 integer");
  }
  const iterations = Number(parts[1]);
  if (!Number.isSafeInteger(iterations) || iterations < PASSWORD_HASH_MIN_ITERATIONS) {
    throw new Error(
      `MCP_OAUTH_PASSWORD_HASH iterations must be at least ${PASSWORD_HASH_MIN_ITERATIONS} (recommended: 10000)`,
    );
  }
  // Workers free-plan CPU budget: 600k iterations blows it (error 1101 on
  // approve). Hashes for this Worker must use <=50000 iterations (10000 rec.).
  if (iterations > PASSWORD_HASH_MAX_ITERATIONS) {
    throw new Error("MCP_OAUTH_PASSWORD_HASH iterations too high for Worker CPU; regenerate with 10000");
  }
  const salt = decodeStrictBase64(parts[2]);
  if (!salt) {
    throw new Error("MCP_OAUTH_PASSWORD_HASH salt must be valid canonical padded Base64");
  }
  if (salt.length < PASSWORD_HASH_MIN_SALT_BYTES) {
    throw new Error(`MCP_OAUTH_PASSWORD_HASH salt must decode to at least ${PASSWORD_HASH_MIN_SALT_BYTES} bytes`);
  }
  const expected = decodeStrictBase64(parts[3]);
  if (!expected) {
    throw new Error("MCP_OAUTH_PASSWORD_HASH hash must be valid canonical padded Base64");
  }
  if (expected.length !== PASSWORD_HASH_BYTES) {
    throw new Error(
      `MCP_OAUTH_PASSWORD_HASH hash must decode to exactly ${PASSWORD_HASH_BYTES} bytes (PBKDF2-SHA256)`,
    );
  }
  return { iterations, salt, expected };
}

export function parsePasswordHash(stored) {
  try {
    return validatePasswordHash(stored);
  } catch {
    return null;
  }
}

export async function verifyPassword(env, password) {
  if (typeof password !== "string") return false;
  const parsed = parsePasswordHash(env?.MCP_OAUTH_PASSWORD_HASH);
  if (!parsed) return false;
  const { iterations, salt, expected } = parsed;
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    keyMaterial,
    PASSWORD_HASH_BYTES * 8,
  );
  const actual = new Uint8Array(bits);
  let diff = actual.length ^ expected.length;
  for (let i = 0; i < Math.min(actual.length, expected.length); i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function oauthError(error, description, status = 400) {
  return jsonResponse({ error, error_description: description }, status);
}

// Strict validator for the optional OAUTH_LOGO_URI override.
// Under this Worker's policy, OAUTH_LOGO_URI must be a stable, public,
// credential-free https:// URL with no query string or fragment (the entire
// URL is published verbatim in unauthenticated OAuth discovery metadata; use a
// versioned path for cache updates). Rejects ASCII C0/DEL and C1 control
// characters anywhere (including otherwise blank values), trims only leading
// and trailing ASCII spaces (treating space-only values as unset), and
// validates raw syntax before URL parsing so WHATWG URL normalization cannot
// silently repair missing slashes, empty authorities, bare "@" userinfo,
// backslashes, or non-canonical hosts.
// Returns null when unset/space-only, or a normalized https:// URL string.
export function normalizeLogoUri(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error("invalid OAUTH_LOGO_URI: expected an https:// URL string");
  }
  if (LOGO_CONTROL_CHAR_RE.test(raw)) {
    throw new Error("invalid OAUTH_LOGO_URI: contains control characters");
  }
  const trimmed = raw.replace(/^ +| +$/g, "");
  if (!trimmed) return null;
  if (!/^https:\/\//i.test(trimmed)) {
    throw new Error("invalid OAUTH_LOGO_URI: must start with https://");
  }
  if (/[\s\\]/.test(trimmed)) {
    throw new Error("invalid OAUTH_LOGO_URI: must not contain whitespace or backslashes");
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error("invalid OAUTH_LOGO_URI: must not include a query string or fragment");
  }

  const afterScheme = trimmed.slice("https://".length);
  const slashIdx = afterScheme.indexOf("/");
  const rawAuthority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (!rawAuthority) {
    throw new Error("invalid OAUTH_LOGO_URI: missing authority host");
  }
  if (rawAuthority.includes("@")) {
    throw new Error("invalid OAUTH_LOGO_URI: must not contain userinfo or embedded credentials");
  }

  const isIpv6 = rawAuthority.startsWith("[");
  let rawHost = null;
  if (isIpv6) {
    if (!LOGO_IPV6_AUTHORITY_RE.test(rawAuthority)) {
      throw new Error("invalid OAUTH_LOGO_URI: malformed IPv6 authority");
    }
  } else {
    if (rawAuthority.includes("[") || rawAuthority.includes("]")) {
      throw new Error("invalid OAUTH_LOGO_URI: malformed authority host");
    }
    const colonIdx = rawAuthority.indexOf(":");
    if (colonIdx !== -1) {
      if (rawAuthority.indexOf(":", colonIdx + 1) !== -1) {
        throw new Error("invalid OAUTH_LOGO_URI: malformed authority port");
      }
      rawHost = rawAuthority.slice(0, colonIdx);
      const rawPort = rawAuthority.slice(colonIdx + 1);
      if (!LOGO_PORT_RE.test(rawPort)) {
        throw new Error("invalid OAUTH_LOGO_URI: malformed authority port");
      }
    } else {
      rawHost = rawAuthority;
    }
    if (!LOGO_HOST_RE.test(rawHost)) {
      throw new Error("invalid OAUTH_LOGO_URI: malformed authority host");
    }
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("invalid OAUTH_LOGO_URI: expected a valid https:// URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("invalid OAUTH_LOGO_URI: must use https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("invalid OAUTH_LOGO_URI: must not contain userinfo or embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("invalid OAUTH_LOGO_URI: must not include a query string or fragment");
  }
  if (!parsed.hostname) {
    throw new Error("invalid OAUTH_LOGO_URI: missing authority host");
  }
  if (isIpv6) {
    if (!parsed.hostname.startsWith("[") || !parsed.hostname.endsWith("]")) {
      throw new Error("invalid OAUTH_LOGO_URI: malformed IPv6 authority");
    }
  } else if (parsed.hostname !== rawHost.toLowerCase()) {
    throw new Error("invalid OAUTH_LOGO_URI: authority host must be canonical");
  }

  return parsed.toString();
}

// Resolve optional logo_uri for OAuth discovery metadata (OpenID Federation
// §5.2.2). Under this Worker's policy, a valid OAUTH_LOGO_URI override is
// advertised verbatim; an unset/space-only override falls back to Google's
// s2/favicons proxy; and a malformed override omits logo_uri rather than
// failing discovery or disrupting OAuth/MCP traffic (caught locally by
// normalizeLogoUri() and scripts/check-readiness.mjs).
function resolveLogoUri(origin, env) {
  let configured;
  try {
    configured = normalizeLogoUri(env?.OAUTH_LOGO_URI);
  } catch {
    return null;
  }
  if (configured) return configured;
  const host = new URL(origin).hostname;
  return `https://www.google.com/s2/favicons?domain=${host}&sz=128`;
}

export function authorizationServerMetadata(origin, env) {
  const logo = resolveLogoUri(origin, env);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    ...(logo ? { logo_uri: logo } : {}),
  };
}

// Protected-resource metadata for one pinned workspace. `route` comes
// from resolveWorkspaceRoute(): resourceUrl is .../mcp/<ws> in path mode
// and .../mcp on the workspace subdomain in host mode.
export function protectedResourceMetadata(origin, route, env) {
  const ws = route?.workspace;
  const logo = resolveLogoUri(origin, env);
  return {
    resource: route ? route.resourceUrl : `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: ws ? `${SERVICE_NAME} · ${ws.id}` : SERVICE_NAME,
    ...(logo ? { logo_uri: logo } : {}),
  };
}

// POST /oauth/register — dynamic client registration (RFC 7591).
// The client_id itself is the signed registration record.
export async function handleRegister(request, env) {
  let body;
  try { body = await request.json(); } catch { return oauthError("invalid_client_metadata", "JSON body required"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthError("invalid_client_metadata", "JSON object body required");
  }
  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.some((u) => typeof u !== "string")) {
    return oauthError("invalid_client_metadata", "redirect_uris (non-empty string array) is required");
  }
  for (const uri of redirectUris) {
    let parsed;
    try { parsed = new URL(uri); } catch { return oauthError("invalid_redirect_uri", uri); }
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
      return oauthError("invalid_redirect_uri", `only https or localhost redirect URIs: ${uri}`);
    }
  }
  const clientId = await signBlob(env, {
    typ: "client",
    redirect_uris: redirectUris,
    client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "MCP client",
    iat: Math.floor(Date.now() / 1000),
  });
  return jsonResponse({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPE,
  }, 201);
}

// GET /oauth/authorize — validate, then bounce to the password page with a
// signed pending-transaction blob (kept stateless; no server memory).
export async function handleAuthorize(request, env, origin) {
  const q = new URL(request.url).searchParams;
  const client = await verifyBlob(env, q.get("client_id") || "", "client");
  if (!client) return oauthError("invalid_client", "unknown client_id; register first", 401);
  const redirectUri = q.get("redirect_uri") || "";
  if (!client.redirect_uris.includes(redirectUri)) {
    return oauthError("invalid_request", "redirect_uri does not match registration");
  }
  if (q.get("response_type") !== "code") return oauthError("unsupported_response_type", "only code");
  const codeChallenge = q.get("code_challenge") || "";
  if (!codeChallenge || (q.get("code_challenge_method") || "S256") !== "S256") {
    return oauthError("invalid_request", "PKCE S256 code_challenge is required");
  }
  const txn = await signBlob(env, {
    typ: "txn",
    client_name: client.client_name,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    state: q.get("state") || undefined,
    resource: q.get("resource") || undefined,
    workspace: workspaceIdFromResource(q.get("resource"), env) || undefined,
    exp: Math.floor(Date.now() / 1000) + TXN_TTL,
  });
  return Response.redirect(`${origin}/oauth/approve?txn=${encodeURIComponent(txn)}`, 302);
}

export async function handleApprovePage(request, env) {
  const txn = new URL(request.url).searchParams.get("txn") || "";
  const pending = await verifyBlob(env, txn, "txn");
  if (!pending) return new Response("Authorization request expired. Please retry from Gemini.", { status: 400 });
  const name = escapeHtml(pending.client_name || "MCP client");
  const ws = pending.workspace ? getWorkspace(pending.workspace, env) : null;
  const wsLabel = ws ? ` · ${escapeHtml(ws.id)}` : "";
  const wsText = ws
    ? `the <b>${escapeHtml(ws.id)}</b> workspace on the workbench machine`
    : "a workspace on the workbench machine (the connector URL pins which one)";
  return new Response(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize workbench-mcp${wsLabel}</title><link rel="icon" href="/icon.png"></head>
<body style="font-family:system-ui;max-width:420px;margin:12vh auto;padding:0 20px">
<h2>Authorize workbench-mcp${wsLabel}</h2>
<p><b>${name}</b> is requesting access to workbench-mcp: ${wsText}.</p>
<form method="post" action="/oauth/approve">
<input type="hidden" name="txn" value="${escapeHtml(txn)}">
<label>Admin password<br>
<input type="password" name="password" autofocus required
 style="width:100%;padding:10px;margin:8px 0;box-sizing:border-box"></label>
<button type="submit" style="width:100%;padding:12px">Approve</button>
</form></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function handleApproveSubmit(request, env) {
  const form = await request.formData().catch(() => null);
  if (!form) return new Response("Invalid form submission.", { status: 400 });
  const pending = await verifyBlob(env, String(form.get("txn") || ""), "txn");
  if (!pending) return new Response("Authorization request expired.", { status: 400 });
  if (!(await verifyPassword(env, String(form.get("password") || "")))) {
    return new Response("Wrong password.", { status: 401 });
  }
  const code = await signBlob(env, {
    typ: "code",
    redirect_uri: pending.redirect_uri,
    code_challenge: pending.code_challenge,
    resource: pending.resource,
    workspace: pending.workspace,
    jti: randomToken(16),
    exp: Math.floor(Date.now() / 1000) + CODE_TTL,
  });
  const target = new URL(pending.redirect_uri);
  target.searchParams.set("code", code);
  if (pending.state) target.searchParams.set("state", pending.state);
  return Response.redirect(target.toString(), 302);
}

async function issueTokens(env, resource, workspace) {
  const now = Math.floor(Date.now() / 1000);
  const access = await signBlob(env, { typ: "access", scope: SCOPE, resource, workspace, jti: randomToken(16), exp: now + ACCESS_TTL });
  const refresh = await signBlob(env, { typ: "refresh", scope: SCOPE, resource, workspace, jti: randomToken(16), exp: now + REFRESH_TTL });
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    scope: SCOPE,
    refresh_token: refresh,
  };
}

async function pkceMatches(verifier, challenge) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest)) === challenge;
}

// POST /oauth/token — authorization_code (PKCE) and refresh_token grants.
// Stateless caveat: codes/refresh tokens are not single-use tracked; a code
// is replayable until its 5-minute expiry if leaked together with the PKCE
// verifier. Same trade-off class as any stateless JWT issuer; see README.
export async function handleToken(request, env) {
  const form = await request.formData().catch(() => null);
  if (!form) return oauthError("invalid_request", "form-encoded body required");
  const grantType = String(form.get("grant_type") || "");
  if (grantType === "authorization_code") {
    const code = await verifyBlob(env, String(form.get("code") || ""), "code");
    if (!code) return oauthError("invalid_grant", "code invalid or expired");
    const redirectUri = String(form.get("redirect_uri") || "");
    if (redirectUri && redirectUri !== code.redirect_uri) {
      return oauthError("invalid_grant", "redirect_uri mismatch");
    }
    const verifier = String(form.get("code_verifier") || "");
    if (!verifier || !(await pkceMatches(verifier, code.code_challenge))) {
      return oauthError("invalid_grant", "PKCE verification failed");
    }
    return jsonResponse(await issueTokens(env, code.resource, code.workspace));
  }
  if (grantType === "refresh_token") {
    const refresh = await verifyBlob(env, String(form.get("refresh_token") || ""), "refresh");
    if (!refresh) return oauthError("invalid_grant", "refresh token invalid or expired");
    return jsonResponse(await issueTokens(env, refresh.resource, refresh.workspace));
  }
  return oauthError("unsupported_grant_type", grantType || "(missing)");
}

export async function verifyAccessToken(request, env) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  return verifyBlob(env, header.slice("Bearer ".length).trim(), "access");
}
