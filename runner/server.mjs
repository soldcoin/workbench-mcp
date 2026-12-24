#!/usr/bin/env node
// Zero-dependency local / self-hosted execution runner for workbench-mcp.
//
// Trust boundary:
//   This runner is a privileged, trusted single-operator execution service.
//   RUNNER_ROOT enforces API path and initial cwd confinement (including
//   symbolic-link target checks), and child processes inherit only a minimal
//   allowlist of non-secret environment variables. It is NOT an OS-level
//   sandbox: commands executed via /v1/exec run with the full permissions of
//   the OS user running this process. Run it in a dedicated non-root VM,
//   container, or isolated account with no unrelated host data.
//
// Authenticated HTTP API matching workbench-mcp operations:
//   GET  /healthz                       minimal liveness ({ ok: true })
//   POST /v1/exec                       { cmd|argv, cwd, envs, timeoutSeconds }
//   GET  /v1/files/content?path=...     raw bytes (Range supported)
//   PUT  /v1/files?path=...&parents=true
//
// Environment variables:
//   RUNNER_TOKEN_FILE  Preferred path to a file containing the bearer token.
//   RUNNER_TOKEN       Bearer token (used when RUNNER_TOKEN_FILE is unset).
//   RUNNER_ROOT        Required root directory for API path/cwd confinement
//                      (falls back to WORKBENCH_HOME when set).
//   RUNNER_HOST        Bind address (default: 127.0.0.1).
//   RUNNER_PORT        Listen port (default: 8788).

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAX_JSON_BODY = 2 * 1024 * 1024;
const MAX_FILE_WRITE_BYTES = 5 * 1024 * 1024;
const MAX_STREAM_CAPTURE = 512 * 1024;

export const CHILD_ENV_ALLOWLIST = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function timingSafeTokenMatch(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string" || !expected || !actual) {
    return false;
  }
  const a = crypto.createHash("sha256").update(expected).digest();
  const b = crypto.createHash("sha256").update(actual).digest();
  return crypto.timingSafeEqual(a, b);
}

function extractToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const alt = req.headers["x-runner-token"];
  if (typeof alt === "string") return alt.trim();
  return "";
}

export function resolveRunnerToken(env = process.env) {
  const tokenFile = typeof env?.RUNNER_TOKEN_FILE === "string" ? env.RUNNER_TOKEN_FILE.trim() : "";
  if (tokenFile) {
    const raw = fs.readFileSync(tokenFile, "utf8").trim();
    if (!raw) {
      throw new Error(`RUNNER_TOKEN_FILE is empty: ${tokenFile}`);
    }
    return raw;
  }
  const token = typeof env?.RUNNER_TOKEN === "string" ? env.RUNNER_TOKEN.trim() : "";
  if (!token) {
    throw new Error("RUNNER_TOKEN or RUNNER_TOKEN_FILE is required to start the local runner");
  }
  return token;
}

export function buildChildEnv(baseEnv = process.env, extraEnvs = undefined) {
  const out = {};
  if (baseEnv && typeof baseEnv === "object") {
    for (const key of CHILD_ENV_ALLOWLIST) {
      if (typeof baseEnv[key] === "string") {
        out[key] = baseEnv[key];
      }
    }
  }
  if (extraEnvs !== undefined && extraEnvs !== null) {
    if (typeof extraEnvs !== "object" || Array.isArray(extraEnvs)) {
      const err = new Error("exec envs must be a JSON object of string values");
      err.status = 400;
      throw err;
    }
    for (const [k, v] of Object.entries(extraEnvs)) {
      if (typeof v !== "string") {
        const err = new Error(`exec env ${JSON.stringify(k)} must be a string`);
        err.status = 400;
        throw err;
      }
      out[k] = v;
    }
  }
  return out;
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`request body exceeds limit (${maxBytes} bytes)`);
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function isWithinRoot(candidatePath, rootPath) {
  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}${path.sep}`);
}

async function resolveRealOrNearestAncestor(resolvedPath, rootInfo, seen = new Set()) {
  if (seen.has(resolvedPath)) {
    const err = new Error("symbolic link loop detected");
    err.status = 400;
    throw err;
  }
  seen.add(resolvedPath);

  try {
    const realTarget = await fsp.realpath(resolvedPath);
    if (!isWithinRoot(realTarget, rootInfo.realRoot)) {
      const err = new Error(
        "path resolves outside RUNNER_ROOT via symbolic link (API path check only; not an OS sandbox)",
      );
      err.status = 403;
      throw err;
    }
    return realTarget;
  } catch (err) {
    if (err.code === "ELOOP") {
      const loopErr = new Error("symbolic link loop detected");
      loopErr.status = 400;
      throw loopErr;
    }
    if (err.code !== "ENOENT") {
      throw err;
    }
  }

  try {
    const lst = await fsp.lstat(resolvedPath);
    if (lst.isSymbolicLink()) {
      const parentReal = await resolveRealOrNearestAncestor(path.dirname(resolvedPath), rootInfo, seen);
      const linkRaw = await fsp.readlink(resolvedPath);
      const linkResolved = path.resolve(parentReal, linkRaw);
      if (!isWithinRoot(linkResolved, rootInfo.realRoot) && !isWithinRoot(linkResolved, rootInfo.normalizedRoot)) {
        const err = new Error(
          "symbolic link target escapes RUNNER_ROOT (API path check only; not an OS sandbox)",
        );
        err.status = 403;
        throw err;
      }
      return resolveRealOrNearestAncestor(linkResolved, rootInfo, seen);
    }
  } catch (err) {
    if (err.status) throw err;
    if (err.code !== "ENOENT") throw err;
  }

  const trailing = [];
  let cursor = resolvedPath;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      const err = new Error(
        `path escapes RUNNER_ROOT (${rootInfo.normalizedRoot}) (API path check only; not an OS sandbox)`,
      );
      err.status = 403;
      throw err;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;

    try {
      const realAncestor = await fsp.realpath(cursor);
      if (!isWithinRoot(realAncestor, rootInfo.realRoot)) {
        const err = new Error(
          "path resolves outside RUNNER_ROOT via symbolic link (API path check only; not an OS sandbox)",
        );
        err.status = 403;
        throw err;
      }
      const finalPath = path.resolve(realAncestor, ...trailing);
      if (!isWithinRoot(finalPath, rootInfo.realRoot)) {
        const err = new Error(
          `path escapes RUNNER_ROOT (${rootInfo.normalizedRoot}) (API path check only; not an OS sandbox)`,
        );
        err.status = 403;
        throw err;
      }
      return finalPath;
    } catch (err) {
      if (err.status) throw err;
      if (err.code === "ELOOP") {
        const loopErr = new Error("symbolic link loop detected");
        loopErr.status = 400;
        throw loopErr;
      }
      if (err.code === "ENOENT") {
        try {
          const lst = await fsp.lstat(cursor);
          if (lst.isSymbolicLink()) {
            const parentReal = await resolveRealOrNearestAncestor(path.dirname(cursor), rootInfo, seen);
            const linkRaw = await fsp.readlink(cursor);
            const linkResolved = path.resolve(parentReal, linkRaw);
            const reconstructed = path.resolve(linkResolved, ...trailing);
            if (!isWithinRoot(reconstructed, rootInfo.realRoot) && !isWithinRoot(reconstructed, rootInfo.normalizedRoot)) {
              const escErr = new Error(
                "symbolic link target escapes RUNNER_ROOT (API path check only; not an OS sandbox)",
              );
              escErr.status = 403;
              throw escErr;
            }
            return resolveRealOrNearestAncestor(reconstructed, rootInfo, seen);
          }
        } catch (lstatErr) {
          if (lstatErr.status) throw lstatErr;
          if (lstatErr.code !== "ENOENT") throw lstatErr;
        }
        continue;
      }
      throw err;
    }
  }
}

async function resolveConfinedPath(targetPath, rootInfo) {
  if (typeof targetPath !== "string" || !targetPath.startsWith("/") || /[\0\r\n]/.test(targetPath)) {
    const err = new Error(`invalid path: ${JSON.stringify(targetPath)} (expected an absolute path)`);
    err.status = 400;
    throw err;
  }
  const resolved = path.resolve(targetPath);
  if (!isWithinRoot(resolved, rootInfo.normalizedRoot) && !isWithinRoot(resolved, rootInfo.realRoot)) {
    const err = new Error(
      `path escapes RUNNER_ROOT (${rootInfo.normalizedRoot}): ${resolved} (API path check only; not an OS sandbox)`,
    );
    err.status = 403;
    throw err;
  }
  return resolveRealOrNearestAncestor(resolved, rootInfo);
}

function runCommand({ cmd, argv, cwd, envs, timeoutSeconds = 60, baseEnv = process.env, activeChildren }) {
  return new Promise((resolve, reject) => {
    const clampedTimeout = Math.max(1, Math.min(300, Number(timeoutSeconds) || 60));
    let spawnEnv;
    try {
      spawnEnv = buildChildEnv(baseEnv, envs);
    } catch (err) {
      reject(err);
      return;
    }

    let command;
    let args;
    if (typeof cmd === "string" && cmd.length > 0) {
      command = "bash";
      args = ["-lc", cmd];
    } else if (Array.isArray(argv) && argv.length > 0 && argv.every((x) => typeof x === "string")) {
      command = argv[0];
      args = argv.slice(1);
    } else {
      const err = new Error("exec requires a non-empty cmd string or argv string array");
      err.status = 400;
      reject(err);
      return;
    }

    const child = spawn(command, args, {
      cwd,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (activeChildren) activeChildren.add(child);

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }, 2000).unref();
    }, clampedTimeout * 1000);

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes < MAX_STREAM_CAPTURE) {
        const remaining = MAX_STREAM_CAPTURE - stdoutBytes;
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stdoutBytes += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) truncated = true;
      } else {
        truncated = true;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes < MAX_STREAM_CAPTURE) {
        const remaining = MAX_STREAM_CAPTURE - stderrBytes;
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stderrBytes += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) truncated = true;
      } else {
        truncated = true;
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (activeChildren) activeChildren.delete(child);
      if (settled) return;
      settled = true;
      const wrapped = new Error(`failed to spawn command: ${err.message}`);
      wrapped.status = err.code === "ENOENT" ? 400 : 500;
      reject(wrapped);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (activeChildren) activeChildren.delete(child);
      if (settled) return;
      settled = true;
      resolve({
        exitCode: code === null ? (timedOut ? 124 : 1) : code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        truncated,
      });
    });
  });
}

export function createRunnerServer({ token, rootDir, baseEnv } = {}) {
  if (!token || typeof token !== "string" || token.trim().length === 0) {
    throw new Error("RUNNER_TOKEN or RUNNER_TOKEN_FILE is required to start the local runner");
  }
  if (!rootDir || typeof rootDir !== "string" || !rootDir.startsWith("/") || /[\0\r\n]/.test(rootDir)) {
    throw new Error(
      "RUNNER_ROOT (or WORKBENCH_HOME) is required and must be a dedicated absolute directory path",
    );
  }
  const normalizedRoot = path.resolve(rootDir);
  if (normalizedRoot === path.parse(normalizedRoot).root) {
    throw new Error("RUNNER_ROOT must be a dedicated directory, not the filesystem root");
  }
  fs.mkdirSync(path.join(normalizedRoot, "workspaces"), { recursive: true });
  const realRoot = fs.realpathSync(normalizedRoot);
  const rootInfo = { normalizedRoot, realRoot };
  const activeChildren = new Set();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/healthz") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (!timingSafeTokenMatch(token, extractToken(req))) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/exec") {
        const raw = await readBody(req, MAX_JSON_BODY);
        let body;
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "JSON object body required" });
          return;
        }
        const cwd = await resolveConfinedPath(body.cwd, rootInfo);
        const result = await runCommand({
          cmd: body.cmd,
          argv: body.argv,
          cwd,
          envs: body.envs,
          timeoutSeconds: body.timeoutSeconds,
          baseEnv: baseEnv || process.env,
          activeChildren,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/files/content") {
        const filePath = await resolveConfinedPath(url.searchParams.get("path"), rootInfo);
        let st;
        try {
          st = await fsp.stat(filePath);
        } catch (err) {
          if (err.code === "ENOENT") {
            sendJson(res, 404, { error: `file not found: ${filePath}` });
            return;
          }
          throw err;
        }
        if (!st.isFile()) {
          sendJson(res, 400, { error: `not a regular file: ${filePath}` });
          return;
        }

        const total = st.size;
        const rangeHeader = req.headers.range;
        const match = typeof rangeHeader === "string" ? /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim()) : null;
        if (match && total > 0) {
          const start = Number(match[1]);
          const requestedEnd = match[2] ? Number(match[2]) : total - 1;
          const end = Math.min(requestedEnd, total - 1);
          if (start > end || start >= total) {
            res.writeHead(416, { "Content-Range": `bytes */${total}` });
            res.end();
            return;
          }
          const length = end - start + 1;
          const fh = await fsp.open(filePath, "r");
          try {
            const buf = Buffer.alloc(length);
            const { bytesRead } = await fh.read(buf, 0, length, start);
            const slice = buf.subarray(0, bytesRead);
            res.writeHead(206, {
              "Content-Type": "application/octet-stream",
              "Content-Length": slice.length,
              "Content-Range": `bytes ${start}-${start + slice.length - 1}/${total}`,
            });
            res.end(slice);
          } finally {
            await fh.close();
          }
          return;
        }

        const data = await fsp.readFile(filePath);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": data.length,
        });
        res.end(data);
        return;
      }

      if (req.method === "PUT" && url.pathname === "/v1/files") {
        const filePath = await resolveConfinedPath(url.searchParams.get("path"), rootInfo);
        const parents = url.searchParams.get("parents") === "true";
        const body = await readBody(req, MAX_FILE_WRITE_BYTES);
        if (parents) {
          await fsp.mkdir(path.dirname(filePath), { recursive: true });
        }
        await fsp.writeFile(filePath, body);
        res.writeHead(204);
        res.end();
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = Number.isInteger(err.status) ? err.status : 500;
      sendJson(res, status, { error: err.message || "internal error" });
    }
  });

  server.terminateActiveChildren = () => {
    for (const child of activeChildren) {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }
  };

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const token = resolveRunnerToken(process.env);
  const host = process.env.RUNNER_HOST || "127.0.0.1";
  const port = Number(process.env.RUNNER_PORT || 8788);
  const rootDir = (process.env.RUNNER_ROOT || process.env.WORKBENCH_HOME || "").trim();

  // Remove management credentials from process.env before accepting requests.
  // Child processes still run as the same OS user (not an OS sandbox).
  delete process.env.RUNNER_TOKEN;
  delete process.env.RUNNER_TOKEN_FILE;

  const server = createRunnerServer({ token, rootDir });
  server.listen(port, host, () => {
    const isLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
    if (!isLoopback) {
      console.warn(
        `WARNING: binding local runner to non-loopback host ${host}; place TLS and access controls in front of it.`,
      );
    }
    console.log(
      `workbench-mcp local runner listening on http://${host}:${port} root=${path.resolve(rootDir)} (privileged single-operator service; not an OS sandbox)`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down local runner...`);
    server.terminateActiveChildren();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
