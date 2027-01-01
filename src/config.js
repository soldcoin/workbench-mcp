// Centralized runtime configuration and readiness validation for workbench-mcp.
//
// Deploy-time secret bindings are intentionally omitted from production and
// preview builds in cloudflare.config.ts so fresh Deploy to Cloudflare wizard
// deployments can publish before secrets are entered. Instead, this module
// enforces all core, optional-when-set, and selected-backend settings locally
// at runtime (with zero network calls or backend wake-ups) using the exact same
// validators that OAuth, GitHub App signing, and backend clients execute.

import { resolveExecutionBackend, validateBackendConfig } from "./executor.js";
import {
  importGitHubAppPrivateKey,
  normalizeGitHubAppId,
  normalizeGitHubInstallationId,
} from "./github.js";
import { importOAuthSigningKey, validatePasswordHash } from "./oauth.js";
import { normalizeAbsolutePosixPath } from "./util.js";
import { getWorkspaces, resolveMainHost } from "./workspaces.js";

export const REQUIRED_CORE_SECRETS = Object.freeze([
  "WORKSPACE_DIR",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "OAUTH_SIGNING_KEY",
  "MCP_OAUTH_PASSWORD_HASH",
]);

function validateWorkspaceDir(raw) {
  try {
    normalizeAbsolutePosixPath(raw, "WORKSPACE_DIR");
    return null;
  } catch (err) {
    return err?.message || "WORKSPACE_DIR is invalid";
  }
}

export function validatePasswordHashFormat(raw) {
  try {
    validatePasswordHash(raw);
    return null;
  } catch (err) {
    return err?.message || "MCP_OAUTH_PASSWORD_HASH is invalid";
  }
}

async function validatePrivateKeyPem(raw) {
  try {
    await importGitHubAppPrivateKey(raw);
    return null;
  } catch (err) {
    return err?.message || "GITHUB_APP_PRIVATE_KEY could not be imported as an RSA signing key";
  }
}

async function validateOAuthSigningKey(raw) {
  try {
    await importOAuthSigningKey(raw);
    return null;
  } catch (err) {
    return err?.message || "OAUTH_SIGNING_KEY is invalid";
  }
}

// Validate all required runtime settings locally without network I/O.
// The returned `reasons` array is strictly internal (for tests/debugging) and
// must never be exposed in public HTTP responses.
// Note: optional OAUTH_LOGO_URI is intentionally excluded from the availability
// gate so a malformed logo override only omits logo_uri from discovery metadata
// (and is still diagnosed offline by scripts/check-readiness.mjs) without
// taking down /readyz, OAuth token refresh, or MCP traffic.
export async function validateRuntimeConfig(env) {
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

  try {
    normalizeGitHubAppId(env?.GITHUB_APP_ID);
  } catch (err) {
    reasons.push(err?.message || "GITHUB_APP_ID is invalid");
  }

  try {
    normalizeGitHubInstallationId(env?.GITHUB_INSTALLATION_ID);
  } catch (err) {
    reasons.push(err?.message || "GITHUB_INSTALLATION_ID is invalid");
  }

  const pemErr = await validatePrivateKeyPem(env?.GITHUB_APP_PRIVATE_KEY);
  if (pemErr) reasons.push(pemErr);

  const signingKeyErr = await validateOAuthSigningKey(env?.OAUTH_SIGNING_KEY);
  if (signingKeyErr) reasons.push(signingKeyErr);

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

export async function isRuntimeReady(env) {
  return (await validateRuntimeConfig(env)).ready;
}
