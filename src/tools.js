// MCP tool definitions + implementations (workbench multi-workspace).
//
// Every call carries a WorkspaceContext (project + rootDir + worktree)
// resolved by the router from the connector URL path or Host; the model
// never names the workspace. rootDir is the main clone, or a git worktree
// of it when the call passes a worktree slug. Every machine-touching call
// runs inside an InstaBox activity lease (wakes __MACHINE__ if
// idle-paused, released afterwards so it can sleep).
// create_pull_request with an explicit head branch never touches the
// machine, so it skips the lease rather than waking it for nothing.

import { createExecutorClient } from "./executor.js";
import { getInstallationToken, createPullRequest } from "./github.js";
import { resolveWorkspacePath, truncateOutput, assertBranchName, MAX_OUTPUT_BYTES } from "./util.js";
import {
  WORKSPACES, getWorkspaces, getWorkspace, getRelayTerms, repoSlug, assertRepoConfigured,
  makeWorkspaceContext, contextBanner, eventLogPath, resolveHomeDir, resolveWorkspacesDir, MACHINE_NAME,
} from "./workspaces.js";

export const MAX_EXEC_TIMEOUT = 300;
const WAKE_BUDGET_SECONDS = 90; // lease must also cover the ~45s wake

// Python excerpt helpers shared by the start_task / task_context / health_check /
// finish_task scripts running on the workspace machine. Defaults are English;
// workspaces can override headings, holder labels, and transfer matchers via
// profile.relayTerms (forwarded through WB_RELAY_TERMS). Exported for tests.
export const PY_BUNDLE_HELPERS = [
  "import os, json, re",
  "DEFAULT_RELAY_TERMS = {",
  "    'relayHeadings': ['Current relay'],",
  "    'crossHeadings': ['Cross-issue todo'],",
  "    'transferMarkers': ['[transfer', 'transfer #'],",
  "    'holderKeys': ['Current holder', 'holder'],",
  "    'transferPatterns': [r'moved to\\s*#\\d+', r'deferred[^\\n]{0,20}#\\d+', r'integration acceptance'],",
  "    'negationPatterns': [r'\\bno (?:cross-issue )?(?:transfer|todo)s?\\b'],",
  "}",
  "def load_relay_terms():",
  "    cfg = {k: list(v) for k, v in DEFAULT_RELAY_TERMS.items()}",
  "    raw = (os.environ.get('WB_RELAY_TERMS') or '').strip()",
  "    if raw:",
  "        over = json.loads(raw)",
  "        if not isinstance(over, dict):",
  "            raise ValueError('WB_RELAY_TERMS must be a JSON object')",
  "        for k, v in over.items():",
  "            if k in cfg and isinstance(v, list):",
  "                cfg[k] = [str(x).strip() for x in v if str(x).strip()]",
  "    cfg['relayHeadings'] = [re.sub(r'^#+\\s*', '', h).strip() for h in cfg['relayHeadings'] if re.sub(r'^#+\\s*', '', h).strip()] or list(DEFAULT_RELAY_TERMS['relayHeadings'])",
  "    cfg['crossHeadings'] = cfg['crossHeadings'] or list(DEFAULT_RELAY_TERMS['crossHeadings'])",
  "    return cfg",
  "TERMS = load_relay_terms()",
  "def cap(t, n):",
  "    t = t or ''",
  "    return t if len(t) <= n else t[:n] + '\\n...[sliced %d chars]' % (len(t) - n)",
  "def cap_tail(t, n):",
  "    t = t or ''",
  "    if len(t) <= n: return t",
  "    head = max(300, n // 3); tail = n - head - 40",
  "    return t[:head] + '\\n...[sliced %d chars]...\\n' % (len(t) - head - tail) + t[-tail:]",
  "def relay_section(t):",
  "    t = t or ''",
  "    alts = '|'.join(re.escape(h) for h in TERMS['relayHeadings'] if h)",
  "    if alts:",
  "        matches = list(re.finditer(r'(?m)^##[ \\t]+(?:' + alts + r')', t))",
  "        if matches: return t[matches[-1].start():]",
  "    for mk in [*TERMS['relayHeadings'], *TERMS['crossHeadings'], *TERMS['transferMarkers']]:",
  "        if not mk: continue",
  "        i = t.rfind(mk)",
  "        if i >= 0: return t[i:]",
  "    return ''",
  "def relay_holder(t):",
  "    t = t or ''",
  "    alts = '|'.join(re.escape(k) for k in TERMS['holderKeys'] if k)",
  "    if not alts: return ''",
  "    m = re.search(r'(?im)^[ \\t]*(?:[-*][ \\t]*)?(?:\\*\\*)?(?:' + alts + r')(?:\\*\\*)?[ \\t]*[:' + chr(0xff1a) + r'][ \\t]*(.+)$', t)",
  "    return m.group(1).strip() if m else ''",
  "def body_excerpt(t, n=3000):",
  "    t = t or ''",
  "    if len(t) <= n: return t",
  "    tail = relay_section(t)",
  "    if not tail: return cap(t, n)",
  "    tail = cap_tail(tail, 2200)",
  "    head_n = max(600, n - len(tail) - 80)",
  "    return t[:head_n] + '\\n...[middle sliced; relay/cross-issue section preserved below]...\\n' + tail",
  "def cross_section(t, n=1500):",
  "    t = t or ''",
  "    # Anchor on the list/heading form first: a later prose mention of",
  "    # the cross-issue heading must not slice off the checklist above it.",
  "    alts = '|'.join(re.escape(h) for h in TERMS['crossHeadings'] if h)",
  "    m = re.search(r'(?im)^[ \\t]*(?:[-*][ \\t]*)?(?:#{1,6}[ \\t]*)?(?:\\*\\*)?(?:' + alts + r')', t) if alts else None",
  "    i = m.start() if m else -1",
  "    if i < 0:",
  "        for mk in [*TERMS['crossHeadings'], *TERMS['transferMarkers']]:",
  "            if not mk: continue",
  "            i = t.rfind(mk)",
  "            if i >= 0: break",
  "        if i < 0: return ''",
  "    return cap_tail(t[i:], n)",
  "def is_transfer_text(b):",
  "    s = b or ''",
  "    # Strip negations first so a clean PR does not flood the report.",
  "    for neg in TERMS['negationPatterns']:",
  "        if neg: s = re.sub('(?i)' + neg, '', s)",
  "    parts = [re.escape(x) for x in [*TERMS['transferMarkers'], *TERMS['crossHeadings']] if x] + [p for p in TERMS['transferPatterns'] if p]",
  "    if not parts: return False",
  "    return bool(re.search('(?i)(?:' + '|'.join(parts) + ')', s))",
];

const BASE_TOOLS = [
  {
    name: "init_workspace",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      "Initialise the workspace on __MACHINE__ if needed: clone __REPO__ " +
      "(short-lived GitHub App token, never stored on the machine) and set git identity. " +
      "No-op if the repo is already cloned. Run npm ci afterwards with exec if needed.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "workspace_status",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      "Wake the cloud workspace (InstaBox __MACHINE__) and report the __WORKSPACE__ " +
      "repo state: current branch, git status, last 3 commits, node version. " +
      "Status query only: for a PR/issue task your first call is start_task (implement/fix an issue) " +
      "or task_context (view/review), not this. The first call after idle can take ~45s to wake.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "start_task",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      "MUST be your first call when you are about to implement/fix an Issue (claim-and-implement). " +
      "ONE call does the whole cold start: guards first (issue open, not s:blocked/s:review, " +
      "clean workspace, target branch not already existing locally; any guard prints STOP: " +
      "and makes NO writes), then claims the issue (s:ready -> s:doing), fetches origin/master, " +
      "creates the branch from it (or resumes if already on it), and returns the bundle: " +
      "charter AGENTS.md + start report + issue body/comments (relay card ## Current relay and " +
      "cross-issue items preserved) + docs/MAP.md + ADR filename index + repo label list + " +
      "recent merged-PR Refs/Closes style + named files. Pass the files you expect to touch; " +
      "reserve tool steps for editing/commit/push/comment.",
    inputSchema: {
      type: "object",
      properties: {
        issue_number: { type: "integer", minimum: 1, description: "Issue to claim and implement" },
        branch: { type: "string", description: "New branch to create from origin/master (never master/main); if already on it, resumes" },
        files: {
          type: "array", items: { type: "string" }, maxItems: 8,
          description: "Repo-relative files you expect to touch (each capped ~4k chars)",
        },
        include_charter: { type: "boolean", description: "Include AGENTS.md charter excerpt (default true)" },
      },
      required: ["issue_number", "branch"],
      additionalProperties: false,
    },
  },
  {
    name: "task_context",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      "First call for view/review/PR tasks (to implement/fix an Issue, use start_task instead). " +
      "Cold-start bundle in ONE call: workspace status + PR/issue fields + latest " +
      "review/issue comments (sliced server-side, relay card ## Current relay and cross-issue " +
      "transfer items always preserved) + repo charter (AGENTS.md) + " +
      "named files, gathered on __MACHINE__ and returned compact. Use this FIRST for " +
      "a view/review task instead of serial workspace_status/gh/read_file calls, " +
      "to save tool steps and context tokens; reserve steps for commit/push/comment. " +
      "A second task_context call to fill in files you did not know about up front is fine; " +
      "serial read_file cold starts are not.",
    inputSchema: {
      type: "object",
      properties: {
        pr_number: { type: "integer", minimum: 1, description: "PR to include (fields, body, latest comments/reviews)" },
        issue_number: { type: "integer", minimum: 1, description: "Issue to include (fields, body, latest comments)" },
        files: {
          type: "array", items: { type: "string" }, maxItems: 8,
          description: "Repo-relative files to include (each capped ~4k chars)",
        },
        include_charter: { type: "boolean", description: "Include AGENTS.md charter excerpt (default true)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "health_check",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      "MUST be your first call when the owner asks for a workflow health check. " +
      "One-call aggregate: recent PR review rounds, open Issue relay cards (rN, holder, " +
      "stall time, cross-issue transfer items in full), cross-issue transfers found in " +
      "recently merged PR reviews/comments, label distribution, merged-Refs-but-unclosed items, file rework " +
      "hotspots, bridge/workspace state and bridge tool-event log summary. " +
      "Read-only; diagnose process bottlenecks from this bundle.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 90, description: "Lookback window, default 14" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "exec",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      "Run a shell command (bash -lc) in the __WORKSPACE__ workspace on __MACHINE__. " +
      "cwd is locked to the workspace (optional relative subdir). Use for git, " +
      "npm test/build, grep, etc. Output is truncated to ~30KB; timeout max 300s.",
    inputSchema: {
      type: "object",
      properties: {
        cmd: { type: "string", description: "Shell command to run" },
        subdir: { type: "string", description: "Optional relative subdirectory of the workspace to run in" },
        timeout_seconds: { type: "integer", minimum: 1, maximum: MAX_EXEC_TIMEOUT, description: "Default 60, max 300" },
      },
      required: ["cmd"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Read a UTF-8 text file from the __WORKSPACE__ workspace (path relative to repo root). Truncated to ~30KB.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Repo-relative path, e.g. src/app/page.tsx" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description: "Write (overwrite) a UTF-8 text file in the __WORKSPACE__ workspace, creating parent directories. Path relative to repo root, max 1MiB.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative path" },
        content: { type: "string", description: "Full new file content" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "write_files",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description:
      "Write (overwrite) up to 12 UTF-8 text files in ONE call, creating parent directories. " +
      "Use this to land all edits for a task instead of serial write_file calls (saves tool steps " +
      "and approval prompts). Every path is validated inside the workspace and duplicates are " +
      "rejected before anything is written. Each file max 1MiB, total max 2MiB. " +
      "Returns each path with its byte count.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          maxItems: 12,
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Repo-relative path" },
              content: { type: "string", description: "Full new file content" },
            },
            required: ["path", "content"],
            additionalProperties: false,
          },
          description: "Files to write: [{path, content}], at most 12",
        },
      },
      required: ["files"],
      additionalProperties: false,
    },
  },
  {
    name: "finish_task",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      "Finish an Issue task in ONE call: optionally commit a dirty workspace (only when " +
      "commit_message is given; dirty without it STOPs), push the current branch (master/main " +
      "refused), reuse or create the PR against master, move issue labels to s:review " +
      "(s:blocked is preserved, never overridden), and optionally replace the issue body's " +
      "## Current relay relay section (generation must advance by exactly 1 and keep the Cross-issue todo line; " +
      "expected_relay_generation guards against concurrent relay writes). pr_body first line MUST " +
      "be a signature like [gemini-app/<model> · <head-SHA7>] (never [owner) and the body MUST " +
      "contain Refs #<issue> or Closes #<issue>; both are checked before any push. Idempotent: " +
      "re-running does not duplicate the PR, label change, or relay update. Returns a report of " +
      "commit/push/PR/labels/relay; on failure it reports exactly how far it got.",
    inputSchema: {
      type: "object",
      properties: {
        issue_number: { type: "integer", minimum: 1, description: "Issue this task implements" },
        pr_title: { type: "string", description: "PR title (used only if a new PR is created)" },
        pr_body: {
          type: "string",
          description: "PR body; first line must be a [client/model · SHA7] signature (never [owner) and body must contain Refs #<issue> or Closes #<issue>",
        },
        commit_message: { type: "string", description: "If the workspace is dirty, git add -A and commit with this message; dirty without it STOPs" },
        relay_section: {
          type: "string",
          description: "Optional complete new relay section starting with ## Current relay, containing the Cross-issue todo line and generation r<old+1> (r1 if no card yet)",
        },
        expected_relay_generation: {
          type: "integer", minimum: 0,
          description: "Optional guard: current relay generation you based relay_section on (0 = no card yet); mismatch STOPs before push",
        },
      },
      required: ["issue_number", "pr_title", "pr_body"],
      additionalProperties: false,
    },
  },
  {
    name: "git_push_branch",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      "Push the current branch of the workspace repo to GitHub (__REPO__). " +
      "Refuses to push master/main (merging to master deploys production). " +
      "Commit first with exec; this only pushes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "gh",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      "Run the GitHub CLI (gh) in the workspace with a short-lived GitHub App token " +
      "injected as GH_TOKEN for this call only. Use for the repo collaboration spec, " +
      "e.g. args [\"pr\",\"view\",\"36\",\"--json\",\"state,isDraft,headRefOid\"], " +
      "issue view/comment, pr checks. Repo is __REPO__ (cwd is the clone).",
    inputSchema: {
      type: "object",
      properties: {
        args: { type: "array", items: { type: "string" }, description: "gh arguments, without the leading 'gh'" },
      },
      required: ["args"],
      additionalProperties: false,
    },
  },
  {
    name: "cf",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      "Run the Cloudflare cf CLI in the workspace with a scoped API token injected " +
      "for this call only. For Worker/Pages config work in PRs, e.g. args " +
      "[\"workers\",\"list\"], [\"pages\",\"deployments\",\"list\",\"...\"]. " +
      "Deploying or changing DNS/env is a production change: only when the owner " +
      "explicitly instructed it (repo charter four-way separation).",
    inputSchema: {
      type: "object",
      properties: {
        args: { type: "array", items: { type: "string" }, description: "cf arguments, without the leading 'cf'" },
      },
      required: ["args"],
      additionalProperties: false,
    },
  },
  {
    name: "create_pull_request",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: "Open a pull request on __REPO__. head defaults to the workspace's current branch, base defaults to master.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        head: { type: "string", description: "Source branch; default: current workspace branch" },
        base: { type: "string", description: "Target branch; default master" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "remove_worktree",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description:
      "Remove a git worktree of this workspace (git worktree remove + prune), e.g. after its PR merged. " +
      "Pass the same worktree slug (and worktree_location if external) used to create it. " +
      "Refuses to remove a dirty worktree unless force is true; the branch itself is kept.",
    inputSchema: {
      type: "object",
      properties: {
        worktree: { type: "string", description: "Worktree slug to remove, e.g. issue-42" },
        worktree_location: { type: "string", enum: ["internal", "external"], description: "Where the worktree lives (default internal)" },
        force: { type: "boolean", description: "Force removal even if dirty (default false)" },
      },
      required: ["worktree"],
      additionalProperties: false,
    },
  },
];

const WORKTREE_PROP = {
  type: "string",
  description: "Optional git worktree slug (e.g. issue-42): run in that worktree of this repo instead of the main clone. Repeat the same slug on every call for the task.",
};
const WORKTREE_LOCATION_PROP = {
  type: "string",
  enum: ["internal", "external"],
  description: "Worktree location: internal = <repo>/.worktrees/<slug> (default, shares node_modules), external = /data/home/worktrees/<workspace>/<slug> (separate tree)",
};
const WORKTREE_TOOLS = new Set([
  "workspace_status", "start_task", "task_context", "health_check", "exec",
  "read_file", "write_file", "write_files", "finish_task", "git_push_branch",
  "gh", "cf", "create_pull_request",
]);

// Tool list for one workspace: cf filtered by profile, descriptions
// parameterised, worktree argument added where it makes sense.
export function toolsForWorkspace(ws) {
  const slug = repoSlug(ws) || ws.id;
  const terms = getRelayTerms(ws);
  const relayHeading = `## ${terms.relayHeadings[0]}`;
  const crossHeading = terms.crossHeadings[0];
  return BASE_TOOLS
    .filter((t) => t.name !== "cf" || ws.profile.cf)
    .map((t) => {
      const tool = structuredClone(t);
      tool.description = tool.description
        .replaceAll("__MACHINE__", MACHINE_NAME)
        .replaceAll("__REPO__", slug)
        .replaceAll("__WORKSPACE__", ws.id)
        .replaceAll("origin/master", `origin/${ws.baseBranch}`)
        .replaceAll("against master", `against ${ws.baseBranch}`)
        .replaceAll("base defaults to master", `base defaults to ${ws.baseBranch}`)
        .replaceAll("## Current relay", relayHeading)
        .replaceAll("Cross-issue todo", crossHeading);
      if (tool.inputSchema?.properties?.relay_section?.description) {
        tool.inputSchema.properties.relay_section.description =
          tool.inputSchema.properties.relay_section.description
            .replaceAll("## Current relay", relayHeading)
            .replaceAll("Cross-issue todo", crossHeading);
      }
      if (WORKTREE_TOOLS.has(tool.name)) {
        tool.inputSchema.properties.worktree = structuredClone(WORKTREE_PROP);
        tool.inputSchema.properties.worktree_location = structuredClone(WORKTREE_LOCATION_PROP);
      }
      return tool;
    });
}

// Default export kept for tests/callers that want the full-governance list.
export const TOOLS = toolsForWorkspace(WORKSPACES["project-a"]);

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function formatExecResult(result) {
  const stdout = truncateOutput(result.stdout || "", 20 * 1024);
  const stderr = truncateOutput(result.stderr || "", 10 * 1024);
  const lines = [`exitCode: ${result.exitCode}${result.timedOut ? " (timed out, killed)" : ""}`];
  if (stdout.text) lines.push(`--- stdout ---\n${stdout.text}`);
  if (stderr.text) lines.push(`--- stderr ---\n${stderr.text}`);
  if (!stdout.text && !stderr.text) lines.push("(no output)");
  return { text: lines.join("\n"), isError: result.exitCode !== 0 };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function wbEnvs(ws) {
  const envs = {
    WB_REPO: repoSlug(ws) || "",
    WB_BASE: ws.baseBranch,
    WB_LABELS: ws.profile.labels ? "1" : "0",
    WB_RELAY: ws.profile.relay ? "1" : "0",
    WB_CHARTER: ws.profile.charterFile || "AGENTS.md",
    WB_MAP: ws.profile.mapFile || "",
  };
  if (ws.profile.relayTerms) {
    envs.WB_RELAY_TERMS = JSON.stringify(getRelayTerms(ws));
  }
  return envs;
}

async function currentBranch(client) {
  const result = await client.exec({ cmd: "git branch --show-current", timeoutSeconds: 30 });
  if (result.exitCode !== 0) {
    throw new Error(`git branch failed (workspace initialised?): ${(result.stderr || "").slice(0, 300)}`);
  }
  const branch = (result.stdout || "").trim();
  if (!branch) throw new Error("workspace is in detached HEAD state; check out a branch first");
  return assertBranchName(branch);
}

async function ensureGh(client, parent) {
  const check = await client.exec({
    cmd: 'export PATH="$HOME/.local/bin:$PATH"; command -v gh >/dev/null && gh --version | head -1 || echo missing',
    cwd: parent,
    timeoutSeconds: 30,
  });
  if (!(check.stdout || "").includes("missing")) return `gh ready (${(check.stdout || "").trim()})`;
  const install = await client.exec({
    cmd: [
      "set -e",
      "mkdir -p $HOME/.local/bin /tmp/gh-install",
      "VER=$(curl -fsSL https://api.github.com/repos/cli/cli/releases/latest | grep -o '\"tag_name\": \"v[0-9.]*\"' | head -1 | cut -d'v' -f2)",
      "curl -fsSL https://github.com/cli/cli/releases/download/v$VER/gh_${VER}_linux_amd64.tar.gz -o /tmp/gh.tar.gz",
      "tar -xzf /tmp/gh.tar.gz -C /tmp/gh-install --strip-components=1",
      "cp /tmp/gh-install/bin/gh $HOME/.local/bin/gh",
      "$HOME/.local/bin/gh --version | head -1",
    ].join(" && "),
    cwd: parent,
    timeoutSeconds: 300,
  });
  const { text, isError } = formatExecResult(install);
  return isError ? `gh install failed: ${text}` : `gh installed (${(install.stdout || "").trim()})`;
}

async function ensureCf(client, parent) {
  const check = await client.exec({
    cmd: 'export PATH="$HOME/.local/bin:$PATH"; command -v cf >/dev/null && echo present || echo missing',
    cwd: parent,
    timeoutSeconds: 30,
  });
  if (!(check.stdout || "").includes("missing")) return "cf ready";
  const install = await client.exec({
    cmd: "npm install -g --prefix $HOME/.local cf@latest >/dev/null 2>&1 && $HOME/.local/bin/cf --version | head -1",
    cwd: parent,
    timeoutSeconds: 300,
  });
  const { text, isError } = formatExecResult(install);
  return isError ? `cf install failed: ${text}` : `cf installed (${(install.stdout || "").trim()})`;
}

const REPO_TOOLS = new Set([
  "init_workspace", "start_task", "task_context", "health_check",
  "finish_task", "git_push_branch", "gh", "create_pull_request",
]);

async function callToolInner(name, args, env, deps, ctx) {
  const ws = ctx.workspace;
  const homeDir = resolveHomeDir(env);
  const workspacesDir = resolveWorkspacesDir(env);
  const client = createExecutorClient(env, { ...deps, workspaceDir: ctx.rootDir });
  if (deps.client) client.workspaceDir = ctx.rootDir;
  args = args || {};
  if (name === "cf" && !ws.profile.cf) {
    throw new Error(`cf tool is not enabled for workspace ${ws.id}`);
  }
  if (REPO_TOOLS.has(name)) assertRepoConfigured(ws);
  switch (name) {
    case "init_workspace": {
      return client.withLease(390, async () => {
        const parent = ws.cloneDir.replace(/\/[^/]+$/, "") || "/";
        const check = await client.exec({
          cmd: `test -d ${shQuote(`${ws.cloneDir}/.git`)} && echo exists || echo missing`,
          cwd: parent,
          timeoutSeconds: 30,
        });
        if ((check.stdout || "").includes("exists")) {
          const gh = await ensureGh(client, parent);
          const cf = ws.profile.cf ? await ensureCf(client, parent) : "cf disabled for this workspace";
          return textResult(`${contextBanner(ctx)}\nworkspace already initialised; ${gh}; ${cf}; call workspace_status`);
        }
        const token = await getInstallationToken(env, deps, ws.repoOwner);
        const result = await client.exec({
          cmd:
            `git -c credential.helper='!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f' ` +
            `clone ${shQuote(`https://github.com/${ws.repoOwner}/${ws.repoName}.git`)} ${shQuote(ws.cloneDir)} && ` +
            `cd ${shQuote(ws.cloneDir)} && git config user.name ${shQuote(ws.gitUserName)} && ` +
            `git config user.email ${shQuote(ws.gitUserEmail)} && git log -1 --oneline`,
          cwd: parent,
          envs: { GITHUB_TOKEN: token },
          timeoutSeconds: 300,
          noHistory: true,
        });
        const { text, isError } = formatExecResult(result);
        if (isError) return textResult(text, true);
        const gh = await ensureGh(client, parent);
        const cf = ws.profile.cf ? await ensureCf(client, parent) : "cf disabled for this workspace";
        return textResult(`${contextBanner(ctx)}\ncloned ${ws.repoOwner}/${ws.repoName} into ${ws.cloneDir}; ${gh}; ${cf}\n${text}`);
      });
    }

    case "workspace_status": {
      return client.withLease(180, async () => {
        const result = await client.exec({
          cmd: [
            "echo \"workspace: $(pwd)\"",
            "echo \"branch: $(git branch --show-current)\"",
            "git status --short --branch",
            "echo '--- last commits ---'",
            "git log -3 --oneline",
            "echo \"node: $(node --version 2>/dev/null || echo missing)\"",
          ].join(" && "),
          timeoutSeconds: 60,
        });
        const { text, isError } = formatExecResult(result);
        return textResult(
          `${contextBanner(ctx)}\n` + (isError ? `${text}\n\nWorkspace may not be initialised yet; run init_workspace first.` : text),
          isError,
        );
      });
    }

    case "start_task": {
      // All validation before any API call / lease.
      const issue = args.issue_number;
      if (!Number.isInteger(issue) || issue < 1) throw new Error("issue_number (positive integer) is required");
      if (typeof args.branch !== "string" || args.branch.length === 0) throw new Error("branch is required");
      const branch = assertBranchName(args.branch);
      if (branch === "master" || branch === "main") {
        throw new Error(`refusing to start a task on ${branch}: work on a branch and open a PR`);
      }
      const files = args.files || [];
      if (!Array.isArray(files) || files.length > 8 || files.some((f) => typeof f !== "string")) {
        throw new Error("files must be a string array of at most 8 paths");
      }
      for (const f of files) resolveWorkspacePath(ctx.rootDir, f); // escape check
      return client.withLease(300, async () => {
        const token = await getInstallationToken(env, deps, ws.repoOwner);
        if (ctx.worktree) {
          // Create the worktree if needed (resume if it already exists; the
          // bundle script then guards branch/dirty state inside it). The
          // main clone stays on its base branch, untouched. Internal
          // worktrees are kept out of git status via .git/info/exclude.
          const wt = ctx.worktree;
          const prep = await client.exec({
            cmd: [
              `mkdir -p ${workspacesDir}/.worktrees/${ws.id}`,
              wt.location === "internal"
                ? `grep -qxF '.worktrees/' ${ws.cloneDir}/.git/info/exclude 2>/dev/null || echo '.worktrees/' >> ${ws.cloneDir}/.git/info/exclude`
                : "true",
              `if [ -d ${wt.rootDir} ]; then echo exists; else git -C ${ws.cloneDir} -c credential.helper='!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f' fetch origin ${ws.baseBranch} && git -C ${ws.cloneDir} worktree add -b ${branch} ${wt.rootDir} origin/${ws.baseBranch} 2>/dev/null || git -C ${ws.cloneDir} worktree add ${wt.rootDir} ${branch}; fi`,
            ].join(" && "),
            cwd: homeDir,
            envs: { GITHUB_TOKEN: token },
            timeoutSeconds: 180,
            noHistory: true,
          });
          if (prep.exitCode !== 0) {
            const { text } = formatExecResult(prep);
            return textResult(`${contextBanner(ctx)}\nSTOP: worktree preparation failed (no label claimed):\n${text}`, true);
          }
        }
        // One exec: guards (all reads) first, writes only after every guard
        // passes, then the bundle. Issue/branch/files travel via env, the
        // token only via envs (GH_TOKEN for gh, GITHUB_TOKEN for the git
        // credential helper, same pattern as git_push_branch/init_workspace);
        // neither is interpolated into the command string.
        const script = [
          "import os, json, subprocess, pathlib, re, sys",
          "def run(c):",
          "    return subprocess.run(c, text=True, capture_output=True)",
          "def stop(msg):",
          "    print('STOP: ' + msg); sys.exit(1)",
          ...PY_BUNDLE_HELPERS,
          "issue = os.environ.get('ST_ISSUE') or ''",
          "branch = os.environ.get('ST_BRANCH') or ''",
          "repo = os.environ.get('WB_REPO') or ''",
          "base_branch = os.environ.get('WB_BASE') or 'master'",
          "labels_on = os.environ.get('WB_LABELS') == '1'",
          "relay_on = os.environ.get('WB_RELAY') == '1'",
          "# --- guards: reads only, no writes until every guard passes ---",
          "r = run(['gh', 'issue', 'view', issue, '--json', 'number,title,state,labels,body'])",
          "if r.returncode:",
          "    stop('gh issue view #%s failed (no writes made): %s' % (issue, cap((r.stderr or r.stdout or '').strip(), 500)))",
          "try:",
          "    d = json.loads(r.stdout)",
          "except Exception:",
          "    stop('could not parse gh issue view #%s output (no writes made): %s' % (issue, cap(r.stdout or '', 500)))",
          "labels = [l.get('name') for l in (d.get('labels') or [])]",
          "if (d.get('state') or '').upper() != 'OPEN':",
          "    stop('issue #%s is %s, not open; not claiming it (no writes made)' % (issue, d.get('state')))",
          "if labels_on and 's:blocked' in labels:",
          "    stop('issue #%s is s:blocked; resolve the blocker first, not claiming it (no writes made)' % issue)",
          "if labels_on and 's:review' in labels:",
          "    stop('issue #%s is s:review (already in review); not re-claiming it (no writes made)' % issue)",
          "r = run(['git', 'status', '--porcelain'])",
          "if r.returncode:",
          "    stop('git status failed (workspace initialised? no writes made): %s' % cap((r.stderr or '').strip(), 500))",
          "dirty = [l for l in (r.stdout or '').splitlines() if l.strip()]",
          "if dirty:",
          "    stop('workspace is dirty (%d paths); refusing to claim/switch branches (no writes made):\\n%s%s' % (len(dirty), '\\n'.join(dirty[:10]), '\\n... and %d more' % (len(dirty) - 10) if len(dirty) > 10 else ''))",
          "current = (run(['git', 'branch', '--show-current']).stdout or '').strip()",
          "if not current:",
          "    stop('workspace is in detached HEAD state; check out a branch manually first (no writes made)')",
          "resume = current == branch",
          "if not resume and run(['git', 'show-ref', '--verify', '--quiet', 'refs/heads/' + branch]).returncode == 0:",
          "    stop('local branch %s already exists but current branch is %s; refusing to reuse it blindly - confirm manually, or check it out yourself and re-run start_task to resume (no writes made)' % (branch, current))",
          "# --- writes start here: fetch, checkout (unless resume), claim label ---",
          "helper = '!f() { echo username=x-access-token; echo \"password=$GITHUB_TOKEN\"; }; f'",
          "r = run(['git', '-c', 'credential.helper=' + helper, 'fetch', 'origin', base_branch])",
          "if r.returncode:",
          "    stop('git fetch origin %s failed;' % base_branch + ' branch and labels unchanged: %s' % cap((r.stderr or r.stdout or '').strip(), 500))",
          "if not resume:",
          "    r = run(['git', '-c', 'credential.helper=' + helper, 'ls-remote', '--heads', 'origin', 'refs/heads/' + branch])",
          "    if r.returncode:",
          "        stop('git ls-remote for branch %s failed; branch and labels unchanged: %s' % (branch, cap((r.stderr or r.stdout or '').strip(), 500)))",
          "    if (r.stdout or '').strip():",
          "        stop('remote branch %s already exists on origin but is not checked out locally; refusing to create a divergent local branch (labels unchanged) - check it out manually and re-run start_task to resume' % branch)",
          "base = (run(['git', 'rev-parse', 'origin/' + base_branch]).stdout or '').strip()",
          "report = []",
          "if resume:",
          "    head = (run(['git', 'rev-parse', 'HEAD']).stdout or '').strip()",
          "    counts = (run(['git', 'rev-list', '--left-right', '--count', 'HEAD...origin/' + base_branch]).stdout or '').split()",
          "    ahead = counts[0] if len(counts) > 0 else '?'; behind = counts[1] if len(counts) > 1 else '?'",
          "    report.append('mode: resume (already on %s; no branch switch, no reset)' % branch)",
          "    report.append('HEAD: %s (ahead %s / behind %s vs origin/%s %s)' % (head, ahead, behind, base_branch, base))",
          "else:",
          "    r = run(['git', 'checkout', '-b', branch, 'origin/' + base_branch])",
          "    if r.returncode:",
          "        stop('git checkout -b %s origin/%s failed after fetch; labels unchanged: %s' % (branch, base_branch, cap((r.stderr or r.stdout or '').strip(), 500)))",
          "    report.append('mode: new branch %s created from origin/%s' % (branch, base_branch))",
          "    report.append('base commit: %s' % base)",
          "if not labels_on:",
          "    report.append('claim: labels disabled for this workspace; issue label unchanged')",
          "elif 's:doing' in labels and 's:ready' in labels:",
          "    r = run(['gh', 'issue', 'edit', issue, '--remove-label', 's:ready'])",
          "    if r.returncode:",
          "        report.append('PARTIAL: branch %s is checked out and issue #%s is s:doing, but removing the stale s:ready label FAILED; fix manually with the gh tool. Error: %s' % (branch, issue, cap((r.stderr or r.stdout or '').strip(), 500)))",
          "    else:",
          "        report.append('claim: issue #%s already s:doing; removed stale s:ready' % issue)",
          "elif 's:doing' in labels:",
          "    report.append('claim: issue #%s already s:doing; label unchanged' % issue)",
          "else:",
          "    edit = ['gh', 'issue', 'edit', issue]",
          "    if 's:ready' in labels: edit += ['--remove-label', 's:ready']",
          "    edit += ['--add-label', 's:doing']",
          "    r = run(edit)",
          "    if r.returncode:",
          "        report.append('PARTIAL: branch %s is checked out but the label change FAILED; issue #%s is NOT claimed yet (labels still %s). Fix manually with the gh tool: gh issue edit %s %s--add-label s:doing. Error: %s' % (branch, issue, ','.join(labels) or '(none)', issue, '--remove-label s:ready ' if 's:ready' in labels else '', cap((r.stderr or r.stdout or '').strip(), 500)))",
          "    elif 's:ready' in labels:",
          "        report.append('claim: issue #%s s:ready -> s:doing' % issue)",
          "    else:",
          "        report.append('claim: issue #%s had no s:ready label; added s:doing only' % issue)",
          "# --- bundle (charter first: maximises provider prompt-cache prefix hits) ---",
          "out = []",
          "if os.environ.get('ST_CHARTER') == '1':",
          "    p = pathlib.Path(os.environ.get('WB_CHARTER') or 'AGENTS.md')",
          "    out.append('## charter AGENTS.md (excerpt)\\n' + (cap(p.read_text(errors='replace'), 6000) if p.exists() else '(no AGENTS.md)'))",
          "out.append('## start_task report\\n' + '\\n'.join(report))",
          "body = d.pop('body', '') or ''",
          "out.append('## Issue #%s\\n%s\\n--- body ---\\n%s' % (issue, json.dumps(d, ensure_ascii=False), body_excerpt(body, 3000)))",
          "r = run(['gh', 'api', 'repos/%s/issues/%s/comments?per_page=100' % (repo, issue)])",
          "try:",
          "    items = json.loads(r.stdout)[-2:]",
          "    txt = '\\n'.join('[%s %s] %s' % (i.get('created_at',''), (i.get('user') or {}).get('login',''), body_excerpt(i.get('body') or '', 2500)) for i in items)",
          "    out.append('## latest Issue comments (last %d)\\n%s' % (len(items), txt or '(none)'))",
          "except Exception:",
          "    out.append('## latest Issue comments\\n%s' % cap((r.stdout or r.stderr or ''), 1500))",
          "map_name = os.environ.get('WB_MAP')",
          "p = pathlib.Path(map_name if map_name is not None and map_name != '' else 'docs/MAP.md')",
          "out.append('## map\\n' + (cap(p.read_text(errors='replace'), 4000) if p.exists() else '(no map file)'))",
          "tracked = (run(['git', 'ls-files']).stdout or '').splitlines()",
          "adrs = [f for f in tracked if f.startswith('docs/decisions/') or 'adr' in f.lower()]",
          "out.append('## ADR index (filenames only; read the relevant one with read_file)\\n' + (cap('\\n'.join(adrs), 2000) if adrs else '(no ADR files found)'))",
          "r = run(['gh', 'label', 'list', '--limit', '100', '--json', 'name'])",
          "try:",
          "    names = [l.get('name') for l in json.loads(r.stdout)]",
          "    out.append('## repo labels\\n' + (', '.join(names) or '(none)'))",
          "except Exception:",
          "    out.append('## repo labels\\n(unavailable: %s)' % cap((r.stderr or r.stdout or '').strip(), 500))",
          "r = run(['gh', 'pr', 'list', '--state', 'merged', '--limit', '5', '--json', 'number,body'])",
          "refs = []",
          "try:",
          "    for pr in json.loads(r.stdout):",
          "        for line in (pr.get('body') or '').splitlines():",
          "            if re.search(r'(Refs|Closes) #\\d+', line):",
          "                refs.append('PR #%d: %s' % (pr.get('number'), line.strip()[:200]))",
          "except Exception:",
          "    refs = []",
          "out.append('## recent merged PR Refs/Closes style (last 5 merged)\\n' + (cap('\\n'.join(refs), 1500) if refs else '(no Refs #/Closes # lines in the last 5 merged PRs)'))",
          "for f in json.loads(os.environ.get('ST_FILES') or '[]'):",
          "    p = pathlib.Path(f)",
          "    out.append('## file %s\\n%s' % (f, cap(p.read_text(errors='replace'), 4000) if p.exists() else '(missing)'))",
          "print('\\n\\n'.join(out))",
        ].join("\n");
        const result = await client.exec({
          cmd: `export PATH="$HOME/.local/bin:$PATH"; python3 - <<'PYEOF'\n${script}\nPYEOF`,
          envs: {
            GH_TOKEN: token,
            GITHUB_TOKEN: token,
            GH_CONFIG_DIR: "/tmp/gh-app-config",
            ST_ISSUE: String(issue),
            ST_BRANCH: branch,
            ST_FILES: JSON.stringify(files),
            ST_CHARTER: args.include_charter === false ? "0" : "1",
            ...wbEnvs(ws),
          },
          timeoutSeconds: 180,
          noHistory: true,
        });
        if (result.exitCode !== 0) {
          // Guard STOPs land here: stdout carries the STOP: reason.
          const { text } = formatExecResult(result);
          return textResult(text, true);
        }
        const { text, truncated, totalBytes } = truncateOutput(result.stdout || "", 28 * 1024);
        return textResult(text + (truncated ? `\n…[bundle truncated: ${totalBytes} bytes]` : ""));
      });
    }

    case "task_context": {
      const pr = args.pr_number, issue = args.issue_number;
      for (const [k, v] of [["pr_number", pr], ["issue_number", issue]]) {
        if (v !== undefined && (!Number.isInteger(v) || v < 1)) throw new Error(`${k} must be a positive integer`);
      }
      const files = args.files || [];
      if (!Array.isArray(files) || files.length > 8 || files.some((f) => typeof f !== "string")) {
        throw new Error("files must be a string array of at most 8 paths");
      }
      for (const f of files) resolveWorkspacePath(ctx.rootDir, f); // escape check
      return client.withLease(240, async () => {
        const token = await getInstallationToken(env, deps, ws.repoOwner);
        const script = [
          "import os, json, subprocess, pathlib",
          "def sh(c):",
          "    r = subprocess.run(c, shell=True, text=True, capture_output=True)",
          "    return (r.stdout or '') + (('\\n[stderr] ' + r.stderr[:500]) if r.returncode else '')",
          ...PY_BUNDLE_HELPERS,
          "out = []",
          "out.append('## workspace\\n' + sh('git branch --show-current; git status --short --branch; git log -3 --oneline'))",
          "pr = os.environ.get('TC_PR'); issue = os.environ.get('TC_ISSUE')",
          "repo = os.environ.get('WB_REPO') or ''",
          "base_branch = os.environ.get('WB_BASE') or 'master'",
          "labels_on = os.environ.get('WB_LABELS') == '1'",
          "relay_on = os.environ.get('WB_RELAY') == '1'",
          "if pr:",
          "    raw = sh('gh pr view %s --json number,title,state,isDraft,headRefName,headRefOid,baseRefName,mergeable,additions,deletions,changedFiles,body' % pr)",
          "    try:",
          "        d = json.loads(raw); body = d.pop('body', '') or ''",
          "        out.append('## PR #%s\\n%s\\n--- body ---\\n%s' % (pr, json.dumps(d, ensure_ascii=False), body_excerpt(body, 3000)))",
          "    except Exception:",
          "        out.append('## PR #%s\\n%s' % (pr, cap(raw, 3000)))",
          "    for label, path in [('PR comments', 'issues/%s/comments' % pr), ('PR reviews', 'pulls/%s/reviews' % pr)]:",
          "        raw = sh('gh api repos/%s/%s?per_page=100' % (repo, path))",
          "        try:",
          "            items = json.loads(raw)[-2:]",
          "            txt = '\\n'.join('[%s %s] %s' % (i.get('created_at',''), (i.get('user') or {}).get('login',''), body_excerpt(i.get('body') or '', 2500)) for i in items)",
          "            out.append('## latest %s (last %d)\\n%s' % (label, len(items), txt or '(none)'))",
          "        except Exception:",
          "            out.append('## latest %s\\n%s' % (label, cap(raw, 1500)))",
          "if issue:",
          "    raw = sh('gh issue view %s --json number,title,state,labels,body' % issue)",
          "    try:",
          "        d = json.loads(raw); body = d.pop('body', '') or ''",
          "        out.append('## Issue #%s\\n%s\\n--- body ---\\n%s' % (issue, json.dumps(d, ensure_ascii=False), body_excerpt(body, 3000)))",
          "    except Exception:",
          "        out.append('## Issue #%s\\n%s' % (issue, cap(raw, 3000)))",
          "    raw = sh('gh api repos/%s/issues/%s/comments?per_page=100' % (repo, issue))",
          "    try:",
          "        items = json.loads(raw)[-2:]",
          "        txt = '\\n'.join('[%s %s] %s' % (i.get('created_at',''), (i.get('user') or {}).get('login',''), body_excerpt(i.get('body') or '', 2500)) for i in items)",
          "        out.append('## latest Issue comments (last %d)\\n%s' % (len(items), txt or '(none)'))",
          "    except Exception:",
          "        out.append('## latest Issue comments\\n%s' % cap(raw, 1500))",
          "if os.environ.get('TC_CHARTER') == '1':",
          "    p = pathlib.Path(os.environ.get('WB_CHARTER') or 'AGENTS.md')",
          "    out.append('## charter AGENTS.md (excerpt)\\n' + (cap(p.read_text(errors='replace'), 6000) if p.exists() else '(no AGENTS.md)'))",
          "for f in json.loads(os.environ.get('TC_FILES') or '[]'):",
          "    p = pathlib.Path(f)",
          "    out.append('## file %s\\n%s' % (f, cap(p.read_text(errors='replace'), 4000) if p.exists() else '(missing)'))",
          "# stable charter first: maximises provider prompt-cache prefix hits",
          "out.sort(key=lambda s: 0 if s.startswith('## charter') else 1)",
          "print('\\n\\n'.join(out))",
        ].join("\n");
        const result = await client.exec({
          cmd: `export PATH="$HOME/.local/bin:$PATH"; python3 - <<'PYEOF'\n${script}\nPYEOF`,
          envs: {
            GH_TOKEN: token,
            GH_CONFIG_DIR: "/tmp/gh-app-config",
            TC_PR: pr ? String(pr) : "",
            TC_ISSUE: issue ? String(issue) : "",
            TC_FILES: JSON.stringify(files),
            TC_CHARTER: args.include_charter === false ? "0" : "1",
            ...wbEnvs(ws),
          },
          timeoutSeconds: 120,
          noHistory: true,
        });
        if (result.exitCode !== 0) {
          const { text } = formatExecResult(result);
          return textResult(text, true);
        }
        const { text, truncated, totalBytes } = truncateOutput(result.stdout || "", 28 * 1024);
        return textResult(text + (truncated ? `\n…[bundle truncated: ${totalBytes} bytes]` : ""));
      });
    }

    case "health_check": {
      const days = Math.max(1, Math.min(90, Math.floor(args.days || 14)));
      return client.withLease(300, async () => {
        const token = await getInstallationToken(env, deps, ws.repoOwner);
        const script = [
          "import os, json, subprocess, pathlib, re, collections, datetime",
          "def sh(c):",
          "    r = subprocess.run(c, shell=True, text=True, capture_output=True)",
          "    return r.stdout or ''",
          "def jload(raw, default):",
          "    try: return json.loads(raw)",
          "    except Exception: return default",
          ...PY_BUNDLE_HELPERS,
          "days = int(os.environ.get('HC_DAYS') or '14')",
          "repo = os.environ.get('WB_REPO') or ''",
          "base_branch = os.environ.get('WB_BASE') or 'master'",
          "labels_on = os.environ.get('WB_LABELS') == '1'",
          "relay_on = os.environ.get('WB_RELAY') == '1'",
          "out = ['## bridge\\nworkspace branch: ' + sh('git branch --show-current').strip() + '\\n' + sh('git status --short --branch').strip() + '\\ntools: ' + os.environ.get('HC_TOOLS','?')]",
          "prs = jload(sh('gh pr list --state all --limit 30 --json number,title,state,createdAt,updatedAt,mergedAt,headRefName,body'), [])",
          "lines = []",
          "for pr in prs:",
          "    extra = ''",
          "    if pr.get('state') == 'OPEN':",
          "        rev = jload(sh('gh api repos/%s/pulls/%d/reviews?per_page=100' % (repo, pr['number'])), [])",
          "        com = jload(sh('gh api repos/%s/issues/%d/comments?per_page=100' % (repo, pr['number'])), [])",
          "        extra = ' reviews=%d comments=%d' % (len(rev), len(com))",
          "    lines.append('#%d [%s] %s updated=%s%s' % (pr['number'], pr.get('state'), (pr.get('title') or '')[:60], (pr.get('updatedAt') or '')[:16], extra))",
          "out.append('## PRs (recent %d)\\n%s' % (len(prs), '\\n'.join(lines) or '(none)'))",
          "issues = jload(sh('gh issue list --state open --limit 50 --json number,title,labels,createdAt,updatedAt,body'), [])",
          "lines = []; label_count = collections.Counter()",
          "for it in issues:",
          "    labs = [l.get('name') for l in (it.get('labels') or [])]",
          "    label_count.update(labs)",
          "    body = it.get('body') or ''",
          "    relay_full = relay_section(body)",
          "    relay = ' '.join(relay_full.split())[:220] if relay_full else '(no relay card)'",
          "    holder = relay_holder(relay_full)",
          "    holder_note = (' holder=%s' % holder) if holder else ''",
          "    line = '#%d %s labels=%s%s updated=%s\\n  relay: %s' % (it['number'], (it.get('title') or '')[:60], ','.join(labs), holder_note, (it.get('updatedAt') or '')[:16], relay)",
          "    cross = cross_section(relay_full or body)",
          "    if cross: line += '\\n  cross-issue:\\n' + '\\n'.join('    ' + l for l in cross.splitlines())",
          "    lines.append(line)",
          "out.append('## open Issues (%d)\\n%s' % (len(issues), '\\n'.join(lines) or '(none)'))",
          "cutoff = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days)).date().isoformat()",
          "transfers = []",
          "for pr in prs:",
          "    if pr.get('state') != 'MERGED' or (pr.get('mergedAt') or '')[:10] < cutoff: continue",
          "    for label, path in [('review', 'pulls/%d/reviews' % pr['number']), ('comment', 'issues/%d/comments' % pr['number'])]:",
          "        for i in jload(sh('gh api repos/%s/%s?per_page=100' % (repo, path)), []):",
          "            b = i.get('body') or ''",
          "            if is_transfer_text(b):",
          "                transfers.append('PR #%d %s %s %s:\\n%s' % (pr['number'], label, (i.get('created_at') or '')[:16], (i.get('user') or {}).get('login', ''), cross_section(b, 900) or cap(b, 900)))",
          "out.append('## cross-issue transfers in merged PR reviews/comments (last %dd; verify each is registered on the target relay card)\\n%s' % (days, '\\n---\\n'.join(transfers) or '(none)'))",
          "out.append('## label distribution\\n' + (', '.join('%s=%d' % kv for kv in label_count.most_common()) or '(none)'))",
          "open_nums = {it['number'] for it in issues}",
          "refs = []",
          "for pr in prs:",
          "    if pr.get('state') == 'MERGED':",
          "        for n in sorted(set(re.findall(r'Refs #(\\d+)', pr.get('body') or '')), key=int):",
          "            if int(n) in open_nums: refs.append('PR #%d merged, Refs #%s still open' % (pr['number'], n))",
          "out.append('## merged Refs not closed\\n' + ('\\n'.join(refs) or '(none)'))",
          'hot = sh("git log --since=%d.days.ago --name-only --pretty=format: | sort | uniq -c | sort -rn | head -15" % days)',
          "out.append('## file rework hotspots (local git, %dd)\\n%s' % (days, hot.strip() or '(none)'))",
          "logp = pathlib.Path(os.environ.get('HC_EVENT_LOG') or '')",
          "if logp.exists():",
          "    rows = [jload(l, {}) for l in logp.read_text(errors='replace').splitlines()[-500:] if l.strip()]",
          "    by = collections.Counter(r.get('tool') for r in rows)",
          "    fails = [r for r in rows if not r.get('ok')]",
          "    out.append('## bridge event log (last %d calls)\\nby tool: %s\\nfailures: %d %s' % (len(rows), ', '.join('%s=%d' % kv for kv in by.most_common()), len(fails), json.dumps(fails[-5:], ensure_ascii=False)))",
          "else:",
          "    out.append('## bridge event log\\n(no events yet; logging starts with this deployment)')",
          "print('\\n\\n'.join(out))",
        ].join("\n");
        const result = await client.exec({
          cmd: `export PATH="$HOME/.local/bin:$PATH"; python3 - <<'PYEOF'\n${script}\nPYEOF`,
          envs: {
            GH_TOKEN: token,
            GH_CONFIG_DIR: "/tmp/gh-app-config",
            HC_DAYS: String(days),
            HC_TOOLS: toolsForWorkspace(ws).map((t) => t.name).join(","),
            HC_EVENT_LOG: eventLogPath(ws, env),
            ...wbEnvs(ws),
          },
          timeoutSeconds: 180,
          noHistory: true,
        });
        if (result.exitCode !== 0) {
          const { text } = formatExecResult(result);
          return textResult(text, true);
        }
        const { text, truncated, totalBytes } = truncateOutput(result.stdout || "", 28 * 1024);
        return textResult(text + (truncated ? `\n…[bundle truncated: ${totalBytes} bytes]` : ""));
      });
    }

    case "exec": {
      if (typeof args.cmd !== "string" || args.cmd.length === 0) throw new Error("cmd is required");
      const timeout = Math.max(1, Math.min(MAX_EXEC_TIMEOUT, Math.floor(args.timeout_seconds || 60)));
      const cwd = args.subdir ? resolveWorkspacePath(ctx.rootDir, args.subdir) : ctx.rootDir;
      return client.withLease(timeout + WAKE_BUDGET_SECONDS, async () => {
        const result = await client.exec({ cmd: args.cmd, cwd, timeoutSeconds: timeout });
        const { text, isError } = formatExecResult(result);
        return textResult(text, isError);
      });
    }

    case "read_file": {
      const absPath = resolveWorkspacePath(ctx.rootDir, args.path);
      return client.withLease(180, async () => {
        const { text, truncated, totalBytes } = await client.readFile(absPath, MAX_OUTPUT_BYTES);
        const note = truncated ? `\n…[truncated: file is ${totalBytes} bytes, showing first ${MAX_OUTPUT_BYTES}]` : "";
        return textResult(text + note);
      });
    }

    case "write_file": {
      const absPath = resolveWorkspacePath(ctx.rootDir, args.path);
      if (typeof args.content !== "string") throw new Error("content is required");
      if (new TextEncoder().encode(args.content).length > 1024 * 1024) {
        throw new Error("content exceeds 1MiB limit");
      }
      return client.withLease(180, async () => {
        await client.writeFile(absPath, args.content);
        return textResult(`wrote ${args.path} (${new TextEncoder().encode(args.content).length} bytes)`);
      });
    }

    case "write_files": {
      // Validate EVERYTHING (paths, duplicates, sizes) before the lease, so
      // a bad entry can never leave a half-written batch behind.
      const files = args.files;
      if (!Array.isArray(files) || files.length === 0 || files.length > 12) {
        throw new Error("files must be an array of 1 to 12 {path, content} entries");
      }
      const encoder = new TextEncoder();
      const seen = new Set();
      let totalBytes = 0;
      const prepared = files.map((f, i) => {
        if (!f || typeof f !== "object" || typeof f.path !== "string" || typeof f.content !== "string") {
          throw new Error(`files[${i}] must be {path: string, content: string}`);
        }
        const absPath = resolveWorkspacePath(ctx.rootDir, f.path); // escape check
        if (seen.has(absPath)) throw new Error(`duplicate path in write_files: ${f.path}`);
        seen.add(absPath);
        const bytes = encoder.encode(f.content).length;
        if (bytes > 1024 * 1024) throw new Error(`files[${i}] (${f.path}) exceeds 1MiB limit`);
        totalBytes += bytes;
        return { path: f.path, absPath, content: f.content, bytes };
      });
      if (totalBytes > 2 * 1024 * 1024) {
        throw new Error(`write_files total ${totalBytes} bytes exceeds 2MiB limit`);
      }
      return client.withLease(240, async () => {
        const written = [];
        for (const f of prepared) {
          try {
            await client.writeFile(f.absPath, f.content);
            written.push(`wrote ${f.path} (${f.bytes} bytes)`);
          } catch (err) {
            const remaining = prepared.slice(written.length + 1).map((x) => x.path);
            return textResult(
              [
                ...written,
                `FAILED writing ${f.path}: ${err.message || String(err)}`,
                remaining.length ? `not attempted: ${remaining.join(", ")}` : "no files remained after the failure",
              ].join("\n"),
              true,
            );
          }
        }
        return textResult([...written, `total: ${prepared.length} files, ${totalBytes} bytes`].join("\n"));
      });
    }

    case "finish_task": {
      // All parameter validation before any API call / lease; the python
      // script re-checks the same guards on the machine before any write.
      const issue = args.issue_number;
      if (!Number.isInteger(issue) || issue < 1) throw new Error("issue_number (positive integer) is required");
      if (typeof args.pr_title !== "string" || args.pr_title.trim().length === 0) {
        throw new Error("pr_title is required");
      }
      if (typeof args.pr_body !== "string" || args.pr_body.trim().length === 0) {
        throw new Error("pr_body is required");
      }
      const firstLine = args.pr_body.split("\n")[0].trim();
      if (!/^\[[^\]]+\]/.test(firstLine) || /^\[owner\b/i.test(firstLine)) {
        throw new Error(
          "pr_body first line must be a signature like [gemini-app/<model> · <head-SHA7>] and must not start with [owner",
        );
      }
      if (!new RegExp(`\\b(?:Refs|Closes) #${issue}(?!\\d)`).test(args.pr_body)) {
        throw new Error(`pr_body must contain Refs #${issue} or Closes #${issue}`);
      }
      if (args.commit_message !== undefined &&
          (typeof args.commit_message !== "string" || args.commit_message.trim().length === 0)) {
        throw new Error("commit_message must be a non-empty string when given");
      }
      const terms = getRelayTerms(ws);
      if (ws.profile.relay && args.relay_section !== undefined) {
        const validPrefixes = terms.relayHeadings.map((h) => `## ${h}`);
        if (typeof args.relay_section !== "string" || !validPrefixes.some((p) => args.relay_section.startsWith(p))) {
          throw new Error(`relay_section must start with ${validPrefixes[0]}`);
        }
        if (!terms.crossHeadings.some((c) => args.relay_section.includes(c))) {
          throw new Error(`relay_section must contain the ${terms.crossHeadings[0]} line`);
        }
        if (!/(?<![A-Za-z0-9_])r\d+(?![A-Za-z0-9_])/.test(args.relay_section)) {
          throw new Error("relay_section must carry its generation, e.g. r2");
        }
      }
      if (args.expected_relay_generation !== undefined &&
          (!Number.isInteger(args.expected_relay_generation) || args.expected_relay_generation < 0)) {
        throw new Error("expected_relay_generation must be an integer >= 0 when given");
      }
      return client.withLease(330, async () => {
        const token = await getInstallationToken(env, deps, ws.repoOwner);
        // One exec, same pattern as start_task: guards (reads) first, writes
        // only after every guard passes. Parameters and tokens travel via
        // envs only, never interpolated into the command string.
        const script = [
          "import os, json, subprocess, re, sys",
          ...PY_BUNDLE_HELPERS,
          "def run(c, inp=None):",
          "    return subprocess.run(c, text=True, capture_output=True, input=inp)",
          "report = []",
          "def stop(msg):",
          "    print('STOP: ' + msg); sys.exit(1)",
          "def fail(stage, msg, not_done):",
          "    print('## finish_task report')",
          "    for line in report: print(line)",
          "    print('FAILED at %s: %s' % (stage, msg))",
          "    print('not done: %s' % not_done)",
          "    sys.exit(1)",
          "def relay_gen(section):",
          "    m = re.search(r'(?<![A-Za-z0-9_])r(\\d+)(?![A-Za-z0-9_])', section or '')",
          "    return int(m.group(1)) if m else None",
          "def current_relay(body):",
          "    body = body or ''",
          "    best_i = -1",
          "    for h in TERMS['relayHeadings']:",
          "        prefix = '## ' + h",
          "        i = body.rfind('\\n' + prefix)",
          "        if i >= 0 and (i + 1) > best_i:",
          "            best_i = i + 1",
          "        elif best_i < 0 and body.startswith(prefix):",
          "            best_i = 0",
          "    if best_i >= 0: return body[best_i:], best_i",
          "    return '', -1",
          "def fetch_issue(stage):",
          "    r = run(['gh', 'issue', 'view', issue, '--json', 'number,title,state,labels,body'])",
          "    if r.returncode:",
          "        if stage == 'guard':",
          "            stop('gh issue view #%s failed (no writes made): %s' % (issue, cap((r.stderr or r.stdout or '').strip(), 500)))",
          "        fail(stage, 'gh issue view #%s failed: %s' % (issue, cap((r.stderr or r.stdout or '').strip(), 500)), 'remaining finish_task steps')",
          "    try:",
          "        return json.loads(r.stdout)",
          "    except Exception:",
          "        if stage == 'guard':",
          "            stop('could not parse gh issue view #%s output (no writes made)' % issue)",
          "        fail(stage, 'could not parse gh issue view #%s output' % issue, 'remaining finish_task steps')",
          "issue = os.environ.get('FT_ISSUE') or ''",
          "repo = os.environ.get('WB_REPO') or ''",
          "base_branch = os.environ.get('WB_BASE') or 'master'",
          "labels_on = os.environ.get('WB_LABELS') == '1'",
          "relay_on = os.environ.get('WB_RELAY') == '1'",
          "pr_title = os.environ.get('FT_PR_TITLE') or ''",
          "pr_body = os.environ.get('FT_PR_BODY') or ''",
          "commit_message = os.environ.get('FT_COMMIT_MESSAGE') or ''",
          "relay_section = os.environ.get('FT_RELAY_SECTION') or ''",
          "expected_raw = os.environ.get('FT_EXPECTED_GEN') or ''",
          "expected_gen = int(expected_raw) if expected_raw != '' else None",
          "# --- guards: reads only, no writes until every guard passes ---",
          "branch = (run(['git', 'branch', '--show-current']).stdout or '').strip()",
          "if not branch:",
          "    stop('workspace is in detached HEAD state; check out the task branch first (no writes made)')",
          "if branch in ('master', 'main'):",
          "    stop('current branch is %s; refusing to finish a task on it - merging to master deploys production (no writes made)' % branch)",
          "first = pr_body.splitlines()[0].strip() if pr_body.splitlines() else ''",
          "if not re.match(r'^\\[[^\\]]+\\]', first) or re.match(r'^\\[owner\\b', first, re.I):",
          "    stop('pr_body first line must be a signature like [gemini-app/<model> · <head-SHA7>] and must not start with [owner (no writes made)')",
          "if not re.search(r'\\b(?:Refs|Closes) #' + issue + r'(?!\\d)', pr_body):",
          "    stop('pr_body must contain Refs #%s or Closes #%s (no writes made)' % (issue, issue))",
          "relay_new_gen = None",
          "relay_already_current = False",
          "if relay_section:",
          "    relay_prefixes = ['## ' + h for h in TERMS['relayHeadings']]",
          "    if not any(relay_section.startswith(p) for p in relay_prefixes):",
          "        stop('relay_section must start with %s (no writes made)' % relay_prefixes[0])",
          "    if not any(c in relay_section for c in TERMS['crossHeadings']):",
          "        stop('relay_section must contain the %s line (no writes made)' % TERMS['crossHeadings'][0])",
          "    relay_new_gen = relay_gen(relay_section)",
          "    if relay_new_gen is None:",
          "        stop('relay_section must carry its generation, e.g. r2 (no writes made)')",
          "d = fetch_issue('guard')",
          "if (d.get('state') or '').upper() != 'OPEN':",
          "    stop('issue #%s is %s, not open; not finishing it (no writes made)' % (issue, d.get('state')))",
          "if relay_section:",
          "    cur_section, _ = current_relay(d.get('body') or '')",
          "    if cur_section.strip() == relay_section.strip():",
          "        relay_already_current = True",
          "    else:",
          "        old_gen = relay_gen(cur_section) if cur_section else 0",
          "        if cur_section and old_gen is None:",
          "            stop('existing relay card on issue #%s carries no rN generation; cannot verify the relay update (no writes made)' % issue)",
          "        if expected_gen is not None and expected_gen != old_gen:",
          "            stop('relay generation mismatch on issue #%s: expected r%d but current card is r%d; someone else updated the relay - re-read before writing (no writes made)' % (issue, expected_gen, old_gen))",
          "        if relay_new_gen != old_gen + 1:",
          "            stop('relay_section generation r%d must be exactly one more than the current r%d on issue #%s (no writes made)' % (relay_new_gen, old_gen, issue))",
          "r = run(['git', 'status', '--porcelain'])",
          "if r.returncode:",
          "    stop('git status failed (workspace initialised? no writes made): %s' % cap((r.stderr or '').strip(), 500))",
          "dirty = [l for l in (r.stdout or '').splitlines() if l.strip()]",
          "if dirty and not commit_message:",
          "    stop('workspace is dirty (%d paths) and no commit_message was given; commit first or pass commit_message (no writes made):\\n%s' % (len(dirty), '\\n'.join(dirty[:10])))",
          "# --- writes start here: commit (if dirty), fetch, push ---",
          "report.append('branch: %s' % branch)",
          "if dirty:",
          "    r = run(['git', 'add', '-A'])",
          "    if r.returncode:",
          "        fail('commit', 'git add -A failed: %s' % cap((r.stderr or '').strip(), 500), 'commit, push, PR, labels, relay')",
          "    r = run(['git', 'commit', '-m', commit_message])",
          "    if r.returncode:",
          "        fail('commit', 'git commit failed: %s' % cap((r.stderr or r.stdout or '').strip(), 800), 'push, PR, labels, relay')",
          "    sha = (run(['git', 'rev-parse', 'HEAD']).stdout or '').strip()",
          "    report.append('commit: %s (%s)' % (sha, commit_message.splitlines()[0]))",
          "else:",
          "    sha = (run(['git', 'rev-parse', 'HEAD']).stdout or '').strip()",
          "    report.append('commit: workspace clean, HEAD %s (no new commit)' % sha)",
          "helper = '!f() { echo username=x-access-token; echo \"password=$GITHUB_TOKEN\"; }; f'",
          "r = run(['git', '-c', 'credential.helper=' + helper, 'fetch', 'origin', base_branch])",
          "if r.returncode:",
          "    fail('fetch', 'git fetch origin %s failed: %s' % (base_branch, cap((r.stderr or r.stdout or '').strip(), 500)), 'push, PR, labels, relay')",
          "ahead = (run(['git', 'rev-list', '--count', 'origin/' + base_branch + '..HEAD']).stdout or '').strip()",
          "if ahead == '0':",
          "    fail('push', 'branch %s has no commits ahead of origin/%s; nothing to PR' % (branch, base_branch), 'push, PR, labels, relay')",
          "r = run(['git', '-c', 'credential.helper=' + helper, 'push', 'https://github.com/' + repo + '.git', 'HEAD:refs/heads/' + branch])",
          "if r.returncode:",
          "    fail('push', 'git push %s failed: %s' % (branch, cap((r.stderr or r.stdout or '').strip(), 800)), 'PR, labels, relay')",
          "report.append('push: %s -> origin/%s ok' % (sha, branch))",
          "# --- PR: reuse an existing open (or already merged) PR for this head ---",
          "def find_pr(state):",
          "    r = run(['gh', 'pr', 'list', '--head', branch, '--state', state, '--limit', '20', '--json', 'number,url,title,headRefName,baseRefName,state'])",
          "    if r.returncode: return None",
          "    try:",
          "        for pr in json.loads(r.stdout):",
          "            if pr.get('headRefName') == branch: return pr",
          "    except Exception:",
          "        return None",
          "    return None",
          "pr = find_pr('open')",
          "if pr:",
          "    report.append('PR: reusing existing open PR #%d %s' % (pr.get('number'), pr.get('url')))",
          "else:",
          "    merged = find_pr('merged')",
          "    if merged:",
          "        pr = merged",
          "        report.append('PR: branch already merged as PR #%d %s; not creating another' % (pr.get('number'), pr.get('url')))",
          "    else:",
          "        r = run(['gh', 'pr', 'create', '--base', base_branch, '--head', branch, '--title', pr_title, '--body', pr_body])",
          "        if r.returncode:",
          "            pr = find_pr('open')",
          "            if not pr:",
          "                fail('PR', 'gh pr create failed: %s' % cap((r.stderr or r.stdout or '').strip(), 800), 'PR, labels, relay')",
          "            report.append('PR: reusing existing open PR #%d %s (created concurrently)' % (pr.get('number'), pr.get('url')))",
          "        else:",
          "            url = (r.stdout or '').strip().splitlines()[-1] if (r.stdout or '').strip() else ''",
          "            m = re.search(r'/pull/(\\d+)', url)",
          "            report.append('PR: created #%s %s' % (m.group(1) if m else '?', url))",
          "# --- labels: s:doing/s:ready -> s:review, s:blocked preserved ---",
          "d = fetch_issue('labels')",
          "labels = [l.get('name') for l in (d.get('labels') or [])]",
          "if labels_on and 's:blocked' in labels:",
          "    report.append('labels: issue #%s is s:blocked; preserved as-is, s:review NOT applied (labels: %s)' % (issue, ','.join(labels)))",
          "else:",
          "    edit = ['gh', 'issue', 'edit', issue]",
          "    removed = [x for x in ('s:doing', 's:ready') if x in labels]",
          "    for x in removed: edit += ['--remove-label', x]",
          "    added = [] if 's:review' in labels else ['s:review']",
          "    for x in added: edit += ['--add-label', x]",
          "    if not removed and not added:",
          "        report.append('labels: issue #%s already s:review; unchanged' % issue)",
          "    else:",
          "        r = run(edit)",
          "        if r.returncode:",
          "            fail('labels', 'gh issue edit labels failed: %s' % cap((r.stderr or r.stdout or '').strip(), 500), 'labels, relay')",
          "        report.append('labels: issue #%s %s -> s:review' % (issue, ','.join(labels) or '(none)'))",
          "# --- relay card: replace tail section, then read back ---",
          "if not relay_section:",
          "    report.append('relay: no relay_section given; issue body unchanged')",
          "elif relay_already_current:",
          "    report.append('relay: issue #%s already carries this exact r%d card; skipped (idempotent)' % (issue, relay_new_gen))",
          "else:",
          "    d = fetch_issue('relay')",
          "    body = d.get('body') or ''",
          "    cur_section, idx = current_relay(body)",
          "    if cur_section.strip() == relay_section.strip():",
          "        report.append('relay: issue #%s already carries this exact r%d card; skipped (idempotent)' % (issue, relay_new_gen))",
          "    else:",
          "        old_gen = relay_gen(cur_section) if cur_section else 0",
          "        if (cur_section and old_gen is None) or relay_new_gen != (old_gen or 0) + 1:",
          "            fail('relay', 'relay card on issue #%s changed since the guard check (now r%s); refusing to overwrite' % (issue, old_gen), 'relay update')",
          "        head = body[:idx].rstrip() if idx >= 0 else body.rstrip()",
          "        new_body = (head + '\\n\\n' + relay_section.strip() + '\\n') if head else (relay_section.strip() + '\\n')",
          "        r = run(['gh', 'issue', 'edit', issue, '--body-file', '-'], inp=new_body)",
          "        if r.returncode:",
          "            fail('relay', 'gh issue edit body failed: %s' % cap((r.stderr or r.stdout or '').strip(), 500), 'relay update')",
          "        d2 = fetch_issue('relay')",
          "        check_section, _ = current_relay(d2.get('body') or '')",
          "        if relay_gen(check_section) != relay_new_gen or not any(c in check_section for c in TERMS['crossHeadings']):",
          "            fail('relay', 'relay write read-back mismatch on issue #%s (expected r%d with %s)' % (issue, relay_new_gen, TERMS['crossHeadings'][0]), 'relay verification')",
          "        report.append('relay: issue #%s r%d -> r%d, read-back verified' % (issue, old_gen or 0, relay_new_gen))",
          "print('## finish_task report')",
          "for line in report: print(line)",
          "print('done: push, PR, labels and relay are in the state reported above')",
        ].join("\n");
        const result = await client.exec({
          cmd: `export PATH="$HOME/.local/bin:$PATH"; python3 - <<'PYEOF'\n${script}\nPYEOF`,
          envs: {
            GH_TOKEN: token,
            GITHUB_TOKEN: token,
            GH_CONFIG_DIR: "/tmp/gh-app-config",
            FT_ISSUE: String(issue),
            FT_PR_TITLE: args.pr_title,
            FT_PR_BODY: args.pr_body,
            FT_COMMIT_MESSAGE: args.commit_message || "",
            FT_RELAY_SECTION: ws.profile.relay ? (args.relay_section || "") : "",
            FT_EXPECTED_GEN:
              args.expected_relay_generation === undefined ? "" : String(args.expected_relay_generation),
            ...wbEnvs(ws),
          },
          timeoutSeconds: 240,
          noHistory: true,
        });
        const { text, truncated, totalBytes } = truncateOutput(result.stdout || "", 28 * 1024);
        const stderrNote = result.stderr ? `\n--- stderr ---\n${truncateOutput(result.stderr, 4096).text}` : "";
        return textResult(
          text + (truncated ? `\n…[report truncated: ${totalBytes} bytes]` : "") + stderrNote,
          result.exitCode !== 0,
        );
      });
    }

    case "git_push_branch": {
      return client.withLease(300, async () => {
        const branch = await currentBranch(client);
        if (branch === "master" || branch === "main") {
          throw new Error(`refusing to push ${branch}: merging to master deploys production; work on a branch and open a PR`);
        }
        const token = await getInstallationToken(env, deps, ws.repoOwner);
        // Token travels only in the exec env, never in the command string,
        // never written to disk on the machine; noHistory keeps the command
        // out of the sandbox history. Whether envs can surface elsewhere
        // (process list, history) is on the README unverified-items list.
        const result = await client.exec({
          cmd:
            `git -c credential.helper='!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f' ` +
            `push https://github.com/${ws.repoOwner}/${ws.repoName}.git HEAD:refs/heads/${branch}`,
          envs: { GITHUB_TOKEN: token },
          timeoutSeconds: 120,
          noHistory: true,
        });
        const { text, isError } = formatExecResult(result);
        return textResult(isError ? text : `${contextBanner(ctx)}\npushed ${branch} to ${ws.repoOwner}/${ws.repoName}\n${text}`, isError);
      });
    }

    case "gh": {
      if (!Array.isArray(args.args) || args.args.length === 0 || args.args.some((a) => typeof a !== "string")) {
        throw new Error("args (non-empty string array) is required");
      }
      return client.withLease(300, async () => {
        const token = await getInstallationToken(env, deps, ws.repoOwner);
        const quoted = args.args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
        const result = await client.exec({
          cmd: `export PATH="$HOME/.local/bin:$PATH"; gh ${quoted}`,
          envs: { GH_TOKEN: token, GH_CONFIG_DIR: "/tmp/gh-app-config" },
          timeoutSeconds: 120,
          noHistory: true,
        });
        const { text, isError } = formatExecResult(result);
        return textResult(text, isError);
      });
    }

    case "cf": {
      if (!Array.isArray(args.args) || args.args.length === 0 || args.args.some((a) => typeof a !== "string")) {
        throw new Error("args (non-empty string array) is required");
      }
      if (!env.CF_API_TOKEN) throw new Error("CF_API_TOKEN secret is not set yet");
      return client.withLease(390, async () => {
        const quoted = args.args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
        const result = await client.exec({
          cmd: `export PATH="$HOME/.local/bin:$PATH"; cf ${quoted}`,
          envs: { CLOUDFLARE_API_TOKEN: env.CF_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.CF_ACCOUNT_ID || "" },
          timeoutSeconds: 300,
          noHistory: true,
        });
        const { text, isError } = formatExecResult(result);
        return textResult(text, isError);
      });
    }

    case "create_pull_request": {
      if (typeof args.title !== "string" || args.title.length === 0) throw new Error("title is required");
      const base = assertBranchName(args.base || ws.baseBranch);
      let head = args.head ? assertBranchName(args.head) : null;
      if (!head) {
        head = await client.withLease(180, () => currentBranch(client));
      }
      const pr = await createPullRequest(env, { title: args.title, body: args.body, head, base, owner: ws.repoOwner, repo: ws.repoName }, deps);
      return textResult(`PR #${pr.number} (${head} -> ${base}): ${pr.url}`);
    }

    case "remove_worktree": {
      if (!ctx.worktree) throw new Error("worktree slug is required");
      const wt = ctx.worktree;
      return client.withLease(180, async () => {
        const force = args.force === true ? " --force" : "";
        const result = await client.exec({
          cmd: `git -C ${ws.cloneDir} worktree remove${force} ${wt.rootDir} && git -C ${ws.cloneDir} worktree prune && echo removed`,
          cwd: homeDir,
          timeoutSeconds: 120,
        });
        const { text, isError } = formatExecResult(result);
        return textResult(
          isError ? `${contextBanner(ctx)}\n${text}` : `${contextBanner(ctx)}\nremoved worktree ${wt.slug} (${wt.location}); branch kept`,
          isError,
        );
      });
    }

    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

// Event log: one JSON line per completed tool call (ts/tool/ms/ok only, no
// args or content), appended best-effort to a per-workspace file on
// the workbench machine OUTSIDE the repo so git status stays clean and concurrent
// workspaces never interleave appends. Read back by health_check.
export function eventLogName(ws) {
  return `.workbench-events-${ws.id}.jsonl`;
}

// Write serialisation: calls that mutate a (workspace, worktree) run one
// at a time; different workspaces/worktrees run fully in parallel. This
// queue is per Worker isolate — the git guards in start_task/finish_task
// remain the cross-isolate safety net, and arbitrary exec/gh shell can
// always bypass any lock (discipline, not a sandbox).
const WRITE_TOOLS = new Set([
  "init_workspace", "start_task", "write_file", "write_files",
  "finish_task", "git_push_branch", "remove_worktree",
]);
const writeQueues = new Map(); // key -> Promise chain

function enqueueWrite(key, fn) {
  const prev = writeQueues.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  writeQueues.set(key, run.catch(() => {}));
  return run;
}

// deps.workspace: workspace config (from the router) or id string; direct
// callers/tests may omit it and get the default workspace. The worktree slug comes
// from the tool argument, never from the router.
export async function callTool(name, args, env, deps = {}) {
  const workspaces = getWorkspaces(env);
  let ws;
  if (deps.workspace && typeof deps.workspace === "object") {
    ws = deps.workspace;
  } else if (typeof deps.workspace === "string") {
    ws = getWorkspace(deps.workspace, env);
    if (!ws) throw new Error(`unknown workspace: ${deps.workspace}`);
  } else {
    ws = workspaces["project-a"] || Object.values(workspaces)[0];
  }
  const ctx = makeWorkspaceContext(ws, args?.worktree, args?.worktree_location, env);
  const started = Date.now();
  const execute = () => callToolInner(name, args, env, deps, ctx);
  const result = WRITE_TOOLS.has(name)
    ? await enqueueWrite(`${ws.id}:${ctx.worktree?.slug || "main"}`, execute)
    : await execute();
  try {
    const client = createExecutorClient(env, deps);
    const line = JSON.stringify({
      ts: new Date().toISOString(), tool: name, workspace: ws.id,
      worktree: ctx.worktree?.slug || null, ms: Date.now() - started, ok: !result.isError,
    });
    await client.exec({
      cmd: `printf '%s\n' '${line.replace(/'/g, `'\\''`)}' >> ${eventLogPath(ws, env)}`,
      cwd: resolveHomeDir(env),
      timeoutSeconds: 10,
      noHistory: true,
    });
  } catch {
    // best-effort only; never fail the actual tool call for logging
  }
  return result;
}
