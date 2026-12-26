// Centralized runtime configuration and readiness validation for workbench-mcp.
//
// Deploy-time secret bindings are intentionally omitted from cloudflare.config.ts
// so fresh Deploy to Cloudflare wizard deployments can publish before secrets are
// entered. Instead, this module enforces all core and selected-backend settings
// locally at runtime (with zero network calls or backend wake-ups) and is checked
// by /readyz, OAuth endpoints, and protected MCP endpoints.

import { resolveExecutionBackend, validateBackendConfig } from "./executor.js";
import { pemToPkcs8Der } from "./github.js";
import { parsePasswordHash } from "./oauth.js";
import { getWorkspaces, resolveMainHost } from "./workspaces.js";

export const REQUIRED_CORE_SECRETS = Object.freeze([
  "WORKSPACE_DIR",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "OAUTH_SIGNING_KEY",
  "MCP_OAUTH_PASSWORD_HASH",
]);

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateWorkspaceDir(raw) {
  if (!isNonEmptyString(raw)) return "WORKSPACE_DIR is missing";
  const value = raw.trim();
  if (!value.startsWith("/")) return 'WORKSPACE_DIR must be an absolute path starting with "/"';
  if (/[\0\r\n]/.test(value)) return "WORKSPACE_DIR contains control characters";
  const trimmed = value.replace(/\/+$/, "");
  if (!trimmed) return 'WORKSPACE_DIR must not be "/"';
  const segments = trimmed.split("/").slice(1);
  if (segments.some((s) => !s || s === "." || s === "..")) {
    return 'WORKSPACE_DIR must be normalised without "." or ".." segments';
  }
  return null;
}

export function validatePasswordHashFormat(raw) {
  if (!isNonEmptyString(raw)) return "MCP_OAUTH_PASSWORD_HASH is missing";
  try {
    const parsed = parsePasswordHash(raw);
    if (!parsed) {
      return "MCP_OAUTH_PASSWORD_HASH must use pbkdf2_sha256:<iterations>:<salt_b64>:<hash_b64>";
    }
  } catch (err) {
    return err?.message || "MCP_OAUTH_PASSWORD_HASH is invalid";
  }
  return null;
}

function validatePrivateKeyPem(raw) {
  if (!isNonEmptyString(raw)) return "GITHUB_APP_PRIVATE_KEY is missing";
  try {
    const der = pemToPkcs8Der(raw);
    if (!(der instanceof Uint8Array) || der.length === 0) {
      return "GITHUB_APP_PRIVATE_KEY decoded to empty DER";
    }
  } catch (err) {
    return err?.message || "GITHUB_APP_PRIVATE_KEY could not be parsed as PEM";
  }
  return null;
}

// Validate all required runtime settings locally without network I/O.
// The returned `reasons` array is strictly internal (for tests/debugging) and
// must never be exposed in public HTTP responses.
export function validateRuntimeConfig(env) {
  const reasons = [];

  try {
    getWorkspaces(env);
  } catch (err) {
    reasons.push(err?.message || "invalid workspace configuration");
  }

  try {
    resolveMainHost(env);
  } catch (err) {
    reasons.push(err?.message || "invalid MAIN_HOST");
  }

  const wsDirErr = validateWorkspaceDir(env?.WORKSPACE_DIR);
  if (wsDirErr) reasons.push(wsDirErr);

  if (!isNonEmptyString(env?.GITHUB_APP_ID)) {
    reasons.push("GITHUB_APP_ID is missing");
  }

  const pemErr = validatePrivateKeyPem(env?.GITHUB_APP_PRIVATE_KEY);
  if (pemErr) reasons.push(pemErr);

  if (!isNonEmptyString(env?.OAUTH_SIGNING_KEY)) {
    reasons.push("OAUTH_SIGNING_KEY is missing");
  }

  const pwErr = validatePasswordHashFormat(env?.MCP_OAUTH_PASSWORD_HASH);
  if (pwErr) reasons.push(pwErr);

  let backend = null;
  try {
    backend = resolveExecutionBackend(env);
  } catch (err) {
    reasons.push(err?.message || "invalid EXECUTION_BACKEND");
  }

  if (backend !== null) {
    try {
      validateBackendConfig(env);
    } catch (err) {
      reasons.push(err?.message || "invalid backend configuration");
    }
  }

  return Object.freeze({
    ready: reasons.length === 0,
    backend,
    reasons: Object.freeze(reasons),
  });
}

export function isRuntimeReady(env) {
  return validateRuntimeConfig(env).ready;
}
