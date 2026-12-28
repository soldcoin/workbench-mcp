import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { TOOLS, callTool } from "../src/tools.js";
import { WORKSPACES, worktreeRootDir } from "../src/workspaces.js";
import { _resetTokenCacheForTests } from "../src/github.js";
import { createRunnerServer } from "../runner/server.mjs";

function readText(relPath) {
  return readFileSync(new URL(relPath, import.meta.url), "utf8").replaceAll("\r\n", "\n");
}

const readme = readText("../README.md");
const worktreeGuide = readText("../docs/worktrees.md");
const workspacesSource = readText("../src/workspaces.js");

const WORKTREE_SCOPED_TOOLS = [
  "workspace_status", "start_task", "task_context", "health_check", "exec",
  "read_file", "write_file", "write_files", "finish_task", "git_push_branch",
  "gh", "cf", "create_pull_request",
];

const BLANKET_ISOLATION_PATTERNS = [
  /no ancestor\b[^.\n]*node_modules/i,
  /\bfull(?:y)? dependency isolation\b/i,
  /guarantee\b[^.\n]*cannot fall back to[^.\n]*ancestor config/i,
];

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  return res.stdout;
}

async function createTarballPackage(stagingDir, vendorDir, name, version, exportValue) {
  const pkgDir = path.join(stagingDir, `${name}-${version}`);
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name, version, type: "module", main: "index.js" }, null, 2) + "\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(pkgDir, "index.js"),
    `export const value = ${JSON.stringify(exportValue)};\n`,
    "utf8",
  );
  const tgzName = runCmd("npm", ["pack", "--pack-destination", vendorDir], { cwd: pkgDir }).trim().split("\n").pop();
  return tgzName;
}

async function createWorktreeFixture() {
  // Resolve Python while the caller's HOME and version-manager environment
  // are still intact (e.g. Cloudflare Workers Builds uses asdf shims).
  const pythonExecutable = runCmd("python3", ["-c", "import sys; print(sys.executable)"]).trim();
  assert.ok(path.isAbsolute(pythonExecutable), "expected an absolute Python executable");
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-worktree-deps-"));
  const stagingDir = path.join(rootDir, "staging");
  const bareDir = path.join(rootDir, "origin.git");
  const binDir = path.join(rootDir, "bin");
  const homeDir = path.join(rootDir, "home");
  const shimDir = path.join(rootDir, "shims");
  const cloneDir = path.join(rootDir, "workspaces", "demo");

  await fs.mkdir(stagingDir, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(shimDir, { recursive: true });
  // Keep a failing shim ahead of the inherited PATH to reproduce the CI
  // failure in every run. The fixture-local wrapper must shadow it, without
  // requiring the runner to inherit extra environment variables.
  await fs.writeFile(
    path.join(shimDir, "python3"),
    "#!/bin/sh\necho 'Python shim unavailable in fixture HOME' >&2\nexit 127\n",
    { mode: 0o755 },
  );
  const quotedPython = "'" + pythonExecutable.replaceAll("'", "'\\''") + "'";
  await fs.writeFile(
    path.join(binDir, "python3"),
    `#!/bin/sh\nexec ${quotedPython} "$@"\n`,
    { mode: 0o755 },
  );
  await fs.mkdir(path.dirname(cloneDir), { recursive: true });
  const nodeBinDir = path.dirname(process.execPath);
  await fs.writeFile(
    path.join(homeDir, ".profile"),
    `export PATH=${JSON.stringify(`${binDir}:${shimDir}:${nodeBinDir}:${process.env.PATH || ""}`)}:"$PATH"\n`,
    "utf8",
  );

  // Stub gh CLI so start_task exercises real git/worktree commands offline.
  const ghStubPath = path.join(binDir, "gh");
  await fs.writeFile(
    ghStubPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "issue" && "$2" == "view" ]]; then
  echo '{"number":20,"title":"Fixture issue","state":"OPEN","labels":[],"body":"Fixture body"}'
elif [[ "$1" == "label" && "$2" == "list" ]]; then
  echo '[]'
elif [[ "$1" == "pr" && "$2" == "list" ]]; then
  echo '[]'
else
  echo '{}'
fi
`,
    { mode: 0o755 },
  );

  runCmd("git", ["init", "--bare", "--initial-branch=main", bareDir]);
  runCmd("git", ["clone", bareDir, cloneDir]);
  runCmd("git", ["config", "user.name", "example-user"], { cwd: cloneDir });
  runCmd("git", ["config", "user.email", "dev@example.com"], { cwd: cloneDir });

  const vendorDir = path.join(cloneDir, "vendor");
  await fs.mkdir(vendorDir, { recursive: true });
  const primaryV1 = await createTarballPackage(stagingDir, vendorDir, "primary-pkg", "1.0.0", "primary@1.0.0");
  const primaryV2 = await createTarballPackage(stagingDir, vendorDir, "primary-pkg", "2.0.0", "primary@2.0.0");
  const removedV1 = await createTarballPackage(stagingDir, vendorDir, "removed-pkg", "1.0.0", "removed@1.0.0");
  const branchV2 = await createTarballPackage(stagingDir, vendorDir, "branch-pkg", "2.0.0", "branch@2.0.0");

  await fs.writeFile(path.join(cloneDir, ".gitignore"), "node_modules/\n.build-out/\n", "utf8");
  await fs.mkdir(path.join(cloneDir, "scripts"), { recursive: true });
  await fs.writeFile(
    path.join(cloneDir, "scripts", "check-local-build.mjs"),
    `import fs from "node:fs";
import path from "node:path";

const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
for (const dep of Object.keys(pkg.dependencies || {})) {
  const localManifest = path.join(process.cwd(), "node_modules", dep, "package.json");
  if (!fs.existsSync(localManifest)) {
    console.error(\`missing project-local dependency: \${dep}\`);
    process.exit(1);
  }
}
fs.mkdirSync(path.join(process.cwd(), ".build-out"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), ".build-out", "ok.txt"), "built\\n", "utf8");
console.log("local-build-ok");
`,
    "utf8",
  );

  // Base branch (main): primary-pkg@1.0.0 + removed-pkg@1.0.0
  await fs.writeFile(
    path.join(cloneDir, "package.json"),
    JSON.stringify({
      name: "fixture-workspace",
      version: "1.0.0",
      type: "module",
      scripts: { build: "node scripts/check-local-build.mjs" },
      dependencies: {
        "primary-pkg": `file:vendor/${primaryV1}`,
        "removed-pkg": `file:vendor/${removedV1}`,
      },
    }, null, 2) + "\n",
    "utf8",
  );
  runCmd("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: cloneDir });
  runCmd("git", ["add", "."], { cwd: cloneDir });
  runCmd("git", ["commit", "-m", "chore: initial main lockfile"], { cwd: cloneDir });
  runCmd("git", ["push", "-u", "origin", "main"], { cwd: cloneDir });

  // Feature branch with a changed lockfile: removes removed-pkg, upgrades primary-pkg to 2.0.0, adds branch-pkg@2.0.0
  runCmd("git", ["checkout", "-b", "feat/lockfile-update"], { cwd: cloneDir });
  await fs.writeFile(
    path.join(cloneDir, "package.json"),
    JSON.stringify({
      name: "fixture-workspace",
      version: "1.0.0",
      type: "module",
      scripts: { build: "node scripts/check-local-build.mjs" },
      dependencies: {
        "primary-pkg": `file:vendor/${primaryV2}`,
        "branch-pkg": `file:vendor/${branchV2}`,
      },
    }, null, 2) + "\n",
    "utf8",
  );
  await fs.rm(path.join(cloneDir, "package-lock.json"), { force: true });
  runCmd("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: cloneDir });
  runCmd("git", ["add", "package.json", "package-lock.json"], { cwd: cloneDir });
  runCmd("git", ["commit", "-m", "chore: update lockfile dependencies"], { cwd: cloneDir });
  runCmd("git", ["push", "-u", "origin", "feat/lockfile-update"], { cwd: cloneDir });

  // Return primary clone to main and install its locked dependencies.
  runCmd("git", ["checkout", "main"], { cwd: cloneDir });
  runCmd("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: cloneDir });

  const server = createRunnerServer({
    token: "wt-deps-runner-token",
    rootDir,
    baseEnv: { ...process.env, HOME: homeDir, PATH: `${binDir}:${shimDir}:${nodeBinDir}:${process.env.PATH || ""}` },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    EXECUTION_BACKEND: "local",
    RUNNER_URL: baseUrl,
    RUNNER_TOKEN: "wt-deps-runner-token",
    WORKBENCH_HOME: rootDir,
    WORKSPACE_DIR: cloneDir,
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
    GITHUB_INSTALLATION_ID: "999",
    WORKSPACES_JSON: JSON.stringify({
      demo: {
        repoOwner: "example-owner",
        repoName: "demo",
        baseBranch: "main",
        gitUserName: "example-user",
        gitUserEmail: "dev@example.com",
        profile: { governance: "light" },
      },
    }),
  };

  const fetchImpl = async (url, init) => {
    if (String(url).includes("api.github.com/app/installations")) {
      return new Response(
        JSON.stringify({ token: "ghs_SECRET_PLACEHOLDER", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    return globalThis.fetch(url, init);
  };

  return {
    rootDir,
    cloneDir,
    env,
    deps: { workspace: "demo", fetchImpl, sleepImpl: async () => {} },
    close: async () => {
      await server.shutdown({ graceMs: 100, hardTimeoutMs: 1000 });
      await fs.rm(rootDir, { recursive: true, force: true });
    },
  };
}

test("tool metadata describes ancestor resolution limits, scopes external isolation to the primary clone, and uses actual paths", () => {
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
    for (const pattern of BLANKET_ISOLATION_PATTERNS) {
      assert.doesNotMatch(
        prop.description,
        pattern,
        `${name} must not overstate external worktree isolation (${pattern})`,
      );
    }
    assert.match(prop.description, /ancestor/i, `${name} explains ancestor resolution`);
    assert.match(prop.description, /cf build/i, `${name} notes local node_modules requirement for cf build`);
    assert.match(prop.description, /npm ci/i, `${name} notes npm ci setup`);
    assert.match(
      prop.description,
      /<WORKBENCH_HOME>\/workspaces\/\.worktrees\/<workspace>\/<slug>/,
      `${name} documents the actual external worktree path template`,
    );
    assert.match(
      prop.description,
      /outside the primary clone[^)]*primary clone's node_modules/i,
      `${name} scopes external guarantee to avoiding the primary clone's node_modules`,
    );
    assert.match(
      prop.description,
      /still searches shared ancestor directories/i,
      `${name} warns that Node still searches shared ancestor directories above external worktrees`,
    );
    assert.match(
      prop.description,
      /parent directories free of node_modules\/config/i,
      `${name} notes clean parent directories for strict isolation`,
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

test("documented worktree paths and source comments match worktreeRootDir and reject blanket isolation claims", () => {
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

  for (const [label, content] of [
    ["docs/worktrees.md", worktreeGuide],
    ["README.md", readme],
    ["src/workspaces.js", workspacesSource],
  ]) {
    assert.doesNotMatch(content, /\/data\/home\/worktrees\//, `${label} must not reference /data/home/worktrees/`);
    for (const pattern of BLANKET_ISOLATION_PATTERNS) {
      assert.doesNotMatch(content, pattern, `${label} must not make blanket isolation claim (${pattern})`);
    }
  }

  assert.match(workspacesSource, /still searches shared ancestor directories above the external worktree/i);
  assert.match(workspacesSource, /clean parent directories/i);
});

test("worktree guide and README cover ancestor limits, shared-ancestor lookup, selection criteria, local npm ci, and lockfile changes", () => {
  assert.match(readme, /## Worktrees/);
  assert.ok(readme.includes("](docs/worktrees.md)"), "README links to docs/worktrees.md");
  assert.match(readme, /cf build/);
  assert.match(readme, /npm ci/);
  assert.match(readme, /will not fall back to the primary checkout's `node_modules\/`/);
  assert.match(readme, /still searches shared ancestor directories above the external worktree/i);
  assert.match(readme, /shared parent directories free of `node_modules\/`/i);

  assert.match(worktreeGuide, /import\.meta\.resolve\("@cloudflare\/vite-plugin"\)/);
  assert.match(worktreeGuide, /cf build/);
  assert.match(worktreeGuide, /npm ci/);
  assert.match(worktreeGuide, /npm run build/);
  assert.match(worktreeGuide, /package-lock\.json/);
  assert.match(worktreeGuide, /worktree_location:\s*"external"/);
  assert.match(worktreeGuide, /does not create `node_modules` symlinks/i);
  assert.match(worktreeGuide, /remove_worktree/);
  assert.match(worktreeGuide, /will not fall back to the primary checkout's `node_modules\/`/);
  assert.match(worktreeGuide, /Even after updating `package-lock\.json` and running `npm ci`/i);
  assert.match(worktreeGuide, /shared ancestor `node_modules\/`/i);
  assert.match(worktreeGuide, /configuration files from shared parent directories/i);
  assert.match(worktreeGuide, /clean parent directory/i);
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

test("real internal and external worktrees: ancestor resolution, changed lockfiles, shared-ancestor pollution, and cleanup guards", async () => {
  _resetTokenCacheForTests();
  const fixture = await createWorktreeFixture();
  try {
    const { rootDir, cloneDir, env, deps } = fixture;
    const primaryPkgBefore = await fs.readFile(path.join(cloneDir, "node_modules", "primary-pkg", "package.json"), "utf8");
    const primaryRemovedBefore = await fs.readFile(path.join(cloneDir, "node_modules", "removed-pkg", "package.json"), "utf8");

    // --- 1. Internal worktree (unchanged lockfile) ---
    const internalStart = await callTool(
      "start_task",
      { issue_number: 20, branch: "fix/internal-build", worktree: "wt-internal", worktree_location: "internal" },
      env,
      deps,
    );
    assert.equal(internalStart.isError, false, internalStart.content[0].text);

    const internalDir = path.join(cloneDir, ".worktrees", "wt-internal");
    assert.equal(runCmd("git", ["status", "--porcelain"], { cwd: cloneDir }).trim(), "", "primary clone stays clean");
    await assert.rejects(fs.lstat(path.join(internalDir, "node_modules")), /ENOENT/, "no implicit node_modules or symlink");

    // Node resolves ancestor package from primary clone, while project-local build check fails.
    const internalResolve = await callTool(
      "exec",
      {
        cmd: "node --input-type=module -e 'console.log(import.meta.resolve(\"primary-pkg\"))'",
        worktree: "wt-internal",
        worktree_location: "internal",
      },
      env,
      deps,
    );
    assert.equal(internalResolve.isError, false, internalResolve.content[0].text);
    assert.ok(
      internalResolve.content[0].text.includes(path.join(cloneDir, "node_modules", "primary-pkg")),
      "internal worktree walks up to primary clone node_modules",
    );

    const internalBuildBefore = await callTool(
      "exec",
      { cmd: "npm run build", worktree: "wt-internal", worktree_location: "internal" },
      env,
      deps,
    );
    assert.equal(internalBuildBefore.isError, true, "project-local build check must fail before npm ci");
    assert.match(internalBuildBefore.content[0].text, /missing project-local dependency: primary-pkg/);

    // Documented local setup: npm ci && npm run build succeeds in the internal worktree.
    const internalBuildAfter = await callTool(
      "exec",
      {
        cmd: "npm ci --ignore-scripts --no-audit --no-fund && npm run build",
        worktree: "wt-internal",
        worktree_location: "internal",
      },
      env,
      deps,
    );
    assert.equal(internalBuildAfter.isError, false, internalBuildAfter.content[0].text);
    assert.match(internalBuildAfter.content[0].text, /local-build-ok/);
    const internalNmStat = await fs.lstat(path.join(internalDir, "node_modules"));
    assert.equal(internalNmStat.isSymbolicLink(), false, "local node_modules is a real directory, not a symlink");
    assert.equal(runCmd("git", ["status", "--porcelain"], { cwd: internalDir }).trim(), "", "gitignored node_modules/.build-out keep status clean");

    // Cleanup protection: dirty untracked file blocks remove_worktree; removing it allows clean removal without --force while keeping branch.
    await fs.writeFile(path.join(internalDir, "dirty.txt"), "uncommitted\n", "utf8");
    const dirtyInternalRemove = await callTool(
      "remove_worktree",
      { worktree: "wt-internal", worktree_location: "internal" },
      env,
      deps,
    );
    assert.equal(dirtyInternalRemove.isError, true, "dirty internal worktree must refuse removal without force");
    await fs.access(internalDir);

    await fs.rm(path.join(internalDir, "dirty.txt"));
    const cleanInternalRemove = await callTool(
      "remove_worktree",
      { worktree: "wt-internal", worktree_location: "internal" },
      env,
      deps,
    );
    assert.equal(cleanInternalRemove.isError, false, cleanInternalRemove.content[0].text);
    await assert.rejects(fs.access(internalDir), /ENOENT/, "internal worktree removed");
    assert.ok(
      runCmd("git", ["show-ref", "--verify", "refs/heads/fix/internal-build"], { cwd: cloneDir }).trim().length > 0,
      "internal worktree branch is preserved after removal",
    );

    // --- 2. External worktree (changed lockfile + shared ancestor pollution) ---
    const sharedAncestorNm = path.join(rootDir, "workspaces", "node_modules");
    const ancestorPkgDir = path.join(sharedAncestorNm, "ancestor-only");
    await fs.mkdir(ancestorPkgDir, { recursive: true });
    await fs.writeFile(
      path.join(ancestorPkgDir, "package.json"),
      JSON.stringify({ name: "ancestor-only", version: "0.1.0", type: "module", main: "index.js" }, null, 2) + "\n",
      "utf8",
    );
    await fs.writeFile(path.join(ancestorPkgDir, "index.js"), "export const value = 'from-shared-ancestor';\n", "utf8");

    const externalStart = await callTool(
      "start_task",
      { issue_number: 21, branch: "feat/lockfile-update", worktree: "wt-external", worktree_location: "external" },
      env,
      deps,
    );
    assert.equal(externalStart.isError, false, externalStart.content[0].text);

    const externalDir = path.join(rootDir, "workspaces", ".worktrees", "demo", "wt-external");
    await assert.rejects(fs.lstat(path.join(externalDir, "node_modules")), /ENOENT/, "fresh external worktree has no node_modules");

    // Before npm ci: primary clone's packages are NOT reachable, proving external avoids fallback to primary clone.
    const externalPrimaryBefore = await callTool(
      "exec",
      {
        cmd: "node --input-type=module -e 'import.meta.resolve(\"primary-pkg\")'",
        worktree: "wt-external",
        worktree_location: "external",
      },
      env,
      deps,
    );
    assert.equal(externalPrimaryBefore.isError, true, "external worktree must not resolve primary clone packages before npm ci");
    assert.match(externalPrimaryBefore.content[0].text, /ERR_MODULE_NOT_FOUND/);

    // Before npm ci: shared ancestor package IS still reachable via Node's upward walk.
    const externalAncestorBefore = await callTool(
      "exec",
      {
        cmd: "node --input-type=module -e 'console.log(import.meta.resolve(\"ancestor-only\"))'",
        worktree: "wt-external",
        worktree_location: "external",
      },
      env,
      deps,
    );
    assert.equal(externalAncestorBefore.isError, false, externalAncestorBefore.content[0].text);
    assert.ok(
      externalAncestorBefore.content[0].text.includes(path.join(ancestorPkgDir, "index.js")),
      "external worktree still resolves packages in shared ancestor directories before npm ci",
    );

    // Install branch-specific lockfile with npm ci and build locally.
    const externalInstallAndBuild = await callTool(
      "exec",
      {
        cmd: "npm ci --ignore-scripts --no-audit --no-fund && npm run build",
        worktree: "wt-external",
        worktree_location: "external",
      },
      env,
      deps,
    );
    assert.equal(externalInstallAndBuild.isError, false, externalInstallAndBuild.content[0].text);
    assert.match(externalInstallAndBuild.content[0].text, /local-build-ok/);

    // After npm ci: branch dependencies resolve to the branch's versions; removed primary-only package stays unresolvable.
    const externalDepsCheck = await callTool(
      "exec",
      {
        cmd: "node --input-type=module -e 'import { value as p } from \"primary-pkg\"; import { value as b } from \"branch-pkg\"; console.log(p, b)'",
        worktree: "wt-external",
        worktree_location: "external",
      },
      env,
      deps,
    );
    assert.equal(externalDepsCheck.isError, false, externalDepsCheck.content[0].text);
    assert.match(externalDepsCheck.content[0].text, /primary@2\.0\.0 branch@2\.0\.0/);

    const externalRemovedCheck = await callTool(
      "exec",
      {
        cmd: "node --input-type=module -e 'import.meta.resolve(\"removed-pkg\")'",
        worktree: "wt-external",
        worktree_location: "external",
      },
      env,
      deps,
    );
    assert.equal(externalRemovedCheck.isError, true, "removed-pkg from primary clone remains unreachable in external worktree");
    assert.match(externalRemovedCheck.content[0].text, /ERR_MODULE_NOT_FOUND/);

    // Critical boundary: even after lockfile change + npm ci, shared ancestor pollution STILL resolves!
    const externalAncestorAfter = await callTool(
      "exec",
      {
        cmd: "node --input-type=module -e 'import { value } from \"ancestor-only\"; console.log(value, import.meta.resolve(\"ancestor-only\"))'",
        worktree: "wt-external",
        worktree_location: "external",
      },
      env,
      deps,
    );
    assert.equal(externalAncestorAfter.isError, false, externalAncestorAfter.content[0].text);
    assert.match(externalAncestorAfter.content[0].text, /from-shared-ancestor/);
    assert.ok(
      externalAncestorAfter.content[0].text.includes(path.join(ancestorPkgDir, "index.js")),
      "shared ancestor package still resolves after npm ci on a changed lockfile",
    );

    // Cleaning the shared ancestor directory restores strict isolation for undeclared packages.
    await fs.rm(sharedAncestorNm, { recursive: true, force: true });
    const externalAncestorCleaned = await callTool(
      "exec",
      {
        cmd: "node --input-type=module -e 'import.meta.resolve(\"ancestor-only\")'",
        worktree: "wt-external",
        worktree_location: "external",
      },
      env,
      deps,
    );
    assert.equal(externalAncestorCleaned.isError, true, "cleaning shared ancestor node_modules prevents undeclared resolution");
    assert.match(externalAncestorCleaned.content[0].text, /ERR_MODULE_NOT_FOUND/);

    // Cleanup protection for external worktree: dirty file blocks removal; clean tree removes without force and keeps branch.
    await fs.writeFile(path.join(externalDir, "dirty.txt"), "uncommitted\n", "utf8");
    const dirtyExternalRemove = await callTool(
      "remove_worktree",
      { worktree: "wt-external", worktree_location: "external" },
      env,
      deps,
    );
    assert.equal(dirtyExternalRemove.isError, true, "dirty external worktree must refuse removal without force");
    await fs.access(externalDir);

    await fs.rm(path.join(externalDir, "dirty.txt"));
    const cleanExternalRemove = await callTool(
      "remove_worktree",
      { worktree: "wt-external", worktree_location: "external" },
      env,
      deps,
    );
    assert.equal(cleanExternalRemove.isError, false, cleanExternalRemove.content[0].text);
    await assert.rejects(fs.access(externalDir), /ENOENT/, "external worktree removed");
    assert.ok(
      runCmd("git", ["show-ref", "--verify", "refs/heads/feat/lockfile-update"], { cwd: cloneDir }).trim().length > 0,
      "external worktree branch is preserved after removal",
    );

    // Primary clone files, status, and dependency tree remain completely untouched.
    assert.equal(runCmd("git", ["status", "--porcelain"], { cwd: cloneDir }).trim(), "", "primary clone status unchanged");
    assert.equal(
      await fs.readFile(path.join(cloneDir, "node_modules", "primary-pkg", "package.json"), "utf8"),
      primaryPkgBefore,
      "primary clone primary-pkg unchanged",
    );
    assert.equal(
      await fs.readFile(path.join(cloneDir, "node_modules", "removed-pkg", "package.json"), "utf8"),
      primaryRemovedBefore,
      "primary clone removed-pkg unchanged",
    );
  } finally {
    _resetTokenCacheForTests();
    await fixture.close();
  }
});
