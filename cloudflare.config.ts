import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

// Optional deploy-time environment variables (never committed):
//   WORKBENCH_DOMAINS      Comma-separated custom domains (e.g. "workbench.example.com,project-a.example.com")
//   WORKBENCH_WORKERS_DEV  Set to "false" to disable the *.workers.dev route after custom-domain cutover
const customDomains = (process.env.WORKBENCH_DOMAINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const workersDev =
  process.env.WORKBENCH_WORKERS_DEV === undefined
    ? true
    : process.env.WORKBENCH_WORKERS_DEV.toLowerCase() !== "false";

// Local `cf dev` (Vite + Miniflare) only loads `.dev.vars` values for declared
// bindings. Declare the 17 `.dev.vars.example` template names ONLY in
// development mode (never for production or preview builds) so `npm run dev`
// works out of the box with either backend while `cf build` / `cf deploy` emits
// zero `secrets.required` entries and fresh Deploy to Cloudflare wizard
// deployments publish cleanly.
const devLocalBindings = {
  WORKSPACE_DIR: bindings.secret(),
  GITHUB_APP_ID: bindings.secret(),
  GITHUB_APP_PRIVATE_KEY: bindings.secret(),
  OAUTH_SIGNING_KEY: bindings.secret(),
  MCP_OAUTH_PASSWORD_HASH: bindings.secret(),
  EXECUTION_BACKEND: bindings.secret(),
  INSTABOX_API_KEY: bindings.secret(),
  INSTABOX_MACHINE_ID: bindings.secret(),
  INSTABOX_API_BASE: bindings.secret(),
  RUNNER_URL: bindings.secret(),
  RUNNER_TOKEN: bindings.secret(),
  WORKSPACES_JSON: bindings.secret(),
  MAIN_HOST: bindings.secret(),
  WORKBENCH_HOME: bindings.secret(),
  GITHUB_INSTALLATION_ID: bindings.secret(),
  CF_API_TOKEN: bindings.secret(),
  CF_ACCOUNT_ID: bindings.secret(),
};

export default defineConfig(({ mode, isPreview }) => ({
  worker: {
    name: "workbench-mcp",
    compatibilityDate: "2026-12-01",
    entrypoint,
    ...(customDomains.length > 0 ? { domains: customDomains } : {}),
    workersDev,
    observability: { enabled: true },
    // Runtime secrets are intentionally NOT declared for production or preview
    // builds: Cloudflare's Deploy to Cloudflare wizard skips setup-page secret
    // prompts for `cf` projects, and `cf deploy` rejects a brand-new Worker
    // when secrets.required is non-empty. Instead, src/config.js enforces all
    // five core secrets (WORKSPACE_DIR, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY,
    // OAUTH_SIGNING_KEY, MCP_OAUTH_PASSWORD_HASH) plus the selected execution
    // backend's secrets fail-closed at runtime (/readyz, OAuth, and MCP).
    // `cf deploy` preserves existing remote Worker secrets across redeploys
    // (`keepSecrets: true`). See README.md and .dev.vars.example.
    ...(mode === "development" && !isPreview ? { env: devLocalBindings } : {}),
  },
}));
