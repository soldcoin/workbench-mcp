// HTTP client for the local / self-hosted workbench runner (runner/server.mjs).
//
// Exposes the same interface as InstaBoxClient (withLease, exec, readFile,
// writeFile) so all composite MCP tools work identically without an InstaBox
// machine. The runner is assumed to be already running on the operator's host,
// so withLease executes the callback directly without an activity-lease round trip.

export class LocalRunnerClient {
  constructor(env, deps = {}) {
    this.base = (deps.runnerUrl ?? env?.RUNNER_URL ?? "").trim().replace(/\/+$/, "");
    this.token = deps.runnerToken ?? env?.RUNNER_TOKEN;
    this.workspaceDir = deps.workspaceDir || env?.WORKSPACE_DIR;
    this.fetchImpl = deps.fetchImpl || fetch.bind(globalThis);
  }

  validateConfig() {
    if (!this.base) {
      throw new Error("RUNNER_URL secret is not set (set it to your local/self-hosted runner base URL)");
    }
    let parsed;
    try {
      parsed = new URL(this.base);
    } catch {
      throw new Error(`invalid RUNNER_URL: ${JSON.stringify(this.base)} (expected an http:// or https:// URL)`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`invalid RUNNER_URL: ${JSON.stringify(this.base)} (expected an http:// or https:// URL)`);
    }
    if (!this.token) {
      throw new Error("RUNNER_TOKEN secret is not set");
    }
  }

  async request(path, init = {}) {
    this.validateConfig();
    const url = `${this.base}${path}`;
    const res = await this.fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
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
    const effectiveCwd = cwd || this.workspaceDir;
    if (!effectiveCwd) {
      throw new Error("no working directory: pass cwd or set WORKSPACE_DIR to the default workspace directory on the machine");
    }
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
