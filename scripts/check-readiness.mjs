// Offline only. Never print exceptions, input keys or validateRuntimeConfig().reasons.
// Even parser errors can contain portions of the input.
import { readFileSync } from "node:fs";
import { validateRuntimeConfig } from "../src/config.js";
import {
  importGitHubAppPrivateKey,
  normalizeGitHubAppId,
  normalizeGitHubInstallationId,
} from "../src/github.js";
import { DEFAULT_INSTABOX_API_BASE, normalizeMachineId } from "../src/instabox.js";
import { importOAuthSigningKey, normalizeLogoUri, validatePasswordHash } from "../src/oauth.js";
import { normalizeAbsolutePosixPath, normalizeHeaderSecret, normalizeHttpBaseUrl } from "../src/util.js";
import { getWorkspaces, resolveHomeDir, resolveMainHost } from "../src/workspaces.js";

async function diagnose(env) {
  // Only the real gate can declare readiness success, while optional
  // non-blocking metadata overrides (such as OAUTH_LOGO_URI) are still
  // diagnosed explicitly so operators get offline feedback without breaking
  // live OAuth or MCP availability.
  const { ready, backend } = await validateRuntimeConfig(env);

  const issues = [];
  function report(field, category = "invalid") {
    const value = env[field];
    if (value == null) category = "missing";
    else if (typeof value !== "string") category = "invalid_type";
    else if (!value.trim()) {
      // Key importers treat all blank strings as missing. Other validators
      // reject control characters and non-ASCII whitespace before checking for
      // blank or defaulted values, treating only ASCII space-only strings as empty.
      const key = field === "GITHUB_APP_PRIVATE_KEY" || field === "OAUTH_SIGNING_KEY";
      if (key || /^ *$/.test(value)) category = "missing";
    }
    issues.push({ field, category });
  }

  async function check(field, validate, category) {
    try {
      await validate(env[field], field);
    } catch {
      report(field, category);
    }
  }

  if (ready) {
    await check("OAUTH_LOGO_URI", (value) => normalizeLogoUri(value));
    return issues;
  }

  // Isolate these inputs: resolveMainHost can also read the registry, and
  // getWorkspaces normally resolves the home directory first.
  await check("WORKBENCH_HOME", (value) => resolveHomeDir({ WORKBENCH_HOME: value }));
  await check("WORKSPACES_JSON", (value) => getWorkspaces({ WORKSPACES_JSON: value }));
  await check("MAIN_HOST", (value) => resolveMainHost({ MAIN_HOST: value }));
  await check("OAUTH_LOGO_URI", (value) => normalizeLogoUri(value));
  await check("WORKSPACE_DIR", normalizeAbsolutePosixPath);
  await check("GITHUB_APP_ID", normalizeGitHubAppId);
  await check("GITHUB_INSTALLATION_ID", normalizeGitHubInstallationId);
  await check("GITHUB_APP_PRIVATE_KEY", importGitHubAppPrivateKey, "key_import_failed");
  await check("OAUTH_SIGNING_KEY", importOAuthSigningKey, "key_import_failed");
  await check("MCP_OAUTH_PASSWORD_HASH", validatePasswordHash, "invalid_hash");

  if (backend === "local") {
    await check("RUNNER_URL", normalizeHttpBaseUrl);
    await check("RUNNER_TOKEN", normalizeHeaderSecret);
  } else if (backend === "instabox") {
    await check("INSTABOX_API_KEY", normalizeHeaderSecret);
    await check("INSTABOX_MACHINE_ID", normalizeMachineId);
    await check("INSTABOX_API_BASE", (value, field) =>
      normalizeHttpBaseUrl(value, field, { defaultUrl: DEFAULT_INSTABOX_API_BASE }));
  } else {
    report("EXECUTION_BACKEND");
  }

  return issues.length ? issues : [{ field: "CONFIG", category: "unclassified" }];
}

async function main() {
  let env;
  try {
    if (process.stdin.isTTY || process.argv.length !== 2) throw new Error();
    env = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0)));
    if (!env || typeof env !== "object" || Array.isArray(env)) throw new Error();
  } catch {
    console.log('[{"field":"INPUT","category":"invalid_input"}]');
    return 2;
  }

  try {
    const issues = await diagnose(env);
    console.log(JSON.stringify(issues));
    return issues.length ? 1 : 0;
  } catch {
    console.log('[{"field":"CONFIG","category":"check_failed"}]');
    return 2;
  }
}

process.exitCode = await main();
