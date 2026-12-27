// HTTP client for the local / self-hosted workbench runner (runner/server.mjs).
//
// Exposes the same interface as InstaBoxClient (withLease, exec, readFile,
// writeFile) so all composite MCP tools work identically without an InstaBox
// machine. The runner is assumed to be already running on the operator's host,
// so withLease executes the callback directly without an activity-lease round trip.

import {
  normalizeAbsolutePosixPath,
  normalizeHeaderSecret,
  normalizeHttpBaseUrl,
} from "./util.js";

export class LocalRunnerClient {
  constructor(env, deps = {}) {
    this.rawBase = deps.runnerUrl ?? env?.RUNNER_URL;
    this.token = deps.runnerToken ?? env?.RUNNER_TOKEN;
    this.workspaceDir = deps.workspaceDir ?? env?.WORKSPACE_DIR;
    this.fetchImpl = deps.fetchImpl || fetch.bind(globalThis);
  }

  validateConfig() {
    const base = normalizeHttpBaseUrl(this.rawBase, "RUNNER_URL");
    const token = normalizeHeaderSecret(this.token, "RUNNER_TOKEN");
    return { base, token };
  }

  resolveDefaultWorkspaceDir() {
    if (this.workspaceDir === undefined || this.workspaceDir === null || this.workspaceDir === "") {
      throw new Error("no working directory: pass cwd or set WORKSPACE_DIR to the default workspace directory on the machine");
    }
    return normalizeAbsolutePosixPath(this.workspaceDir, "WORKSPACE_DIR");
  }

  async request(path, init = {}) {
    const { base, token } = this.validateConfig();
    const url = `${base}${path}`;
    const res = await this.fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.headers || {}),
      },
    });
    if (res.ok) return res;
    const bodyText = await res.text().catch(() => "");
    let body = null;
    try { body = JSON.parse(bodyText); } catch { /* keep null */ }
    const err = new Error(
      `Local runner API ${init.method || "GET"} ${path} -> ${res.status}` +
        (body?.code ? ` ${body.code}` : "") +
        (body?.error ? `: ${body.error}` : body?.message ? `: ${body.message}` : bodyText ? `: ${bodyText.slice(0, 300)}` : ""),
    );
    err.status = res.status;
    throw err;
  }

  async withLease(_ttlSeconds, fn) {
    return fn();
  }

  async exec({ cmd, argv, cwd, envs, timeoutSeconds = 60 }) {
    const effectiveCwd = cwd || this.resolveDefaultWorkspaceDir();
    const body = { cwd: effectiveCwd, timeoutSeconds };
    if (cmd) body.cmd = cmd;
    if (argv) body.argv = argv;
    if (envs && Object.keys(envs).length > 0) body.envs = envs;
    const res = await this.request("/v1/exec", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  async readFile(absPath, maxBytes) {
    const res = await this.request(
      `/v1/files/content?path=${encodeURIComponent(absPath)}`,
      { headers: { Range: `bytes=0-${maxBytes - 1}` } },
    );
    const text = await res.text();
    const range = res.headers.get("Content-Range") || "";
    const total = Number(range.split("/")[1]);
    return {
      text,
      truncated: res.status === 206 && Number.isFinite(total) && total > maxBytes,
      totalBytes: Number.isFinite(total) ? total : undefined,
    };
  }

  async writeFile(absPath, content) {
    await this.request(
      `/v1/files?path=${encodeURIComponent(absPath)}&parents=true`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: content,
      },
    );
  }
}
