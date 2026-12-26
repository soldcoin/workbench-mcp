// Execution backend selection for workbench-mcp.
//
// Supports two backends selected via Worker environment variables:
//   - "instabox": InstaBox cloud machine (default when InstaBox secrets are set)
//   - "local":    self-hosted / local machine running runner/server.mjs
//
// When EXECUTION_BACKEND is unset, existing InstaBox deployments keep working
// with zero config changes; if only RUNNER_URL is configured, "local" is
// selected automatically. Invalid EXECUTION_BACKEND values fail closed.

import { DEFAULT_INSTABOX_API_BASE, InstaBoxClient } from "./instabox.js";
import { LocalRunnerClient } from "./local-runner.js";
import { normalizeHttpBaseUrl } from "./util.js";

const VALID_BACKENDS = new Set(["instabox", "local"]);

function hasNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateHttpUrl(raw, name, options) {
  return normalizeHttpBaseUrl(raw, name, options);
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
    const baseUrl = normalizeHttpBaseUrl(env?.RUNNER_URL, "RUNNER_URL");
    if (!hasNonEmptyString(env?.RUNNER_TOKEN)) {
      throw new Error("RUNNER_TOKEN secret is not set");
    }
    return { backend, baseUrl };
  }
  if (!hasNonEmptyString(env?.INSTABOX_API_KEY)) {
    throw new Error("INSTABOX_API_KEY secret is not set");
  }
  if (!hasNonEmptyString(env?.INSTABOX_MACHINE_ID)) {
    throw new Error("INSTABOX_MACHINE_ID secret is not set");
  }
  const baseUrl = normalizeHttpBaseUrl(env?.INSTABOX_API_BASE, "INSTABOX_API_BASE", {
    defaultUrl: DEFAULT_INSTABOX_API_BASE,
  });
  return { backend, baseUrl };
}

export function createExecutorClient(env, deps = {}) {
  if (deps.client) return deps.client;
  const backend = resolveExecutionBackend(env);
  if (backend === "local") {
    return new LocalRunnerClient(env, deps);
  }
  return new InstaBoxClient(env, deps);
}
