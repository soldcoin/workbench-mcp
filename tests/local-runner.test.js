import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveExecutionBackend, createExecutorClient } from "../src/executor.js";
import { InstaBoxClient } from "../src/instabox.js";
import { LocalRunnerClient } from "../src/local-runner.js";
import { resolveHomeDir, resolveWorkspacesDir, getWorkspaces, makeWorkspaceContext, eventLogPath } from "../src/workspaces.js";
import { callTool } from "../src/tools.js";
import { createRunnerServer, buildChildEnv, resolveRunnerToken, ProcessGroupRegistry } from "../runner/server.mjs";
import { parseLinuxProcStat, inspectLinuxProcessGroup } from "../runner/process-groups.mjs";

const RUNNER_SCRIPT = fileURLToPath(new URL("../runner/server.mjs", import.meta.url));

async function startTempRunner(token = "test-runner-token-123", opts = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-local-runner-"));
  const server = createRunnerServer({ token, rootDir, baseEnv: opts.baseEnv });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    server,
    rootDir,
    baseUrl,
    token,
    close: async () => {
      await server.shutdown({ graceMs: 100, hardTimeoutMs: 1000 });
      await fs.rm(rootDir, { recursive: true, force: true });
    },
  };
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  throw new Error(`timed out waiting for file: ${filePath}`);
}

async function spawnCliRunner(rootDir, token) {
  const child = spawn(process.execPath, [RUNNER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      RUNNER_TOKEN: token,
      RUNNER_ROOT: rootDir,
      RUNNER_HOST: "127.0.0.1",
      RUNNER_PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`runner did not start: ${stderr}`)), 5000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`runner exited early (${code}): ${stderr}`));
    });
  });

  return { child, baseUrl };
}

test("resolveExecutionBackend preserves InstaBox default and auto-detects local mode", () => {
  assert.equal(resolveExecutionBackend({}), "instabox");
  assert.equal(
    resolveExecutionBackend({ INSTABOX_API_KEY: "ibk", INSTABOX_MACHINE_ID: "m1" }),
    "instabox",
  );
  assert.equal(
    resolveExecutionBackend({ INSTABOX_API_KEY: "ibk", RUNNER_URL: "http://127.0.0.1:8788" }),
    "instabox",
  );
  assert.equal(
    resolveExecutionBackend({ RUNNER_URL: "http://127.0.0.1:8788" }),
    "local",
  );
  assert.equal(
    resolveExecutionBackend({ EXECUTION_BACKEND: "local", INSTABOX_API_KEY: "ibk" }),
    "local",
  );
  assert.equal(
    resolveExecutionBackend({ EXECUTION_BACKEND: "INSTABOX", RUNNER_URL: "http://127.0.0.1:8788" }),
    "instabox",
  );
  assert.throws(
    () => resolveExecutionBackend({ EXECUTION_BACKEND: "docker" }),
    /invalid EXECUTION_BACKEND/,
  );
});

test("createExecutorClient returns the right client class and respects deps.client override", () => {
  const mock = { custom: true };
  assert.equal(createExecutorClient({}, { client: mock }), mock);
  assert.ok(createExecutorClient({ INSTABOX_API_KEY: "k", INSTABOX_MACHINE_ID: "m" }) instanceof InstaBoxClient);
  assert.ok(createExecutorClient({ EXECUTION_BACKEND: "local", RUNNER_URL: "http://127.0.0.1:8788", RUNNER_TOKEN: "t" }) instanceof LocalRunnerClient);
});

test("LocalRunnerClient fails closed on missing or invalid RUNNER_URL / RUNNER_TOKEN", async () => {
  const noUrl = new LocalRunnerClient({ RUNNER_TOKEN: "tok" });
  await assert.rejects(() => noUrl.exec({ cmd: "echo hi", cwd: "/tmp" }), /RUNNER_URL secret is not set/);

  const badUrl = new LocalRunnerClient({ RUNNER_URL: "ftp://example.com", RUNNER_TOKEN: "tok" });
  await assert.rejects(() => badUrl.exec({ cmd: "echo hi", cwd: "/tmp" }), /invalid RUNNER_URL/);

  const noTok = new LocalRunnerClient({ RUNNER_URL: "http://127.0.0.1:8788" });
  await assert.rejects(() => noTok.exec({ cmd: "echo hi", cwd: "/tmp" }), /RUNNER_TOKEN secret is not set/);
});

test("WORKBENCH_HOME overrides default cloneDir, external worktree root, and eventLogPath", () => {
  assert.equal(resolveHomeDir({}), "/data/home");
  assert.equal(resolveWorkspacesDir({}), "/data/home/workspaces");
  assert.equal(resolveHomeDir({ WORKBENCH_HOME: "/tmp/my-wb/" }), "/tmp/my-wb");
  assert.equal(resolveWorkspacesDir({ WORKBENCH_HOME: "/tmp/my-wb" }), "/tmp/my-wb/workspaces");
  assert.throws(() => resolveHomeDir({ WORKBENCH_HOME: "relative/path" }), /WORKBENCH_HOME/);
  assert.throws(() => resolveHomeDir({ WORKBENCH_HOME: "/tmp/../etc" }), /WORKBENCH_HOME/);

  const env = { WORKBENCH_HOME: "/tmp/custom-home" };
  const ws = getWorkspaces(env)["project-a"];
  assert.equal(ws.cloneDir, "/tmp/custom-home/workspaces/project-a");
  const ctx = makeWorkspaceContext(ws, "issue-9", "external", env);
  assert.equal(ctx.rootDir, "/tmp/custom-home/workspaces/.worktrees/project-a/issue-9");
  assert.equal(eventLogPath(ws, env), "/tmp/custom-home/.workbench-events-project-a.jsonl");
});

test("createRunnerServer fails closed on missing token, missing/relative rootDir, filesystem root, and canonical root aliases", async () => {
  assert.throws(() => createRunnerServer({ rootDir: "/tmp/wb" }), /RUNNER_TOKEN/);
  assert.throws(() => createRunnerServer({ token: "synthetic-tok" }), /RUNNER_ROOT/);
  assert.throws(() => createRunnerServer({ token: "synthetic-tok", rootDir: "relative/dir" }), /RUNNER_ROOT/);
  assert.throws(() => createRunnerServer({ token: "synthetic-tok", rootDir: "/" }), /filesystem root/);

  // Mocked filesystem returning "/" as canonical root must fail before mkdirSync is ever called
  let mkdirCalls = 0;
  assert.throws(
    () =>
      createRunnerServer({
        token: "synthetic-tok",
        rootDir: "/tmp/non-root-alias",
        fsOps: {
          realpathSync: () => "/",
          mkdirSync: () => { mkdirCalls += 1; },
        },
      }),
    /filesystem-root alias/,
  );
  assert.equal(mkdirCalls, 0);

  // Real isolated symlink pointing to "/" must also fail before creating workspaces
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-root-alias-"));
  try {
    const rootAlias = path.join(tempDir, "alias-to-root");
    await fs.symlink("/", rootAlias);
    assert.throws(
      () => createRunnerServer({ token: "synthetic-tok", rootDir: rootAlias }),
      /filesystem-root alias/,
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveRunnerToken supports RUNNER_TOKEN_FILE and fails closed when missing or empty", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-token-file-"));
  try {
    const tokenFile = path.join(dir, "token");
    await fs.writeFile(tokenFile, "synthetic-file-token-canary\n", "utf8");
    assert.equal(resolveRunnerToken({ RUNNER_TOKEN_FILE: tokenFile }), "synthetic-file-token-canary");

    const emptyFile = path.join(dir, "empty");
    await fs.writeFile(emptyFile, "   \n", "utf8");
    assert.throws(() => resolveRunnerToken({ RUNNER_TOKEN_FILE: emptyFile }), /RUNNER_TOKEN_FILE is empty/);

    assert.equal(resolveRunnerToken({ RUNNER_TOKEN: "synthetic-env-token" }), "synthetic-env-token");
    assert.throws(() => resolveRunnerToken({}), /RUNNER_TOKEN or RUNNER_TOKEN_FILE is required/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("buildChildEnv minimizes inherited host environment and excludes runner management credentials", () => {
  const baseEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/synthetic-home",
    LANG: "C.UTF-8",
    RUNNER_TOKEN: "synthetic-runner-secret-canary",
    RUNNER_TOKEN_FILE: "/tmp/synthetic-token-file",
    RUNNER_ROOT: "/tmp/synthetic-root",
    SYNTHETIC_CLOUD_SECRET: "canary-must-not-inherit",
    GITHUB_APP_PRIVATE_KEY: "canary-key-must-not-inherit",
  };
  const childEnv = buildChildEnv(baseEnv, { GH_TOKEN: "synthetic-per-call-token" });
  assert.equal(childEnv.PATH, "/usr/bin:/bin");
  assert.equal(childEnv.HOME, "/tmp/synthetic-home");
  assert.equal(childEnv.LANG, "C.UTF-8");
  assert.equal(childEnv.GH_TOKEN, "synthetic-per-call-token");
  assert.equal("RUNNER_TOKEN" in childEnv, false);
  assert.equal("RUNNER_TOKEN_FILE" in childEnv, false);
  assert.equal("RUNNER_ROOT" in childEnv, false);
  assert.equal("SYNTHETIC_CLOUD_SECRET" in childEnv, false);
  assert.equal("GITHUB_APP_PRIVATE_KEY" in childEnv, false);

  assert.throws(() => buildChildEnv(baseEnv, ["not-an-object"]), /must be a JSON object/);
  assert.throws(() => buildChildEnv(baseEnv, { BAD: 123 }), /must be a string/);
});

test("ProcessGroupRegistry actively retires vanished groups so reused PGIDs and later generations are never signaled", async () => {
  const syntheticPgid = 987654;
  let state = "live"; // "live" -> "absent" -> "reused"
  const deliveredSignals = [];

  const registry = new ProcessGroupRegistry({
    reapIntervalMs: 15,
    pollIntervalMs: 15,
    signalFn: (pid, sig) => {
      if (sig === 0) {
        if (pid === -syntheticPgid && state !== "absent") return;
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      }
      deliveredSignals.push({ pid, sig, state });
    },
  });

  // Generation 1 leader exits while a descendant keeps the group alive
  const gen1 = registry.register({ pid: syntheticPgid, exitCode: 0, signalCode: null, kill: () => {} });
  registry.onLeaderClose(gen1);
  assert.equal(registry.activeCount, 1);
  assert.equal(gen1.retired, false);

  // Group disappears; wait for background reaper to retire it before PGID reuse
  state = "absent";
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(gen1.retired, true);
  assert.equal(registry.activeCount, 0);

  // Unrelated process reuses the same numeric PGID
  state = "reused";

  // Late timeout escalation bound to generation 1 must be a no-op
  assert.equal(registry.signalEntry(gen1, "SIGKILL"), false);

  // Shutdown must NOT signal the unrelated reused PGID
  const outcome = await registry.shutdown({ graceMs: 100, hardTimeoutMs: 500 });
  assert.equal(outcome.exitedCleanly, true);
  assert.equal(outcome.escalated, false);
  assert.deepEqual(deliveredSignals, []);
});

test("parseLinuxProcStat parses state, ppid, and pgrp even with spaces and parentheses in comm", () => {
  assert.deepEqual(
    parseLinuxProcStat("4201 (node (worker) helper) Z 1 4200 4200 0 -1 4194304\n"),
    { state: "Z", ppid: 1, pgrp: 4200 },
  );
  assert.deepEqual(
    parseLinuxProcStat("4202 (bash) S 4200 4200 4200 0 -1 4194304"),
    { state: "S", ppid: 4200, pgrp: 4200 },
  );
  assert.equal(parseLinuxProcStat("malformed stat line"), null);
  assert.equal(parseLinuxProcStat("4202 (only-two) Z 1"), null);
});

test("ProcessGroupRegistry on Linux treats zombie-only groups as drained while keeping live+zombie groups alive", async () => {
  const procRoot = await fs.mkdtemp(path.join(os.tmpdir(), "wb-fake-proc-"));
  try {
    const pgid = 55100;
    const writeStat = async (pid, comm, state, pgrp) => {
      const dir = path.join(procRoot, String(pid));
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "stat"), `${pid} (${comm}) ${state} 1 ${pgrp} ${pgrp} 0 -1\n`, "utf8");
    };

    // Unrelated live process + one zombie member + one live member in pgid
    await writeStat(1, "init", "S", 1);
    await writeStat(55101, "node (descendant)", "Z", pgid);
    await writeStat(55102, "node", "S", pgid);

    assert.equal(inspectLinuxProcessGroup(pgid, { procDir: procRoot }), "live");

    const deliveredSignals = [];
    const registry = new ProcessGroupRegistry({
      platform: "linux",
      procDir: procRoot,
      reapIntervalMs: 15,
      pollIntervalMs: 15,
      signalFn: (pid, sig) => {
        // Simulate Linux container where kill(-pgid, 0) keeps succeeding because
        // PID 1 does not reap the zombie in pgid even after SIGKILL.
        if (sig === 0) {
          if (pid === -pgid) return;
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        }
        deliveredSignals.push({ pid, sig });
        if (pid === -pgid && sig === "SIGKILL") {
          // Live descendant terminates and becomes an unreaped zombie (Z).
          fs.writeFile(
            path.join(procRoot, "55102", "stat"),
            `55102 (node) Z 1 ${pgid} ${pgid} 0 -1\n`,
            "utf8",
          ).catch(() => {});
        }
      },
    });

    const entry = registry.register({ pid: pgid, exitCode: 0, signalCode: null, kill: () => {} });
    registry.onLeaderClose(entry);

    // Mixed live + zombie group must remain active
    assert.equal(registry.isGroupAlive(pgid), true);
    assert.equal(entry.retired, false);

    // Shutdown sends SIGTERM, waits through graceMs while live member survives,
    // escalates to SIGKILL, and drains cleanly once only zombies remain.
    const startedAt = Date.now();
    const outcome = await registry.shutdown({ graceMs: 120, hardTimeoutMs: 2000 });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(outcome.exitedCleanly, true);
    assert.equal(outcome.escalated, true);
    assert.equal(entry.retired, true);
    assert.equal(registry.activeCount, 0);
    assert.equal(inspectLinuxProcessGroup(pgid, { procDir: procRoot }), "zombie-only");
    assert.deepEqual(deliveredSignals, [
      { pid: -pgid, sig: "SIGTERM" },
      { pid: -pgid, sig: "SIGKILL" },
    ]);
    assert.ok(elapsedMs >= 100 && elapsedMs < 1500, `expected drain right after SIGKILL, got ${elapsedMs}ms`);
  } finally {
    await fs.rm(procRoot, { recursive: true, force: true });
  }
});

test("ProcessGroupRegistry fails safe when Linux /proc is unreadable, unavailable, or lacks an entry while kill(0) succeeds", async () => {
  const pgid = 66100;
  const registry = new ProcessGroupRegistry({
    platform: "linux",
    procDir: "/nonexistent-proc-dir-for-test",
    signalFn: (pid, sig) => {
      if (sig === 0 && pid === -pgid) return;
      const err = new Error("ESRCH");
      err.code = "ESRCH";
      throw err;
    },
  });

  // Unreadable /proc must fall back to POSIX kill(-pgid, 0) instead of declaring dead
  assert.equal(registry.isGroupAlive(pgid), true);
  assert.equal(registry.isGroupAlive(pgid + 1), false);

  // Readable /proc with no entry for pgid: fail safe if re-probe still succeeds,
  // and return false if re-probe confirms ESRCH (group vanished mid-scan).
  const procRoot = await fs.mkdtemp(path.join(os.tmpdir(), "wb-fake-proc-absent-"));
  try {
    await fs.mkdir(path.join(procRoot, "1"), { recursive: true });
    await fs.writeFile(path.join(procRoot, "1", "stat"), "1 (init) S 0 1 1 0 -1\n", "utf8");

    let probes = 0;
    const stillAliveRegistry = new ProcessGroupRegistry({
      platform: "linux",
      procDir: procRoot,
      signalFn: (pid, sig) => {
        if (sig === 0 && pid === -pgid) {
          probes++;
          return;
        }
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      },
    });
    assert.equal(stillAliveRegistry.isGroupAlive(pgid), true);
    assert.equal(probes, 2);

    let vanishedProbes = 0;
    const vanishedMidScanRegistry = new ProcessGroupRegistry({
      platform: "linux",
      procDir: procRoot,
      signalFn: (pid, sig) => {
        if (sig === 0 && pid === -pgid) {
          vanishedProbes++;
          if (vanishedProbes === 1) return;
        }
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      },
    });
    assert.equal(vanishedMidScanRegistry.isGroupAlive(pgid), false);
    assert.equal(vanishedProbes, 2);
  } finally {
    await fs.rm(procRoot, { recursive: true, force: true });
  }
});

test("local runner server handles healthz, auth, exec, readFile, writeFile, and root confinement", async () => {
  const runner = await startTempRunner("secret-token-xyz", {
    baseEnv: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      RUNNER_TOKEN: "secret-token-xyz",
      SYNTHETIC_HOST_SECRET: "canary-host-secret-must-not-leak",
    },
  });
  try {
    // Public healthz
    const hz = await fetch(`${runner.baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    const hzBody = await hz.json();
    assert.deepEqual(hzBody, { ok: true });

    // Unauthorized rejection
    const badClient = new LocalRunnerClient({ RUNNER_URL: runner.baseUrl, RUNNER_TOKEN: "wrong-token" });
    await assert.rejects(
      () => badClient.exec({ cmd: "echo hi", cwd: runner.rootDir }),
      /-> 401/,
    );

    const client = new LocalRunnerClient({
      RUNNER_URL: runner.baseUrl,
      RUNNER_TOKEN: runner.token,
      WORKSPACE_DIR: runner.rootDir,
    });

    // withLease executes directly
    const leased = await client.withLease(60, async () => "ok");
    assert.equal(leased, "ok");

    // writeFile creates parent dirs; readFile returns full content and truncates on Range
    const targetFile = path.join(runner.rootDir, "workspaces", "demo", "nested", "hello.txt");
    await client.writeFile(targetFile, "0123456789abcdef");
    const full = await client.readFile(targetFile, 1024);
    assert.equal(full.text, "0123456789abcdef");
    assert.equal(full.truncated, false);

    const partial = await client.readFile(targetFile, 6);
    assert.equal(partial.text, "012345");
    assert.equal(partial.truncated, true);
    assert.equal(partial.totalBytes, 16);

    // exec with cmd, explicit per-call envs, and stripped host/management envs
    const execOk = await client.exec({
      cmd: "printf '%s|%s|%s' \"$DEMO_VAR\" \"${RUNNER_TOKEN:-unset}\" \"${SYNTHETIC_HOST_SECRET:-unset}\"",
      cwd: runner.rootDir,
      envs: { DEMO_VAR: "hello-local" },
      timeoutSeconds: 15,
    });
    assert.equal(execOk.exitCode, 0);
    assert.equal(execOk.stdout, "hello-local|unset|unset");
    assert.equal(execOk.timedOut, false);

    const execFail = await client.exec({
      cmd: "echo boom >&2; exit 7",
      cwd: runner.rootDir,
      timeoutSeconds: 15,
    });
    assert.equal(execFail.exitCode, 7);
    assert.match(execFail.stderr, /boom/);

    // Invalid JSON body shapes return controlled 400
    const badExec = await fetch(`${runner.baseUrl}/v1/exec`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runner.token}`,
        "Content-Type": "application/json",
      },
      body: "null",
    });
    assert.equal(badExec.status, 400);

    // Root confinement rejects lexical escapes on read, write, and exec
    await assert.rejects(() => client.readFile("/etc/hosts", 1024), /-> 403.*not an OS sandbox/);
    await assert.rejects(() => client.writeFile("/tmp/wb-escape-test.txt", "x"), /-> 403.*not an OS sandbox/);
    await assert.rejects(() => client.exec({ cmd: "pwd", cwd: "/tmp" }), /-> 403.*not an OS sandbox/);
  } finally {
    await runner.close();
  }
});

test("local runner rejects out-of-root symbolic links on read, write, and exec cwd while permitting in-root links", async () => {
  const runner = await startTempRunner("symlink-runner-token");
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-outside-canary-"));
  try {
    const outsideFile = path.join(outsideDir, "canary.txt");
    await fs.writeFile(outsideFile, "synthetic-outside-canary", "utf8");

    const wsDir = path.join(runner.rootDir, "workspaces", "demo");
    await fs.mkdir(wsDir, { recursive: true });

    // In-root real file + in-root symlink (should be permitted)
    const inRootReal = path.join(wsDir, "real.txt");
    await fs.writeFile(inRootReal, "in-root-content", "utf8");
    const inRootLink = path.join(wsDir, "in-root-link.txt");
    await fs.symlink(inRootReal, inRootLink);

    // Out-of-root file symlink, directory symlink, and dangling symlink (all must be rejected)
    const escapeFileLink = path.join(wsDir, "escape-file.txt");
    await fs.symlink(outsideFile, escapeFileLink);

    const escapeDirLink = path.join(wsDir, "escape-dir");
    await fs.symlink(outsideDir, escapeDirLink);

    const danglingEscapeLink = path.join(wsDir, "dangling-escape.txt");
    const outsideNewTarget = path.join(outsideDir, "should-not-be-created.txt");
    await fs.symlink(outsideNewTarget, danglingEscapeLink);

    const client = new LocalRunnerClient({
      RUNNER_URL: runner.baseUrl,
      RUNNER_TOKEN: runner.token,
      WORKSPACE_DIR: wsDir,
    });

    // Permitted in-root symlink read and write succeed
    const okRead = await client.readFile(inRootLink, 1024);
    assert.equal(okRead.text, "in-root-content");
    await client.writeFile(inRootLink, "updated-via-in-root-link");
    assert.equal(await fs.readFile(inRootReal, "utf8"), "updated-via-in-root-link");

    // Out-of-root file symlink: reject read and write
    await assert.rejects(() => client.readFile(escapeFileLink, 1024), /-> 403.*symbolic link/);
    await assert.rejects(() => client.writeFile(escapeFileLink, "tamper"), /-> 403.*symbolic link/);
    assert.equal(await fs.readFile(outsideFile, "utf8"), "synthetic-outside-canary");

    // Out-of-root directory symlink: reject read, nested write, and exec cwd
    await assert.rejects(() => client.readFile(path.join(escapeDirLink, "canary.txt"), 1024), /-> 403.*symbolic link/);
    await assert.rejects(() => client.writeFile(path.join(escapeDirLink, "sub", "new.txt"), "tamper"), /-> 403.*symbolic link/);
    await assert.rejects(() => client.exec({ cmd: "pwd", cwd: escapeDirLink }), /-> 403.*symbolic link/);

    // Dangling symlink pointing outside RUNNER_ROOT: reject read and write without creating target
    await assert.rejects(() => client.readFile(danglingEscapeLink, 1024), /-> 403.*symbolic link/);
    await assert.rejects(() => client.writeFile(danglingEscapeLink, "tamper"), /-> 403.*symbolic link/);
    await assert.rejects(() => fs.access(outsideNewTarget));
  } finally {
    await runner.close();
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});

test("safe shutdown rejects new work with 503 and escalates SIGTERM-ignoring children to SIGKILL", async () => {
  const runner = await startTempRunner("shutdown-runner-token");
  try {
    const readyFile = path.join(runner.rootDir, "ready.txt");
    const markerFile = path.join(runner.rootDir, "marker.txt");
    const client = new LocalRunnerClient({
      RUNNER_URL: runner.baseUrl,
      RUNNER_TOKEN: runner.token,
      WORKSPACE_DIR: runner.rootDir,
    });

    // Launch a Node argv command that ignores SIGTERM and attempts to write marker after 2.5s
    const execPromise = client.exec({
      argv: [
        process.execPath,
        "-e",
        `const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, "ok"); setTimeout(() => fs.writeFileSync(${JSON.stringify(markerFile)}, "survived"), 2500);`,
      ],
      cwd: runner.rootDir,
      timeoutSeconds: 30,
    }).catch(() => null);

    await waitForFile(readyFile);
    const shutdownPromise = runner.server.shutdown({ graceMs: 150, hardTimeoutMs: 2000 });

    // Work arriving during shutdown must be rejected (503 or connection closed)
    let rejectedDuringShutdown = false;
    try {
      const res = await fetch(`${runner.baseUrl}/v1/exec`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ cmd: "echo nope", cwd: runner.rootDir }),
      });
      rejectedDuringShutdown = res.status === 503;
    } catch {
      rejectedDuringShutdown = true;
    }
    assert.equal(rejectedDuringShutdown, true);

    const outcome = await shutdownPromise;
    assert.equal(outcome.exitedCleanly, true);
    assert.equal(outcome.escalated, true);
    await execPromise;

    // Wait briefly and verify the terminated command did not survive to write the marker
    await new Promise((r) => setTimeout(r, 400));
    await assert.rejects(() => fs.access(markerFile));
  } finally {
    await runner.close();
  }
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`real CLI runner ${signal} shutdown escalates stubborn commands and inherited-stdio descendants`, async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `wb-cli-${signal.toLowerCase()}-`));
    const token = `synthetic-cli-token-${signal.toLowerCase()}`;
    const { child, baseUrl } = await spawnCliRunner(rootDir, token);
    try {
      const readyFile = path.join(rootDir, "ready.txt");
      const markerFile = path.join(rootDir, "marker.txt");
      const client = new LocalRunnerClient({ RUNNER_URL: baseUrl, RUNNER_TOKEN: token, WORKSPACE_DIR: rootDir });

      // Test argv SIGTERM-ignoring process for SIGTERM, and bash shell with inherited-stdio descendant for SIGINT
      const execReq = signal === "SIGTERM"
        ? {
            argv: [
              process.execPath,
              "-e",
              `const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, "ok"); setTimeout(() => fs.writeFileSync(${JSON.stringify(markerFile)}, "survived"), 3200);`,
            ],
            cwd: rootDir,
            timeoutSeconds: 30,
          }
        : {
            cmd: `${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs");process.on("SIGTERM",()=>{});process.on("SIGINT",()=>{});fs.writeFileSync(${JSON.stringify(readyFile)},"ok");setTimeout(()=>fs.writeFileSync(${JSON.stringify(markerFile)},"survived"),3200);' & wait`,
            cwd: rootDir,
            timeoutSeconds: 30,
          };

      const inFlight = client.exec(execReq).catch(() => null);
      await waitForFile(readyFile);

      const exitPromise = new Promise((resolve) => child.once("exit", (code, sig) => resolve({ code, sig })));
      child.kill(signal);

      const { code } = await exitPromise;
      assert.equal(code, 0);
      await inFlight;

      // Wait past the 3.2s timer (runner escalated at 2.0s) and verify marker was never written
      await new Promise((r) => setTimeout(r, 1500));
      await assert.rejects(() => fs.access(markerFile));
    } finally {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  for (const launcher of ["node-argv", "bash-redirect"]) {
    test(`real CLI runner ${signal} shutdown escalates redirected-stdio ${launcher} descendants after leader exit`, async () => {
      const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `wb-cli-redir-${signal.toLowerCase()}-${launcher}-`));
      const token = `synthetic-redir-${signal.toLowerCase()}-${launcher}`;
      const { child, baseUrl } = await spawnCliRunner(rootDir, token);
      try {
        const readyFile = path.join(rootDir, "ready.txt");
        const markerFile = path.join(rootDir, "marker.txt");
        const client = new LocalRunnerClient({ RUNNER_URL: baseUrl, RUNNER_TOKEN: token, WORKSPACE_DIR: rootDir });

        const descendantCode = `const fs = require("node:fs"); process.on("SIGTERM", () => {}); process.on("SIGINT", () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, "ok"); setTimeout(() => fs.writeFileSync(${JSON.stringify(markerFile)}, "survived"), 3200);`;
        const execReq = launcher === "node-argv"
          ? {
              argv: [
                process.execPath,
                "-e",
                `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(descendantCode)}], { stdio: "ignore" }); c.on("exit", () => process.exit(0));`,
              ],
              cwd: rootDir,
              timeoutSeconds: 30,
            }
          : {
              cmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(descendantCode)} >/dev/null 2>&1 & wait`,
              cwd: rootDir,
              timeoutSeconds: 30,
            };

        const inFlight = client.exec(execReq).catch(() => null);
        await waitForFile(readyFile);

        const exitPromise = new Promise((resolve) => child.once("exit", (code, sig) => resolve({ code, sig })));
        child.kill(signal);

        const { code } = await exitPromise;
        assert.equal(code, 0);
        await inFlight;

        // Wait past the 3.2s timer and verify redirected-stdio descendant was escalated and killed
        await new Promise((r) => setTimeout(r, 1500));
        await assert.rejects(() => fs.access(markerFile));
      } finally {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        await fs.rm(rootDir, { recursive: true, force: true });
      }
    });
  }
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`real CLI runner ${signal} shutdown escalates surviving descendant when leader already exited and HTTP completed`, async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `wb-cli-postleader-${signal.toLowerCase()}-`));
    const token = `synthetic-postleader-${signal.toLowerCase()}`;
    const { child, baseUrl } = await spawnCliRunner(rootDir, token);
    try {
      const readyFile = path.join(rootDir, "ready.txt");
      const markerFile = path.join(rootDir, "marker.txt");
      const client = new LocalRunnerClient({ RUNNER_URL: baseUrl, RUNNER_TOKEN: token, WORKSPACE_DIR: rootDir });

      // Parent spawns a non-detached same-group descendant with ignored stdio, unrefs it, and exits 0.
      const descendantCode = `const fs = require("node:fs"); process.on("SIGTERM", () => {}); process.on("SIGINT", () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, "ok"); setTimeout(() => fs.writeFileSync(${JSON.stringify(markerFile)}, "survived"), 3200);`;
      const execResult = await client.exec({
        argv: [
          process.execPath,
          "-e",
          `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(descendantCode)}], { stdio: "ignore" }); c.unref();`,
        ],
        cwd: rootDir,
        timeoutSeconds: 30,
      });
      assert.equal(execResult.exitCode, 0);
      await waitForFile(readyFile);

      // Now there are zero active HTTP requests and zero active leader handles.
      // Shutdown must keep the event loop alive through grace + SIGKILL escalation.
      const startedAt = Date.now();
      const exitPromise = new Promise((resolve) => child.once("exit", (code, sig) => resolve({ code, sig })));
      child.kill(signal);

      const { code } = await exitPromise;
      const elapsedMs = Date.now() - startedAt;
      assert.equal(code, 0);
      assert.ok(elapsedMs >= 1800, `expected runner to wait through grace escalation, exited in ${elapsedMs}ms`);

      await new Promise((r) => setTimeout(r, 1500));
      await assert.rejects(() => fs.access(markerFile));
    } finally {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });
}

test("callTool runs end-to-end against local execution backend via Worker env", async () => {
  const runner = await startTempRunner("e2e-runner-token");
  try {
    const repoDir = path.join(runner.rootDir, "workspaces", "demo");
    await fs.mkdir(repoDir, { recursive: true });

    const env = {
      EXECUTION_BACKEND: "local",
      RUNNER_URL: runner.baseUrl,
      RUNNER_TOKEN: runner.token,
      WORKBENCH_HOME: runner.rootDir,
      WORKSPACE_DIR: repoDir,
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

    const writeRes = await callTool("write_file", { path: "notes/hi.txt", content: "local-backend-works" }, env, { workspace: "demo" });
    assert.equal(writeRes.isError, false);

    const readRes = await callTool("read_file", { path: "notes/hi.txt" }, env, { workspace: "demo" });
    assert.equal(readRes.isError, false);
    assert.match(readRes.content[0].text, /local-backend-works/);

    const execRes = await callTool("exec", { cmd: "cat notes/hi.txt" }, env, { workspace: "demo" });
    assert.equal(execRes.isError, false);
    assert.match(execRes.content[0].text, /local-backend-works/);

    // Verify best-effort event log landed under WORKBENCH_HOME
    const logContent = await fs.readFile(path.join(runner.rootDir, ".workbench-events-demo.jsonl"), "utf8");
    assert.match(logContent, /"tool":"write_file"/);
    assert.match(logContent, /"tool":"read_file"/);
  } finally {
    await runner.close();
  }
});
