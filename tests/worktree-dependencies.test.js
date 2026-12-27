import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { TOOLS, callTool } from "../src/tools.js";
import { WORKSPACES, worktreeRootDir } from "../src/workspaces.js";
import { _resetTokenCacheForTests } from "../src/github.js";

function readText(relPath) {
  return readFileSync(new URL(relPath, import.meta.url), "utf8").replaceAll("\r\n", "\n");
}

const readme = readText("../README.md");
const worktreeGuide = readText("../docs/worktrees.md");

const WORKTREE_SCOPED_TOOLS = [
  "workspace_status", "start_task", "task_context", "health_check", "exec",
  "read_file", "write_file", "write_files", "finish_task", "git_push_branch",
  "gh", "cf", "create_pull_request",
];

test("tool metadata describes ancestor resolution limits and actual external worktree path", () => {
  const byName = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool]));

  for (const name of WORKTREE_SCOPED_TOOLS) {
    const prop = byName[name]?.inputSchema?.properties?.worktree_location;
    assert.ok(prop, `${name} exposes worktree_location`);
    assert.deepEqual(prop.enum, ["internal", "external"], `${name} worktree_location enum`);
    assert.doesNotMatch(
      prop.description,
      /shares node_modules/i,
      `${name} must not claim internal worktrees share node_modules unconditionally`,
    );
    assert.doesNotMatch(
      prop.description,
      /\/data\/home\/worktrees\//,
      `${name} must not advertise the wrong /data/home/worktrees/ path`,
    );
    assert.match(prop.description, /ancestor/i, `${name} explains ancestor resolution`);
    assert.match(prop.description, /cf build/i, `${name} notes local node_modules requirement for cf build`);
    assert.match(prop.description, /npm ci/i, `${name} notes npm ci setup`);
    assert.match(
      prop.description,
      /<WORKBENCH_HOME>\/workspaces\/\.worktrees\/<workspace>\/<slug>/,
      `${name} documents the actual external worktree path template`,
    );
  }

  const removeLoc = byName.remove_worktree?.inputSchema?.properties?.worktree_location;
  assert.ok(removeLoc, "remove_worktree exposes worktree_location");
  assert.deepEqual(removeLoc.enum, ["internal", "external"]);
  assert.doesNotMatch(removeLoc.description, /\/data\/home\/worktrees\//);
  assert.match(
    removeLoc.description,
    /<WORKBENCH_HOME>\/workspaces\/\.worktrees\/<workspace>\/<slug>/,
  );
});

test("documented worktree paths match worktreeRootDir for default and custom WORKBENCH_HOME", () => {
  const ws = WORKSPACES["project-a"];
  assert.equal(
    worktreeRootDir(ws, "issue-42", "internal"),
    "/data/home/workspaces/project-a/.worktrees/issue-42",
  );
  assert.equal(
    worktreeRootDir(ws, "issue-42", "external"),
    "/data/home/workspaces/.worktrees/project-a/issue-42",
  );
  assert.equal(
    worktreeRootDir(ws, "issue-42", "external", { WORKBENCH_HOME: "/home/runner/workbench" }),
    "/home/runner/workbench/workspaces/.worktrees/project-a/issue-42",
  );
  assert.ok(worktreeGuide.includes("/data/home/workspaces/project-a/.worktrees/issue-42"));
  assert.ok(worktreeGuide.includes("/data/home/workspaces/.worktrees/project-a/issue-42"));
  assert.ok(worktreeGuide.includes("<WORKBENCH_HOME>/workspaces/.worktrees/<workspace>/<slug>"));
  assert.doesNotMatch(worktreeGuide, /\/data\/home\/worktrees\//);
  assert.doesNotMatch(readme, /\/data\/home\/worktrees\//);
});

test("worktree guide and README cover ancestor limits, selection criteria, local npm ci, and lockfile changes", () => {
  assert.match(readme, /## Worktrees/);
  assert.ok(readme.includes("](docs/worktrees.md)"), "README links to docs/worktrees.md");
  assert.match(readme, /cf build/);
  assert.match(readme, /npm ci/);

  assert.match(worktreeGuide, /import\.meta\.resolve\("@cloudflare\/vite-plugin"\)/);
  assert.match(worktreeGuide, /cf build/);
  assert.match(worktreeGuide, /npm ci/);
  assert.match(worktreeGuide, /npm run build/);
  assert.match(worktreeGuide, /package-lock\.json/);
  assert.match(worktreeGuide, /worktree_location:\s*"external"/);
  assert.match(worktreeGuide, /does not create `node_modules` symlinks/i);
  assert.match(worktreeGuide, /remove_worktree/);
});

test("start_task worktree preparation preserves isolation without symlinking or mutating node_modules", async () => {
  _resetTokenCacheForTests();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    INSTABOX_API_KEY: "ibk_test",
    INSTABOX_MACHINE_ID: "m_test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
  };

  for (const location of ["internal", "external"]) {
    const execBodies = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("api.github.com/app/installations")) {
        return new Response(
          JSON.stringify({ token: "ghs_SECRET_PLACEHOLDER", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/activity-leases/")) return new Response(null, { status: 200 });
      if (u.endsWith("/exec")) {
        const body = JSON.parse(init.body);
        execBodies.push(body);
        const stdout = body.cmd.includes("start_task report")
          ? "## start_task report\nmode: new branch fix/issue-20"
          : "created";
        return new Response(
          JSON.stringify({ exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const res = await callTool(
      "start_task",
      {
        issue_number: 20,
        branch: "fix/issue-20",
        worktree: "issue-20",
        worktree_location: location,
      },
      env,
      { fetchImpl, sleepImpl: async () => {} },
    );
    assert.equal(res.isError, false, location);
    const prep = execBodies.find((b) => b.cmd.includes("worktree add"));
    assert.ok(prep, `${location} runs worktree preparation`);
    assert.doesNotMatch(prep.cmd, /\bln\b/, `${location} must not create symlinks`);
    assert.doesNotMatch(prep.cmd, /node_modules/, `${location} must not touch node_modules`);
    assert.doesNotMatch(prep.cmd, /\bnpm\b/, `${location} must not implicitly run npm`);
    if (location === "internal") {
      assert.ok(prep.cmd.includes(".git/info/exclude"), "internal worktree adds .worktrees/ to .git/info/exclude");
      assert.ok(prep.cmd.includes("/data/home/workspaces/project-a/.worktrees/issue-20"));
    } else {
      assert.ok(prep.cmd.includes("/data/home/workspaces/.worktrees/project-a/issue-20"));
    }
  }
  _resetTokenCacheForTests();
});
