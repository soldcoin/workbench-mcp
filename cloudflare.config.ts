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
    // Only declare unconditionally required runtime secrets here: cf compiles
    // every bindings.secret() entry into secrets.required, blocking deployment
    // when absent. Optional and backend-specific secrets (WORKSPACES_JSON,
    // MAIN_HOST, EXECUTION_BACKEND, WORKBENCH_HOME, INSTABOX_API_KEY,
    // INSTABOX_MACHINE_ID, INSTABOX_API_BASE, RUNNER_URL, RUNNER_TOKEN,
    // GITHUB_INSTALLATION_ID, CF_API_TOKEN, CF_ACCOUNT_ID) are preserved across
    // deploys by cf and read from env at runtime; see README.md and .dev.vars.example.
    env: {
      WORKSPACE_DIR: bindings.secret(),
      GITHUB_APP_ID: bindings.secret(),
      GITHUB_APP_PRIVATE_KEY: bindings.secret(),
      OAUTH_SIGNING_KEY: bindings.secret(),
      MCP_OAUTH_PASSWORD_HASH: bindings.secret(),
    },
  },
});
