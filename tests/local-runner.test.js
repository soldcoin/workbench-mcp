import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutionBackend, createExecutorClient } from "../src/executor.js";
import { InstaBoxClient } from "../src/instabox.js";
import { LocalRunnerClient } from "../src/local-runner.js";
import { resolveHomeDir, resolveWorkspacesDir, getWorkspaces, makeWorkspaceContext, eventLogPath } from "../src/workspaces.js";
import { callTool } from "../src/tools.js";
import { createRunnerServer } from "../runner/server.mjs";

async function startTempRunner(token = "test-runner-token-123") {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-local-runner-"));
  const server = createRunnerServer({ token, rootDir });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    rootDir,
    baseUrl,
    token,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(rootDir, { recursive: true, force: true });
    },
  };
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

test("local runner server handles healthz, auth, exec, readFile, writeFile, and root confinement", async () => {
  const runner = await startTempRunner("secret-token-xyz");
  try {
    // Public healthz
    const hz = await fetch(`${runner.baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    const hzBody = await hz.json();
    assert.equal(hzBody.ok, true);
    assert.equal(hzBody.backend, "local");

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

    // exec with cmd, envs, and non-zero exit code
    const execOk = await client.exec({
      cmd: "printf '%s' \"$DEMO_VAR\"",
      cwd: runner.rootDir,
      envs: { DEMO_VAR: "hello-local" },
      timeoutSeconds: 15,
    });
    assert.equal(execOk.exitCode, 0);
    assert.equal(execOk.stdout, "hello-local");
    assert.equal(execOk.timedOut, false);

    const execFail = await client.exec({
      cmd: "echo boom >&2; exit 7",
      cwd: runner.rootDir,
      timeoutSeconds: 15,
    });
    assert.equal(execFail.exitCode, 7);
    assert.match(execFail.stderr, /boom/);

    // Root confinement rejects escapes on read, write, and exec
    await assert.rejects(() => client.readFile("/etc/hosts", 1024), /-> 403/);
    await assert.rejects(() => client.writeFile("/tmp/wb-escape-test.txt", "x"), /-> 403/);
    await assert.rejects(() => client.exec({ cmd: "pwd", cwd: "/tmp" }), /-> 403/);
  } finally {
    await runner.close();
  }
});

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
