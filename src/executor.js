// Execution backend selection for workbench-mcp.
//
// Supports two backends selected via Worker environment variables:
//   - "instabox": InstaBox cloud machine (default when InstaBox secrets are set)
//   - "local":    self-hosted / local machine running runner/server.mjs
//
// When EXECUTION_BACKEND is unset, existing InstaBox deployments keep working
// with zero config changes; if only RUNNER_URL is configured, "local" is
// selected automatically. Invalid EXECUTION_BACKEND values fail closed.

import { InstaBoxClient } from "./instabox.js";
import { LocalRunnerClient } from "./local-runner.js";

const VALID_BACKENDS = new Set(["instabox", "local"]);

function hasNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateHttpUrl(raw, name) {
  if (!hasNonEmptyString(raw)) {
    throw new Error(`${name} secret is not set`);
  }
  const trimmed = raw.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid ${name}: expected an http:// or https:// URL`);
  }
  return trimmed.replace(/\/+$/, "");
}

export function resolveExecutionBackend(env) {
  const raw = env?.EXECUTION_BACKEND;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const normalized = String(raw).trim().toLowerCase();
    if (!VALID_BACKENDS.has(normalized)) {
      throw new Error(
        `invalid EXECUTION_BACKEND: ${JSON.stringify(raw)} (expected "instabox" or "local")`,
      );
    }
    return normalized;
  }
  if (hasNonEmptyString(env?.INSTABOX_API_KEY) || hasNonEmptyString(env?.INSTABOX_MACHINE_ID)) {
    return "instabox";
  }
  if (hasNonEmptyString(env?.RUNNER_URL)) {
    return "local";
  }
  return "instabox";
}

export function validateBackendConfig(env) {
  const backend = resolveExecutionBackend(env);
  if (backend === "local") {
    validateHttpUrl(env?.RUNNER_URL, "RUNNER_URL");
    if (!hasNonEmptyString(env?.RUNNER_TOKEN)) {
      throw new Error("RUNNER_TOKEN secret is not set");
    }
    return { backend };
  }
  if (!hasNonEmptyString(env?.INSTABOX_API_KEY)) {
    throw new Error("INSTABOX_API_KEY secret is not set");
  }
  if (!hasNonEmptyString(env?.INSTABOX_MACHINE_ID)) {
    throw new Error("INSTABOX_MACHINE_ID secret is not set");
  }
  const apiBase = env?.INSTABOX_API_BASE;
  if (apiBase !== undefined && apiBase !== null && String(apiBase).trim() !== "") {
    validateHttpUrl(typeof apiBase === "string" ? apiBase : "", "INSTABOX_API_BASE");
  }
  return { backend };
}

export function createExecutorClient(env, deps = {}) {
  if (deps.client) return deps.client;
  const backend = resolveExecutionBackend(env);
  if (backend === "local") {
    return new LocalRunnerClient(env, deps);
  }
  return new InstaBoxClient(env, deps);
}
