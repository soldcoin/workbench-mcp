// InstaBox API client (https://api.instabox.sh), fields verified against
// https://api.instabox.sh/v1/openapi.json on 2026-12-20:
//   POST   /v1/machines/{id}/exec                       {cmd|argv, cwd, envs, timeoutSeconds, noHistory}
//   GET    /v1/machines/{id}/files/content?path=...     raw bytes, Range supported
//   PUT    /v1/machines/{id}/files?path=...&parents=true raw body
//   PUT    /v1/machines/{id}/activity-leases/{leaseID}  {ttlSeconds 30-3600}, wakes idle-paused machine
//   DELETE /v1/machines/{id}/activity-leases/{leaseID}  release, does not wake
// Auth: X-API-Key header. An idle-paused machine auto-wakes on lease/exec/
// file access (up to ~45s); a manually paused/stopped one does not.

import {
  CONTROL_CHAR_RE,
  normalizeAbsolutePosixPath,
  normalizeHeaderSecret,
  normalizeHttpBaseUrl,
  randomToken,
} from "./util.js";

export const DEFAULT_INSTABOX_API_BASE = "https://api.instabox.sh";

export function normalizeMachineId(raw) {
  if (raw === undefined || raw === null) {
    throw new Error("INSTABOX_MACHINE_ID is not set (set it to your InstaBox machine ID)");
  }
  if (typeof raw !== "string") {
    throw new Error("invalid INSTABOX_MACHINE_ID: must be a string");
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error("invalid INSTABOX_MACHINE_ID: contains control characters");
  }
  if (raw.trim() === "") {
    throw new Error("INSTABOX_MACHINE_ID is not set (set it to your InstaBox machine ID)");
  }
  if (!/^[\x21-\x7e]+$/.test(raw) || /[/?#\\]/.test(raw) || raw === "." || raw === "..") {
    throw new Error(
      "invalid INSTABOX_MACHINE_ID: must be a printable ASCII path segment without whitespace or reserved characters",
    );
  }
  return raw;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class InstaBoxClient {
  constructor(env, deps = {}) {
    this.apiKey = env?.INSTABOX_API_KEY;
    // No built-in defaults: the machine ID and default workspace directory
    // are operator-specific and must come from the environment (or deps in
    // tests). Requests fail with a clear error when they are unset.
    this.machineId = deps.machineId ?? env?.INSTABOX_MACHINE_ID;
    this.workspaceDir = deps.workspaceDir ?? env?.WORKSPACE_DIR;
    this.rawBase = env?.INSTABOX_API_BASE;
    this.fetchImpl = deps.fetchImpl || fetch.bind(globalThis);
    this.sleepImpl = deps.sleepImpl || sleep;
    this.maxRetries = deps.maxRetries ?? 4;
  }

  resolveBase() {
    return normalizeHttpBaseUrl(this.rawBase, "INSTABOX_API_BASE", {
      defaultUrl: DEFAULT_INSTABOX_API_BASE,
    });
  }

  resolveMachineId() {
    return normalizeMachineId(this.machineId);
  }

  resolveApiKey() {
    return normalizeHeaderSecret(this.apiKey, "INSTABOX_API_KEY");
  }

  resolveDefaultWorkspaceDir() {
    if (this.workspaceDir === undefined || this.workspaceDir === null || this.workspaceDir === "") {
      throw new Error("no working directory: pass cwd or set WORKSPACE_DIR to the default workspace directory on the machine");
    }
    return normalizeAbsolutePosixPath(this.workspaceDir, "WORKSPACE_DIR");
  }

  machinePath(suffix) {
    return `${this.resolveBase()}/v1/machines/${encodeURIComponent(this.resolveMachineId())}${suffix}`;
  }

  // One API call with bounded retry on 409/429/503. Exec is not
  // idempotent, so we only retry when the server says the command did not
  // run: HTTP 409 (machine_not_running / operation_conflict), HTTP 429
  // quota_exceeded (concurrent-request limit; command never started), or
  // an error body with retryable === true.
  async request(path, init = {}, { idempotent = false } = {}) {
    const apiKey = this.resolveApiKey();
    this.resolveMachineId();
    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const res = await this.fetchImpl(path, {
        ...init,
        headers: { "X-API-Key": apiKey, ...(init.headers || {}) },
      });
      if (res.ok) return res;
      const bodyText = await res.text().catch(() => "");
      let body = null;
      try { body = JSON.parse(bodyText); } catch { /* keep null */ }
      const retryableStatus = res.status === 409 || res.status === 429 || res.status === 503;
      const safeToRetry = idempotent || res.status === 409 || res.status === 429 || body?.retryable === true;
      lastError = new Error(
        `InstaBox API ${init.method || "GET"} ${path} -> ${res.status}` +
          (body?.code ? ` ${body.code}` : "") +
          (body?.message ? `: ${body.message}` : bodyText ? `: ${bodyText.slice(0, 300)}` : ""),
      );
      lastError.status = res.status;
      if (!retryableStatus || !safeToRetry || attempt === this.maxRetries) throw lastError;
      const retryAfter = Number(res.headers.get("Retry-After"));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 15000)
        : Math.min(2000 * 2 ** attempt, 15000);
      await this.sleepImpl(delayMs);
    }
    throw lastError;
  }

  async putLease(leaseId, ttlSeconds) {
    const ttl = Math.max(30, Math.min(3600, Math.ceil(ttlSeconds)));
    await this.request(
      this.machinePath(`/activity-leases/${encodeURIComponent(leaseId)}`),
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ttlSeconds: ttl }),
      },
      { idempotent: true },
    );
  }

  async deleteLease(leaseId) {
    await this.request(
      this.machinePath(`/activity-leases/${encodeURIComponent(leaseId)}`),
      { method: "DELETE" },
      { idempotent: true },
    );
  }

  // Take an activity lease (wakes the machine), run fn, always release.
  // Lease TTL must cover wake (~45s) + execution; callers pass it in.
  async withLease(ttlSeconds, fn) {
    const leaseId = `workbench-${randomToken(12).replace(/[^A-Za-z0-9_-]/g, "")}`.slice(0, 64);
    await this.putLease(leaseId, ttlSeconds);
    try {
      return await fn();
    } finally {
      // Best effort: a leaked lease just expires and the machine idles out.
      await this.deleteLease(leaseId).catch(() => {});
    }
  }

  async exec({ cmd, argv, cwd, envs, timeoutSeconds = 60, noHistory = false }) {
    const effectiveCwd = cwd || this.resolveDefaultWorkspaceDir();
    const body = { cwd: effectiveCwd, timeoutSeconds };
    if (cmd) body.cmd = cmd;
    if (argv) body.argv = argv;
    if (envs && Object.keys(envs).length > 0) body.envs = envs;
    if (noHistory) body.noHistory = true;
    const res = await this.request(this.machinePath("/exec"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Quiet long commands can be dropped by proxies at ~270s without it.
        "X-Instabox-Exec-Keepalive": "1",
      },
      body: JSON.stringify(body),
    });
    return res.json(); // {exitCode, stdout, stderr, timedOut, truncated, ...}
  }

  async readFile(absPath, maxBytes) {
    const res = await this.request(
      this.machinePath(`/files/content?path=${encodeURIComponent(absPath)}`),
      { headers: { Range: `bytes=0-${maxBytes - 1}` } },
      { idempotent: true },
    );
    const text = await res.text();
    // 206 with a Content-Range total larger than what we got means truncated.
    const range = res.headers.get("Content-Range") || "";
    const total = Number(range.split("/")[1]);
    return { text, truncated: res.status === 206 && Number.isFinite(total) && total > maxBytes, totalBytes: Number.isFinite(total) ? total : undefined };
  }

  async writeFile(absPath, content) {
    await this.request(
      this.machinePath(`/files?path=${encodeURIComponent(absPath)}&parents=true`),
      { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: content },
      { idempotent: true },
    );
  }
}
