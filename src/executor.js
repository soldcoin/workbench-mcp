// Execution backend selection for workbench-mcp.
//
// Supports two backends selected via Worker environment variables:
//   - "instabox": InstaBox cloud machine (default when InstaBox secrets are set)
//   - "local":    self-hosted / local machine running runner/server.mjs
//
// When EXECUTION_BACKEND is unset, existing InstaBox deployments keep working
// with zero config changes; if only RUNNER_URL is configured, "local" is
// selected automatically. Invalid EXECUTION_BACKEND values fail closed.

import { DEFAULT_INSTABOX_API_BASE, InstaBoxClient, normalizeMachineId } from "./instabox.js";
import { LocalRunnerClient } from "./local-runner.js";
import { CONTROL_CHAR_RE, normalizeHeaderSecret, normalizeHttpBaseUrl } from "./util.js";

const VALID_BACKENDS = new Set(["instabox", "local"]);

function hasNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateHttpUrl(raw, name, options) {
  return normalizeHttpBaseUrl(raw, name, options);
}

export function resolveExecutionBackend(env) {
  const raw = env?.EXECUTION_BACKEND;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== "string") {
      throw new Error('invalid EXECUTION_BACKEND: expected "instabox" or "local"');
    }
    if (CONTROL_CHAR_RE.test(raw)) {
      throw new Error("invalid EXECUTION_BACKEND: contains control characters");
    }
    const trimmed = raw.trim();
    if (trimmed !== "") {
      const normalized = trimmed.toLowerCase();
      if (!VALID_BACKENDS.has(normalized)) {
        throw new Error(
          `invalid EXECUTION_BACKEND: ${JSON.stringify(raw)} (expected "instabox" or "local")`,
        );
      }
      return normalized;
    }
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
    normalizeHeaderSecret(env?.RUNNER_TOKEN, "RUNNER_TOKEN");
    return { backend, baseUrl };
  }
  normalizeHeaderSecret(env?.INSTABOX_API_KEY, "INSTABOX_API_KEY");
  normalizeMachineId(env?.INSTABOX_MACHINE_ID);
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
