// Workspace registry + route/worktree resolution for workbench-mcp.
//
// One Worker serves many workspaces. A connector pins its workspace either
// by path  (https://<host>/mcp/<workspace>, tried first) or
// by Host  (https://<workspace>.<domain>/mcp, fallback). Both resolve to
// the same WorkspaceContext; tools never take a workspace argument from the
// model, so a call cannot land in the wrong project.
//
// Deployments supply their real workspaces via the WORKSPACES_JSON secret
// (and optionally MAIN_HOST). When WORKSPACES_JSON is unset, the built-in
// example registry below is used; malformed JSON or missing required fields
// fail closed instead of falling back silently.

import { assertBranchName, resolveWorkspacePath } from "./util.js";

export const SERVICE_NAME = "workbench-mcp";
export const SERVICE_VERSION = "1.0.0";
export const DEFAULT_MAIN_HOST = "workbench.example.com";
export const MAIN_HOST = DEFAULT_MAIN_HOST;
export const MACHINE_NAME = "workbench-machine"; // display name; bridge calls by machine ID
export const HOME_DIR = "/data/home";
export const WORKSPACES_DIR = `${HOME_DIR}/workspaces`; // all project clones live under here

export function resolveHomeDir(env) {
  const raw = env?.WORKBENCH_HOME;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return HOME_DIR;
  }
  if (typeof raw !== "string" || !raw.startsWith("/")) {
    throw new Error(`invalid WORKBENCH_HOME: ${JSON.stringify(raw)} (must be an absolute path starting with "/")`);
  }
  if (/[\0\r\n]/.test(raw)) {
    throw new Error("invalid WORKBENCH_HOME: contains control characters");
  }
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error('invalid WORKBENCH_HOME: must not be "/"');
  }
  const segments = trimmed.split("/").slice(1);
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error('invalid WORKBENCH_HOME: must be normalised without "." or ".." segments');
  }
  return trimmed;
}

export function resolveWorkspacesDir(env) {
  return `${resolveHomeDir(env)}/workspaces`;
}

export const DEFAULT_RELAY_TERMS = Object.freeze({
  relayHeadings: Object.freeze(["Current relay"]),
  crossHeadings: Object.freeze(["Cross-issue todo"]),
  transferMarkers: Object.freeze(["[transfer", "transfer #", "[handoff", "handoff #"]),
  holderKeys: Object.freeze(["Current holder", "holder"]),
  transferPatterns: Object.freeze([
    "moved to\\s*#\\d+",
    "deferred[^\\n]{0,20}#\\d+",
    "integration acceptance",
  ]),
  negationPatterns: Object.freeze([
    "\\bno (?:cross-issue )?(?:transfer|handoff|todo)s?\\b",
  ]),
  dependencyHeadings: Object.freeze(["Upstream dependencies", "Blocked by", "Dependencies"]),
  passKeywords: Object.freeze(["verified", "passed", "pass", "live verified", "confirmed"]),
  pendingKeywords: Object.freeze(["pending", "awaiting", "todo", "not yet", "unverified", "tbd"]),
  productionKeywords: Object.freeze(["live", "production", "prod", "staging", "deployed", "end-to-end", "e2e"]),
  capabilityTerms: Object.freeze([]),
  statusLabels: Object.freeze(["s:ready", "s:doing", "s:review", "s:blocked"]),
});

export const WORKSPACES = Object.freeze({
  "project-a": Object.freeze({
    id: "project-a",
    displayName: "project-a",
    repoOwner: "example-owner",
    repoName: "project-a",
    baseBranch: "master",
    cloneDir: `${WORKSPACES_DIR}/project-a`,
    gitUserName: "example-user",
    gitUserEmail: "dev@example.com",
    profile: Object.freeze({
      governance: "full", // s: labels + relay card + charter bundle
      labels: true,
      relay: true,
      cf: true, // Cloudflare cf tool exposed
      charterFile: "AGENTS.md",
      mapFile: "docs/MAP.md",
      // Optional: override governance terms for custom or localized templates
      // (see DEFAULT_RELAY_TERMS above):
      // relayTerms: {
      //   relayHeadings: ["Current relay"],
      //   crossHeadings: ["Cross-issue todo"],
      //   transferMarkers: ["[transfer", "transfer #"],
      //   holderKeys: ["Current holder", "holder"],
      // },
    }),
  }),
  "project-b": Object.freeze({
    id: "project-b",
    displayName: "project-b",
    // Example of an unconfigured workspace: set repoOwner/repoName in
    // WORKSPACES_JSON and add the repo to your GitHub App installation.
    // Until then repo-touching tools fail closed; routing and tools/list
    // still work.
    repoOwner: null,
    repoName: null,
    baseBranch: "main",
    cloneDir: `${WORKSPACES_DIR}/project-b`,
    gitUserName: "example-user",
    gitUserEmail: "dev@example.com",
    profile: Object.freeze({
      governance: "light", // no s: labels, no relay card
      labels: false,
      relay: false,
      cf: false,
      charterFile: "AGENTS.md",
      mapFile: null,
    }),
  }),
});

const WORKSPACE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const HOSTNAME_RE =
  /^(?:localhost|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/i;

const ALLOWED_WORKSPACE_KEYS = new Set([
  "id",
  "displayName",
  "repoOwner",
  "repoName",
  "baseBranch",
  "cloneDir",
  "gitUserName",
  "gitUserEmail",
  "profile",
]);

const ALLOWED_PROFILE_KEYS = new Set([
  "governance",
  "labels",
  "relay",
  "cf",
  "charterFile",
  "mapFile",
  "relayTerms",
]);

const RELAY_TERM_KEYS = new Set([
  "relayHeadings",
  "crossHeadings",
  "transferMarkers",
  "holderKeys",
  "transferPatterns",
  "negationPatterns",
  "dependencyHeadings",
  "passKeywords",
  "pendingKeywords",
  "productionKeywords",
  "capabilityTerms",
  "statusLabels",
]);

const NON_EMPTY_RELAY_TERM_KEYS = new Set(["relayHeadings", "crossHeadings"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeRelayTerms(raw, context = "profile.relayTerms") {
  if (raw === undefined || raw === null) return DEFAULT_RELAY_TERMS;
  if (!isPlainObject(raw)) {
    throw new Error(`${context} must be a JSON object`);
  }
  for (const key of Object.keys(raw)) {
    if (!RELAY_TERM_KEYS.has(key)) {
      throw new Error(
        `${context}: unknown field ${JSON.stringify(key)} (allowed: ${[...RELAY_TERM_KEYS].join(", ")})`,
      );
    }
  }
  const normalized = {};
  for (const key of RELAY_TERM_KEYS) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) {
      normalized[key] = [...DEFAULT_RELAY_TERMS[key]];
      continue;
    }
    const list = raw[key];
    if (!Array.isArray(list)) {
      throw new Error(`${context}.${key} must be an array of strings`);
    }
    const items = list.map((entry, idx) => {
      if (typeof entry !== "string") {
        throw new Error(`${context}.${key}[${idx}] must be a string`);
      }
      const cleaned = key === "relayHeadings" ? entry.trim().replace(/^#+\s*/, "").trim() : entry.trim();
      if (!cleaned) {
        throw new Error(`${context}.${key}[${idx}] must not be empty`);
      }
      return cleaned;
    });
    if (NON_EMPTY_RELAY_TERM_KEYS.has(key) && items.length === 0) {
      throw new Error(`${context}.${key} must contain at least one entry`);
    }
    normalized[key] = Object.freeze(items);
  }
  return Object.freeze(normalized);
}

export function getRelayTerms(ws) {
  return ws?.profile?.relayTerms ? normalizeRelayTerms(ws.profile.relayTerms) : DEFAULT_RELAY_TERMS;
}

function validateCloneDir(cloneDir, id, workspacesDir = WORKSPACES_DIR) {
  if (cloneDir === undefined || cloneDir === null) {
    return `${workspacesDir}/${id}`;
  }
  if (typeof cloneDir !== "string" || !cloneDir.startsWith("/")) {
    throw new Error(`invalid WORKSPACES_JSON (${id}): cloneDir must be an absolute path starting with "/"`);
  }
  if (/[\0\r\n]/.test(cloneDir)) {
    throw new Error(`invalid WORKSPACES_JSON (${id}): cloneDir contains control characters`);
  }
  const trimmed = cloneDir.replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error(`invalid WORKSPACES_JSON (${id}): cloneDir must not be "/"`);
  }
  const segments = trimmed.split("/").slice(1);
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`invalid WORKSPACES_JSON (${id}): cloneDir must be normalised without "." or ".." segments`);
  }
  return trimmed;
}

function requireNonEmptyString(obj, field, id) {
  if (!Object.hasOwn(obj, field) || typeof obj[field] !== "string" || obj[field].trim().length === 0) {
    throw new Error(`invalid WORKSPACES_JSON (${id}): missing or empty required field "${field}"`);
  }
  return obj[field].trim();
}

function normalizeWorkspaceEntry(key, item, workspacesDir = WORKSPACES_DIR) {
  if (!WORKSPACE_ID_RE.test(key)) {
    throw new Error(
      `invalid WORKSPACES_JSON: workspace id ${JSON.stringify(key)} must be lowercase alphanumeric/hyphens`,
    );
  }
  if (!isPlainObject(item)) {
    throw new Error(`invalid WORKSPACES_JSON (${key}): workspace config must be a JSON object`);
  }
  for (const field of Object.keys(item)) {
    if (!ALLOWED_WORKSPACE_KEYS.has(field)) {
      throw new Error(`invalid WORKSPACES_JSON (${key}): unknown field ${JSON.stringify(field)}`);
    }
  }
  if (item.id !== undefined && item.id !== key) {
    throw new Error(`invalid WORKSPACES_JSON (${key}): id ${JSON.stringify(item.id)} must match key "${key}"`);
  }
  let displayName = key;
  if (item.displayName !== undefined) {
    if (typeof item.displayName !== "string" || item.displayName.trim().length === 0) {
      throw new Error(`invalid WORKSPACES_JSON (${key}): displayName must be a non-empty string`);
    }
    displayName = item.displayName.trim();
  }

  if (!Object.hasOwn(item, "repoOwner")) {
    throw new Error(`invalid WORKSPACES_JSON (${key}): missing required field "repoOwner"`);
  }
  if (!Object.hasOwn(item, "repoName")) {
    throw new Error(`invalid WORKSPACES_JSON (${key}): missing required field "repoName"`);
  }
  let repoOwner = null;
  let repoName = null;
  if (item.repoOwner === null && item.repoName === null) {
    repoOwner = null;
    repoName = null;
  } else if (typeof item.repoOwner === "string" && typeof item.repoName === "string") {
    repoOwner = item.repoOwner.trim();
    repoName = item.repoName.trim();
    if (!repoOwner || !REPO_SEGMENT_RE.test(repoOwner) || repoOwner === "." || repoOwner === "..") {
      throw new Error(`invalid WORKSPACES_JSON (${key}): invalid repoOwner ${JSON.stringify(item.repoOwner)}`);
    }
    if (!repoName || !REPO_SEGMENT_RE.test(repoName) || repoName === "." || repoName === "..") {
      throw new Error(`invalid WORKSPACES_JSON (${key}): invalid repoName ${JSON.stringify(item.repoName)}`);
    }
  } else {
    throw new Error(
      `invalid WORKSPACES_JSON (${key}): repoOwner and repoName must both be non-empty strings (or both null)`,
    );
  }

  const rawBase = requireNonEmptyString(item, "baseBranch", key);
  let baseBranch;
  try {
    baseBranch = assertBranchName(rawBase);
  } catch (err) {
    throw new Error(`invalid WORKSPACES_JSON (${key}): baseBranch ${err.message}`);
  }

  const cloneDir = validateCloneDir(item.cloneDir, key, workspacesDir);
  const gitUserName = requireNonEmptyString(item, "gitUserName", key);
  const gitUserEmail = requireNonEmptyString(item, "gitUserEmail", key);

  if (!Object.hasOwn(item, "profile") || !isPlainObject(item.profile)) {
    throw new Error(`invalid WORKSPACES_JSON (${key}): missing required object "profile"`);
  }
  for (const field of Object.keys(item.profile)) {
    if (!ALLOWED_PROFILE_KEYS.has(field)) {
      throw new Error(`invalid WORKSPACES_JSON (${key}): unknown profile field ${JSON.stringify(field)}`);
    }
  }
  const governance = item.profile.governance;
  if (governance !== "full" && governance !== "light") {
    throw new Error(
      `invalid WORKSPACES_JSON (${key}): profile.governance must be "full" or "light"`,
    );
  }

  const boolField = (name, fallback) => {
    const val = item.profile[name];
    if (val === undefined) return fallback;
    if (typeof val !== "boolean") {
      throw new Error(`invalid WORKSPACES_JSON (${key}): profile.${name} must be a boolean`);
    }
    return val;
  };
  const relFileField = (name, fallback) => {
    if (!Object.hasOwn(item.profile, name) || item.profile[name] === undefined) return fallback;
    const val = item.profile[name];
    if (val === null) return null;
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new Error(`invalid WORKSPACES_JSON (${key}): profile.${name} must be a non-empty string or null`);
    }
    const trimmed = val.trim();
    try {
      resolveWorkspacePath(cloneDir, trimmed);
    } catch (err) {
      throw new Error(`invalid WORKSPACES_JSON (${key}): profile.${name} (${err.message})`);
    }
    return trimmed;
  };

  const fullDefault = governance === "full";
  const relayTerms =
    item.profile.relayTerms === undefined || item.profile.relayTerms === null
      ? null
      : normalizeRelayTerms(item.profile.relayTerms, `invalid WORKSPACES_JSON (${key}): profile.relayTerms`);

  const profile = Object.freeze({
    governance,
    labels: boolField("labels", fullDefault),
    relay: boolField("relay", fullDefault),
    cf: boolField("cf", false),
    charterFile: relFileField("charterFile", "AGENTS.md"),
    mapFile: relFileField("mapFile", fullDefault ? "docs/MAP.md" : null),
    ...(relayTerms ? { relayTerms } : {}),
  });

  return Object.freeze({
    id: key,
    displayName,
    repoOwner,
    repoName,
    baseBranch,
    cloneDir,
    gitUserName,
    gitUserEmail,
    profile,
  });
}

export function parseWorkspacesJson(raw, workspacesDir = WORKSPACES_DIR) {
  if (typeof raw !== "string") {
    throw new Error("invalid WORKSPACES_JSON: expected a JSON string");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid WORKSPACES_JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error("invalid WORKSPACES_JSON: top-level value must be a JSON object");
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error("invalid WORKSPACES_JSON: at least one workspace is required");
  }
  const registry = {};
  for (const [key, item] of entries) {
    registry[key] = normalizeWorkspaceEntry(key, item, workspacesDir);
  }
  return Object.freeze(registry);
}

let cachedWorkspacesKey = null;
let cachedWorkspaces = null;

export function getWorkspaces(env) {
  const workspacesDir = resolveWorkspacesDir(env);
  const raw = env?.WORKSPACES_JSON;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    if (workspacesDir === WORKSPACES_DIR) return WORKSPACES;
    const derived = {};
    for (const [id, ws] of Object.entries(WORKSPACES)) {
      derived[id] = Object.freeze({ ...ws, cloneDir: `${workspacesDir}/${id}` });
    }
    return Object.freeze(derived);
  }
  if (typeof raw !== "string") {
    throw new Error("invalid WORKSPACES_JSON: expected a JSON string");
  }
  const cacheKey = `${workspacesDir}\0${raw}`;
  if (cacheKey === cachedWorkspacesKey && cachedWorkspaces) {
    return cachedWorkspaces;
  }
  const registry = parseWorkspacesJson(raw, workspacesDir);
  cachedWorkspacesKey = cacheKey;
  cachedWorkspaces = registry;
  return registry;
}

export function getWorkspace(id, env) {
  const registry = getWorkspaces(env);
  return typeof id === "string" && Object.hasOwn(registry, id) ? registry[id] : null;
}

export function repoSlug(ws) {
  return ws.repoOwner && ws.repoName ? `${ws.repoOwner}/${ws.repoName}` : null;
}

export function assertRepoConfigured(ws) {
  const slug = repoSlug(ws);
  if (!slug) {
    throw new Error(
      `workspace ${ws.id} is not configured yet: set repoOwner and repoName in WORKSPACES_JSON ` +
        `and add the repo to your GitHub App installation`,
    );
  }
  return slug;
}

export function isWorkersDevHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase();
  return h === "workers.dev" || h.endsWith(".workers.dev");
}

function configuredMainHost(env) {
  const raw = env?.MAIN_HOST;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error("invalid MAIN_HOST: expected a hostname string");
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (!HOSTNAME_RE.test(trimmed)) {
    throw new Error(
      `invalid MAIN_HOST: ${JSON.stringify(raw)} (expected a bare hostname such as "workbench.example.com")`,
    );
  }
  return trimmed;
}

function extractHostname(urlOrHost) {
  if (!urlOrHost) return "";
  if (typeof Request !== "undefined" && urlOrHost instanceof Request) {
    const headerHost = urlOrHost.headers.get("host")?.trim();
    if (headerHost) return headerHost.replace(/:\d+$/, "").toLowerCase();
    return new URL(urlOrHost.url).hostname.toLowerCase();
  }
  if (urlOrHost instanceof URL) return urlOrHost.hostname.toLowerCase();
  if (typeof urlOrHost === "string") {
    const s = urlOrHost.trim();
    if (!s) return "";
    if (s.includes("://")) return new URL(s).hostname.toLowerCase();
    return s.replace(/:\d+$/, "").toLowerCase();
  }
  return "";
}

// Resolve the main host: explicit env.MAIN_HOST when set, otherwise derived
// from the request Host / URL. On *.workers.dev (or localhost / apex domains),
// the request hostname itself is the main host; on a <workspace>.<domain>
// subdomain, workbench.<domain> is derived.
export function resolveMainHost(env, urlOrHost) {
  const explicit = configuredMainHost(env);
  if (explicit) return explicit;
  const workspaces = getWorkspaces(env);
  const hostname = extractHostname(urlOrHost);
  if (!hostname) return DEFAULT_MAIN_HOST;
  if (isWorkersDevHost(hostname)) return hostname;
  const parts = hostname.split(".");
  if (parts.length >= 3 && Object.hasOwn(workspaces, parts[0])) {
    return `workbench.${parts.slice(1).join(".")}`;
  }
  return hostname;
}

// Resolve which workspace a request URL pins. Returns
// { workspace, mode: "path"|"host", resourceUrl, metadataUrl } or null when
// the URL names no (known) workspace — callers must fail closed (404).
export function resolveWorkspaceRoute(url, env) {
  const workspaces = getWorkspaces(env);
  const explicitMain = configuredMainHost(env);
  const u = typeof url === "string" ? new URL(url) : url;
  const origin = u.origin;
  const hostname = u.hostname.toLowerCase();

  const pathMatch = u.pathname.match(/^\/mcp\/([a-z0-9][a-z0-9-]*)\/?$/);
  if (pathMatch) {
    const ws = Object.hasOwn(workspaces, pathMatch[1]) ? workspaces[pathMatch[1]] : null;
    if (!ws) return null;
    return {
      workspace: ws,
      mode: "path",
      resourceUrl: `${origin}/mcp/${ws.id}`,
      metadataUrl: `${origin}/.well-known/oauth-protected-resource/mcp/${ws.id}`,
    };
  }
  if (u.pathname === "/mcp" || u.pathname === "/mcp/") {
    if (isWorkersDevHost(hostname)) return null;
    const parts = hostname.split(".");
    if (parts.length < 3) return null;
    const mainHost = explicitMain || resolveMainHost(env, u);
    if (hostname === mainHost) return null;
    const hostLabel = parts[0];
    const parentDomain = parts.slice(1).join(".");
    if (explicitMain) {
      const mainParts = explicitMain.split(".");
      const expectedParents = new Set([explicitMain]);
      if (mainParts.length >= 3 && !isWorkersDevHost(explicitMain)) {
        expectedParents.add(mainParts.slice(1).join("."));
      }
      if (!expectedParents.has(parentDomain)) return null;
    }
    const ws = Object.hasOwn(workspaces, hostLabel) ? workspaces[hostLabel] : null;
    if (!ws) return null;
    return {
      workspace: ws,
      mode: "host",
      resourceUrl: `${origin}/mcp`,
      metadataUrl: `${origin}/.well-known/oauth-protected-resource/mcp`,
    };
  }
  return null;
}

// Which workspace does an OAuth `resource` indicator (RFC 8707) name?
// Accepts both the path form (.../mcp/<ws>) and the host form
// (<ws>.example.com/mcp). Returns the workspace id or null when the
// resource is absent/unrecognised (clients may omit it; the connector URL
// still pins the workspace, so absence is not an error — a *mismatch* is).
export function workspaceIdFromResource(resource, env) {
  if (typeof resource !== "string" || !resource) return null;
  let u;
  try { u = new URL(resource); } catch { return null; }
  const route = resolveWorkspaceRoute(u, env);
  return route ? route.workspace.id : null;
}

// --- worktrees -------------------------------------------------------------
// A worktree slug is a single path segment; anything else is rejected so a
// model-supplied slug can never traverse out of the allowlisted roots.
const WORKTREE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function assertWorktreeSlug(slug) {
  if (typeof slug !== "string" || !WORKTREE_SLUG_RE.test(slug) || slug.includes("..")) {
    throw new Error(`invalid worktree slug: ${JSON.stringify(slug)} (use e.g. "issue-42")`);
  }
  return slug;
}

// Root dir for a worktree of `ws`. location "internal" (default):
// <clone>/.worktrees/<slug> — Node module resolution walks up to the main
// clone's node_modules, so dependencies are shared (fine while
// package.json rarely changes). location "external":
// /data/home/workspaces/.worktrees/<workspace>/<slug> — fully separate tree; needs its
// own dependency install, the escape hatch for dependency-changing tasks.
export function worktreeRootDir(ws, slug, location = "internal", env) {
  assertWorktreeSlug(slug);
  if (location === "internal") return `${ws.cloneDir}/.worktrees/${slug}`;
  if (location === "external") return `${resolveWorkspacesDir(env)}/.worktrees/${ws.id}/${slug}`;
  throw new Error(`invalid worktree location: ${JSON.stringify(location)} (internal|external)`);
}

// Build the per-call context every tool receives. `worktreeArg` is the
// optional tool argument: a slug string, or undefined for the main clone.
// `locationArg` only matters with a slug. branch is filled in by tools
// that read it from git; it is part of the context shape from the start.
export function makeWorkspaceContext(ws, worktreeArg, locationArg, env) {
  if (worktreeArg === undefined || worktreeArg === null || worktreeArg === "") {
    return { workspace: ws, worktree: null, rootDir: ws.cloneDir, branch: null };
  }
  const slug = assertWorktreeSlug(worktreeArg);
  const location = locationArg || "internal";
  const rootDir = worktreeRootDir(ws, slug, location, env);
  return { workspace: ws, worktree: { slug, location, rootDir }, rootDir, branch: null };
}

export function contextBanner(ctx) {
  const wt = ctx.worktree ? ` worktree=${ctx.worktree.slug} (${ctx.worktree.location})` : "";
  return `[workbench workspace=${ctx.workspace.id}${wt} root=${ctx.rootDir}]`;
}

export function eventLogPath(ws, env) {
  return `${resolveHomeDir(env)}/.workbench-events-${ws.id}.jsonl`;
}

// Server instructions per workspace (returned from initialize).
export function instructionsForWorkspace(ws) {
  const slug = repoSlug(ws) || `${ws.id} (repo TODO)`;
  const base = ws.baseBranch;
  const common =
    `Cloud workspace "${ws.id}" (${slug}) on InstaBox ${MACHINE_NAME}, served by workbench-mcp. ` +
    `This connector is pinned to the ${ws.id} workspace; every tool call lands there. ` +
    `Optional worktree argument: pass a slug (e.g. "issue-42") to work in a git worktree ` +
    `of this repo instead of the main clone, and repeat the same slug on every later call ` +
    `for that task. First call after idle wakes the machine (~45s). Never push ${base}. `;
  if (ws.profile.governance === "full") {
    return common +
      `ISSUE WORKFLOW (implement/fix an issue): (1) FIRST call MUST be start_task with issue_number, branch ` +
      `and the files you expect to touch - it claims the issue, syncs origin/${base}, ` +
      `creates/resumes the branch (in a worktree when you pass a worktree slug) and returns the context bundle in one call. ` +
      `(2) Land ALL edits with ONE write_files call, never serial write_file calls. ` +
      `(3) Verify with ONE exec (tests/build chained with &&). ` +
      `(4) Close with ONE finish_task call (commit_message if dirty, signed pr_body containing ` +
      `Refs #N or Closes #N, relay_section with generation+1) - it commits, pushes, reuses/creates ` +
      `the PR, moves labels to s:review and updates the relay card. ` +
      `VIEW/REVIEW (view/review): FIRST call MUST be task_context with pr_number/issue_number and the ` +
      `files you expect to touch; a second task_context to fill in files you did not know about ` +
      `up front is allowed. ` +
      `When the owner asks for a workflow health check, your FIRST call MUST be health_check; ` +
      `diagnose from its bundle. ` +
      `Never serially cold-start with workspace_status/gh/read_file, and never write files one ` +
      `by one when write_files can batch them - tool steps and approval prompts are the budget. ` +
      `Reuse bundles from context afterwards instead of re-reading.`;
  }
  return common +
    `ISSUE WORKFLOW: (1) FIRST call MUST be start_task with issue_number, branch and the files ` +
    `you expect to touch - it syncs origin/${base}, creates/resumes the branch (in a worktree ` +
    `when you pass a worktree slug) and returns the context bundle in one call. ` +
    `(2) Land ALL edits with ONE write_files call. (3) Verify with ONE exec. ` +
    `(4) Close with ONE finish_task call (commit_message if dirty, signed pr_body containing ` +
    `Refs #N or Closes #N) - it commits, pushes and reuses/creates the PR. ` +
    `VIEW/REVIEW: FIRST call MUST be task_context. ` +
    `Never serially cold-start with workspace_status/gh/read_file - tool steps and approval ` +
    `prompts are the budget. Reuse bundles from context afterwards instead of re-reading.`;
}
