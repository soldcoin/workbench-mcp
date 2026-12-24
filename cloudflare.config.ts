import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

// Optional deploy-time environment variables (never committed):
//   WORKBENCH_DOMAINS="workbench.example.com,project-a.example.com" npm run deploy
//   WORKBENCH_WORKERS_DEV="false" npm run deploy
const deployEnv =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const customDomains = (deployEnv.WORKBENCH_DOMAINS ?? "")
  .split(",")
  .map((d) => d.trim())
  .filter(Boolean);
const workersDev = deployEnv.WORKBENCH_WORKERS_DEV !== "false";

export default defineConfig({
  worker: {
    name: "workbench-mcp",
    compatibilityDate: "2026-12-01",
    entrypoint,
    ...(customDomains.length > 0 ? { domains: customDomains } : {}),
    workersDev,
    observability: { enabled: true },
    env: {
      WORKSPACES_JSON: bindings.secret(),
      MAIN_HOST: bindings.secret(),
      EXECUTION_BACKEND: bindings.secret(),
      WORKBENCH_HOME: bindings.secret(),
      INSTABOX_API_KEY: bindings.secret(),
      INSTABOX_MACHINE_ID: bindings.secret(),
      INSTABOX_API_BASE: bindings.secret(),
      RUNNER_URL: bindings.secret(),
      RUNNER_TOKEN: bindings.secret(),
      WORKSPACE_DIR: bindings.secret(),
      GITHUB_APP_ID: bindings.secret(),
      GITHUB_APP_PRIVATE_KEY: bindings.secret(),
      GITHUB_INSTALLATION_ID: bindings.secret(),
      OAUTH_SIGNING_KEY: bindings.secret(),
      MCP_OAUTH_PASSWORD_HASH: bindings.secret(),
      CF_API_TOKEN: bindings.secret(),
      CF_ACCOUNT_ID: bindings.secret(),
    },
  },
});
