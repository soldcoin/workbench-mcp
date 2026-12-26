import { defineConfig } from "cf/config";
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
    // Runtime secrets are intentionally NOT declared via bindings.secret() here:
    // Cloudflare's Deploy to Cloudflare wizard skips setup-page secret prompts
    // for `cf` projects, and `cf deploy` rejects a brand-new Worker when
    // secrets.required is non-empty. Instead, src/config.js enforces all five
    // core secrets (WORKSPACE_DIR, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY,
    // OAUTH_SIGNING_KEY, MCP_OAUTH_PASSWORD_HASH) plus the selected execution
    // backend's secrets fail-closed at runtime (/readyz, OAuth, and MCP).
    // `cf deploy` preserves existing remote Worker secrets across redeploys
    // (`keepSecrets: true`). See README.md and .dev.vars.example.
  },
});
