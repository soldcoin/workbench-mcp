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
  if (env?.INSTABOX_API_KEY || env?.INSTABOX_MACHINE_ID) {
    return "instabox";
  }
  if (env?.RUNNER_URL) {
    return "local";
  }
  return "instabox";
}

export function createExecutorClient(env, deps = {}) {
  if (deps.client) return deps.client;
  const backend = resolveExecutionBackend(env);
  if (backend === "local") {
    return new LocalRunnerClient(env, deps);
  }
  return new InstaBoxClient(env, deps);
}
