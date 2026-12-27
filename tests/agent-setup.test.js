import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REQUIRED_CORE_SECRETS } from "../src/config.js";
import { resolveExecutionBackend } from "../src/executor.js";
import { handleRequest } from "../src/index.js";
import { toolsForWorkspace } from "../src/tools.js";
import { resolveWorkspaceRoute } from "../src/workspaces.js";

function readMarkdown(path) {
  return readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
}

const readme = readMarkdown("../README.md");
const guide = readMarkdown("../docs/agent-setup.md");

test("Quick Start has a single copyable prompt pointing to the same guide as the reader link", () => {
  const quickStart = readme.split("## Quick Start\n")[1]?.split("\n## ")[0];
  const section = quickStart?.split("### Copy to Agent\n")[1]?.split("\n### ")[0];
  assert.ok(section, "missing Copy to Agent section in Quick Start");
  const blocks = [...section.matchAll(/```text\n([\s\S]*?)\n```/g)];
  assert.equal(blocks.length, 1);
  const prompt = blocks[0][1];
  const project = quickStart.match(/deploy\.workers\.cloudflare\.com\/\?url=https:\/\/github\.com\/([\w.-]+\/[\w.-]+)/)?.[1];
  assert.ok(project, "missing Deploy to Cloudflare target");
  assert.ok(section.includes("](docs/agent-setup.md)"));
  assert.ok(prompt.includes(`https://raw.githubusercontent.com/${project}/master/docs/agent-setup.md`));
});

test("the agent guide matches the unconfigured Worker's responses and required settings", async () => {
  for (const path of ["/healthz", "/readyz"]) {
    const response = await handleRequest(new Request(`https://worker.example.workers.dev${path}`));
    const row = guide.split("\n").find((line) => line.startsWith(`| \`${path}\``));
    assert.ok(row?.includes(`${response.status} ${await response.text()}`), path);
  }
  for (const name of REQUIRED_CORE_SECRETS) assert.ok(guide.includes(`\`${name}\``), name);
});

test("the self-hosted recommendation overrides leftover InstaBox placeholders", () => {
  const backend = guide.match(/\bEXECUTION_BACKEND=(\w+)/)?.[1];
  assert.equal(backend, "local");
  for (const key of ["INSTABOX_API_KEY", "INSTABOX_MACHINE_ID"]) {
    const env = { RUNNER_URL: "https://runner.example.com", [key]: "placeholder" };
    assert.equal(resolveExecutionBackend(env), "instabox");
    assert.equal(resolveExecutionBackend({ ...env, EXECUTION_BACKEND: backend }), "local");
  }
});

test("the guide separates malformed configuration responses from Cloudflare 1101", async () => {
  const rows = guide.split("\n").filter((line) => line.startsWith("| "));
  assert.ok(rows.some((line) => line.includes("1101") && line.includes("Cloudflare")));
  const row = rows.find((line) => line.includes('{"error":"server_error"}'));
  assert.ok(row?.includes("#troubleshooting-missing-configuration"));
  assert.doesNotMatch(row, /1101/);
  const invalid = { WORKSPACES_JSON: "{", MAIN_HOST: "https://example.com", WORKBENCH_HOME: "relative" };
  for (const [key, value] of Object.entries(invalid)) {
    assert.ok(row.includes(key), key);
    for (const [path, status] of [["/healthz", 500], ["/readyz", 503]]) {
      const response = await handleRequest(new Request(`https://worker.example.workers.dev${path}`), { [key]: value });
      assert.equal(response.status, status);
      assert.ok(row.includes(`${status} ${await response.text()}`), `${key} ${path}`);
    }
  }
});

test("the guide's light workspace resolves under the default and self-hosted home directories", () => {
  const registry = guide.match(/```json\n([\s\S]*?)\n```/)?.[1];
  assert.ok(registry, "missing WORKSPACES_JSON example");
  for (const [home, expectedPath] of [
    [undefined, "/data/home/workspaces/project-a"],
    ["/home/runner/workbench", "/home/runner/workbench/workspaces/project-a"],
  ]) {
    const env = { WORKSPACES_JSON: registry, WORKBENCH_HOME: home };
    const route = resolveWorkspaceRoute("https://worker.example.workers.dev/mcp/project-a", env);
    assert.equal(route?.mode, "path");
    assert.equal(route.workspace.profile.governance, "light");
    assert.equal(route.workspace.cloneDir, expectedPath);
    assert.ok(guide.includes(expectedPath));
    const names = toolsForWorkspace(route.workspace).map((tool) => tool.name);
    assert.ok(names.includes("init_workspace"));
    assert.ok(names.includes("health_check"));
    assert.ok(!names.includes("cf"));
  }
});
