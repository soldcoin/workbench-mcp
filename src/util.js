// Shared helpers: encoding, truncation, URL/secret/path normalization, workspace path confinement.

export const MAX_OUTPUT_BYTES = 30 * 1024; // ~30KB back to Gemini per tool call
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function base64UrlEncode(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecodeToBytes(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(str.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function base64UrlDecodeToString(str) {
  return new TextDecoder().decode(base64UrlDecodeToBytes(str));
}

export function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Validate and normalize an absolute POSIX directory path shared across
// WORKSPACE_DIR, WORKBENCH_HOME, and workspace cloneDir.
export function normalizeAbsolutePosixPath(raw, name, { defaultPath } = {}) {
  if (raw === undefined || raw === null) {
    if (defaultPath !== undefined) return defaultPath;
    throw new Error(`${name} is missing`);
  }
  if (typeof raw !== "string") {
    throw new Error(`invalid ${name}: must be an absolute path starting with "/"`);
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`invalid ${name}: contains control characters`);
  }
  if (raw.trim() === "") {
    if (defaultPath !== undefined) return defaultPath;
    throw new Error(`${name} is missing`);
  }
  if (raw !== raw.trim()) {
    throw new Error(`invalid ${name}: must not have leading or trailing whitespace`);
  }
  if (!raw.startsWith("/")) {
    throw new Error(`invalid ${name}: must be an absolute path starting with "/"`);
  }
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error(`invalid ${name}: must not be "/"`);
  }
  const segments = trimmed.split("/").slice(1);
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`invalid ${name}: must be normalised without "." or ".." segments`);
  }
  return trimmed;
}

// Validate a secret sent in HTTP request headers (Authorization Bearer / X-API-Key).
// Rejects control characters, whitespace, and non-ASCII bytes that either fail
// Fetch Headers construction (TypeError / ByteString) or cause silent auth drift.
export function normalizeHeaderSecret(raw, name) {
  if (raw === undefined || raw === null) {
    throw new Error(`${name} secret is not set`);
  }
  if (typeof raw !== "string") {
    throw new Error(`invalid ${name}: must be a string`);
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`invalid ${name}: contains control characters`);
  }
  if (raw.trim() === "") {
    throw new Error(`${name} secret is not set`);
  }
  if (!/^[\x21-\x7e]+$/.test(raw)) {
    throw new Error(`invalid ${name}: must contain only printable ASCII characters without whitespace`);
  }
  return raw;
}

// Validate and normalize an HTTP(S) base URL shared by readiness checks and
// execution backend clients (InstaBoxClient and LocalRunnerClient).
// Rejects control characters, empty authorities, URL credentials (userinfo),
// backslashes, internal whitespace, query strings, and fragments (including
// bare "?" or "#") so constructing a Fetch Request and appending API paths
// such as "/v1/exec" always behave identically in readiness and runtime.
// When `defaultUrl` is provided, undefined / null / space-only overrides
// consistently fall back to `defaultUrl`.
export function normalizeHttpBaseUrl(raw, name, { defaultUrl } = {}) {
  if (raw === undefined || raw === null) {
    if (defaultUrl !== undefined) return defaultUrl.replace(/\/+$/, "");
    throw new Error(`${name} secret is not set`);
  }
  if (typeof raw !== "string") {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL`);
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`invalid ${name}: contains control characters`);
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    if (defaultUrl !== undefined) return defaultUrl.replace(/\/+$/, "");
    throw new Error(`${name} secret is not set`);
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL`);
  }
  if (/[\s\\]/.test(trimmed)) {
    throw new Error(`invalid ${name}: contains invalid characters`);
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(`invalid ${name}: must not include query string or fragment`);
  }
  const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
  const slashIdx = afterScheme.indexOf("/");
  const rawAuthority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (!rawAuthority) {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL with a host`);
  }
  if (rawAuthority.includes("@")) {
    throw new Error(`invalid ${name}: must not include credentials (userinfo)`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`invalid ${name}: must not include credentials (userinfo)`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`invalid ${name}: must not include query string or fragment`);
  }
  if (!parsed.hostname) {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL`);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

// Truncate a string to at most maxBytes of UTF-8, keeping the head and the
// tail (half the budget each) with a marker in the middle when cut. Test
// failures and build errors usually sit at the end of the output, so a
// head-only cut would drop exactly the part the model needs.
export function truncateOutput(text, maxBytes = MAX_OUTPUT_BYTES) {
  const str = String(text ?? "");
  const encoded = new TextEncoder().encode(str);
  if (encoded.length <= maxBytes) return { text: str, truncated: false, totalBytes: encoded.length };
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const headBytes = Math.floor(maxBytes / 2);
  const tailBytes = maxBytes - headBytes;
  const head = decoder.decode(encoded.slice(0, headBytes));
  const tail = decoder.decode(encoded.slice(encoded.length - tailBytes));
  const omitted = encoded.length - maxBytes;
  return {
    text: `${head}\n…[truncated: omitted ${omitted} of ${encoded.length} bytes; showing first ${headBytes} and last ${tailBytes} bytes]…\n${tail}`,
    truncated: true,
    totalBytes: encoded.length,
  };
}

// Resolve a tool-supplied relative path inside the workspace.
// Rejects absolute paths, NUL, backslashes and any ".." escape after
// normalisation. Returns the absolute path on the InstaBox machine.
// Note: this is lexical confinement only; the InstaBox files API follows
// symlinks, so a symlink planted inside the workspace could still point
// out. The workspace is a git clone we control; see README unverified-items list.
export function resolveWorkspacePath(workspaceDir, relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error("path is required");
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error(`invalid path: ${JSON.stringify(relPath)}`);
  }
  if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`absolute paths are not allowed: ${relPath}`);
  }
  const parts = [];
  for (const seg of relPath.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) throw new Error(`path escapes workspace: ${relPath}`);
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  if (parts.length === 0) throw new Error(`path must name a file inside the workspace: ${relPath}`);
  const base = workspaceDir.replace(/\/+$/, "");
  return `${base}/${parts.join("/")}`;
}

// Validate a git branch name we are about to push / open a PR from.
export function assertBranchName(branch) {
  if (
    typeof branch !== "string" ||
    branch.length === 0 ||
    branch.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) ||
    branch.includes("..") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock")
  ) {
    throw new Error(`invalid branch name: ${JSON.stringify(branch)}`);
  }
  return branch;
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
