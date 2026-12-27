import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { handleRequest } from "../src/index.js";
import { signBlob } from "../src/oauth.js";
import { toolsForWorkspace, callTool } from "../src/tools.js";
import {
  WORKSPACES, resolveWorkspaceRoute, workspaceIdFromResource,
  makeWorkspaceContext, worktreeRootDir, assertWorktreeSlug,
} from "../src/workspaces.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV = {
  WORKSPACE_DIR: "/data/home/workspaces/project-a",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  OAUTH_SIGNING_KEY: "test-signing-key-placeholder",
  MCP_OAUTH_PASSWORD_HASH:
    "pbkdf2_sha256:10000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  INSTABOX_API_KEY: "ibk_test_placeholder",
  INSTABOX_MACHINE_ID: "m_test",
};

async function tokenFor(workspace) {
  return signBlob(ENV, {
    typ: "access", scope: "mcp", workspace,
    resource: workspace ? `https://workbench.example.com/mcp/${workspace}` : undefined,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
}

function mcpReq(url, token, payload = { jsonrpc: "2.0", id: 1, method: "tools/list" }) {
  return handleRequest(new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  }), ENV);
}

test("path route pins workspace; unknown workspace fails closed", () => {
  const r = resolveWorkspaceRoute("https://workbench.example.com/mcp/project-a");
  assert.equal(r.workspace.id, "project-a");
  assert.equal(r.mode, "path");
  assert.equal(r.resourceUrl, "https://workbench.example.com/mcp/project-a");
  assert.equal(
    r.metadataUrl,
    "https://workbench.example.com/.well-known/oauth-protected-resource/mcp/project-a",
  );
  assert.equal(resolveWorkspaceRoute("https://workbench.example.com/mcp/nope"), null);
  assert.equal(resolveWorkspaceRoute("https://workbench.example.com/mcp"), null);
  assert.equal(resolveWorkspaceRoute("https://workbench.example.com/mcp/project-a/extra"), null);
});

test("host route pins workspace from subdomain", () => {
  const r = resolveWorkspaceRoute("https://project-b.example.com/mcp");
  assert.equal(r.workspace.id, "project-b");
  assert.equal(r.mode, "host");
  assert.equal(r.resourceUrl, "https://project-b.example.com/mcp");
  assert.equal(resolveWorkspaceRoute("https://unknown.example.com/mcp"), null);
});

test("workspaceIdFromResource parses both forms, tolerates absence", () => {
  assert.equal(workspaceIdFromResource("https://workbench.example.com/mcp/project-b"), "project-b");
  assert.equal(workspaceIdFromResource("https://project-a.example.com/mcp"), "project-a");
  assert.equal(workspaceIdFromResource(undefined), null);
  assert.equal(workspaceIdFromResource("not a url"), null);
});

test("unauthenticated path endpoints 401 with per-workspace metadata pointer", async () => {
  for (const ws of ["project-a", "project-b"]) {
    const res = await mcpReq(`https://workbench.example.com/mcp/${ws}`, null);
    assert.equal(res.status, 401, ws);
    assert.match(
      res.headers.get("WWW-Authenticate"),
      new RegExp(`oauth-protected-resource/mcp/${ws}`),
    );
  }
  const unknown = await mcpReq("https://workbench.example.com/mcp/nope", null);
  assert.equal(unknown.status, 404);
});

test("protected-resource metadata is correct per path and per host", async () => {
  const pathMeta = await (await handleRequest(
    new Request("https://workbench.example.com/.well-known/oauth-protected-resource/mcp/project-b"),
    ENV,
  )).json();
  assert.equal(pathMeta.resource, "https://workbench.example.com/mcp/project-b");
  assert.equal(pathMeta.resource_name, "workbench-mcp · project-b");
  assert.match(pathMeta.logo_uri, /^https:\/\/www\.google\.com\/s2\/favicons\?domain=workbench\.example\.com/);
  assert.ok(!pathMeta.logo_uri.startsWith("data:"), "logo_uri must never be a data URI");

  const hostMeta = await (await handleRequest(
    new Request("https://project-a.example.com/.well-known/oauth-protected-resource/mcp"),
    ENV,
  )).json();
  assert.equal(hostMeta.resource, "https://project-a.example.com/mcp");
  assert.match(hostMeta.logo_uri, /domain=project-a\.example\.com/);

  const unknown = await handleRequest(
    new Request("https://workbench.example.com/.well-known/oauth-protected-resource/mcp/nope"),
    ENV,
  );
  assert.equal(unknown.status, 404);
});

test("token workspace claim must match the pinned workspace", async () => {
  const projectAToken = await tokenFor("project-a");
  const ok = await mcpReq("https://workbench.example.com/mcp/project-a", projectAToken);
  assert.equal(ok.status, 200);
  const mismatch = await mcpReq("https://workbench.example.com/mcp/project-b", projectAToken);
  assert.equal(mismatch.status, 401);
  // No workspace claim (client omitted resource indicator): URL still pins.
  const bareToken = await tokenFor(undefined);
  const bare = await mcpReq("https://workbench.example.com/mcp/project-b", bareToken);
  assert.equal(bare.status, 200);
});

test("tools/list filters cf by profile; instructions are per workspace", async () => {
  const full = toolsForWorkspace(WORKSPACES["project-a"]).map((t) => t.name);
  const light = toolsForWorkspace(WORKSPACES["project-b"]).map((t) => t.name);
  assert.ok(full.includes("cf"));
  assert.ok(!light.includes("cf"));
  assert.ok(light.includes("remove_worktree"));
  assert.equal(full.length, 15);
  assert.equal(light.length, 14);

  const token = await tokenFor("project-b");
  const init = await (await mcpReq(
    "https://workbench.example.com/mcp/project-b", token,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
  )).json();
  assert.equal(init.result.serverInfo.name, "workbench-mcp");
  assert.match(init.result.instructions, /project-b/);
  assert.ok(!init.result.instructions.includes("s:review"), "light profile has no label workflow");
});

test("worktree root resolution: internal default, external same interface", () => {
  const ws = WORKSPACES["project-a"];
  assert.equal(worktreeRootDir(ws, "issue-42"), "/data/home/workspaces/project-a/.worktrees/issue-42");
  assert.equal(
    worktreeRootDir(ws, "issue-42", "external"),
    "/data/home/workspaces/.worktrees/project-a/issue-42",
  );
  const main = makeWorkspaceContext(ws, undefined);
  assert.equal(main.rootDir, "/data/home/workspaces/project-a");
  assert.equal(main.worktree, null);
  const wt = makeWorkspaceContext(ws, "issue-42", "external");
  assert.equal(wt.rootDir, "/data/home/workspaces/.worktrees/project-a/issue-42");
  assert.equal(wt.worktree.slug, "issue-42");
});

test("worktree slug validation rejects traversal and junk", () => {
  for (const bad of ["../evil", "a/b", "..", ".hidden", "a..b", "", "UPPER", "x".repeat(65), "-lead"]) {
    assert.throws(() => assertWorktreeSlug(bad), /invalid worktree slug/, JSON.stringify(bad));
  }
  assert.equal(assertWorktreeSlug("issue-42"), "issue-42");
  assert.throws(
    () => makeWorkspaceContext(WORKSPACES["project-a"], "../project-b"),
    /invalid worktree slug/,
  );
});

test("project-b repo tools fail closed until config is filled in", async () => {
  await assert.rejects(
    callTool("start_task", { issue_number: 1, branch: "feat/x" },
      { INSTABOX_API_KEY: "ibk_test_placeholder", INSTABOX_MACHINE_ID: "m_test" },
      { workspace: "project-b", fetchImpl: async () => { throw new Error("must not call"); }, sleepImpl: async () => {} }),
    /not configured yet/,
  );
  await assert.rejects(
    callTool("cf", { args: ["workers", "list"] },
      { INSTABOX_API_KEY: "ibk_test_placeholder", INSTABOX_MACHINE_ID: "m_test", CF_API_TOKEN: "x" },
      { workspace: "project-b", fetchImpl: async () => { throw new Error("must not call"); }, sleepImpl: async () => {} }),
    /cf tool is not enabled/,
  );
});

test("healthz and icon endpoints", async () => {
  const health = await (await handleRequest(
    new Request("https://workbench.example.com/healthz"), ENV,
  )).json();
  assert.deepEqual(health, { ok: true });

  const icon = await handleRequest(new Request("https://workbench.example.com/icon.png"), ENV);
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get("Content-Type"), /image\/png/);
  const bytes = new Uint8Array(await icon.arrayBuffer());
  assert.ok(bytes.length > 1000, "icon body present");
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], "PNG magic");

  const root = await handleRequest(new Request("https://workbench.example.com/"), ENV);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /rel="icon"/);
});

test("write lock serialises same workspace+worktree, parallel across workspaces", async () => {
  const order = [];
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  const mkClient = (tag, wait) => ({
    workspaceDir: "",
    withLease: async (ttl, fn) => fn(),
    writeFile: async () => {
      order.push(`${tag}:start`);
      if (wait) await gate;
      order.push(`${tag}:end`);
    },
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });
  const env = { INSTABOX_API_KEY: "ibk_test_placeholder", INSTABOX_MACHINE_ID: "m_test" };
  const p1 = callTool("write_file", { path: "a.md", content: "x" }, env,
    { workspace: "project-a", client: mkClient("a1", true) });
  const p2 = callTool("write_file", { path: "b.md", content: "x" }, env,
    { workspace: "project-a", client: mkClient("a2", false) });
  const p3 = callTool("write_file", { path: "c.md", content: "x" }, env,
    { workspace: "project-b", client: mkClient("b1", false) });
  await new Promise((r) => setTimeout(r, 50));
  // b1 finished while a1 still holds its lock; a2 not started.
  assert.deepEqual(order, ["a1:start", "b1:start", "b1:end"]);
  releaseFirst();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(order, ["a1:start", "b1:start", "b1:end", "a1:end", "a2:start", "a2:end"]);
});
