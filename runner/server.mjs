#!/usr/bin/env node
// Zero-dependency local / self-hosted execution runner for workbench-mcp.
//
// Exposes a small authenticated HTTP API matching the operations used by
// workbench-mcp tools:
//   GET  /healthz
//   POST /v1/exec                       { cmd|argv, cwd, envs, timeoutSeconds }
//   GET  /v1/files/content?path=...     raw bytes (Range supported)
//   PUT  /v1/files?path=...&parents=true
//
// Environment variables:
//   RUNNER_TOKEN   Required bearer token (must match Worker secret RUNNER_TOKEN).
//   RUNNER_HOST    Bind address (default: 127.0.0.1).
//   RUNNER_PORT    Listen port (default: 8788).
//   RUNNER_ROOT    Optional root directory for path/cwd confinement
//                  (falls back to WORKBENCH_HOME when set).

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

function normalizeAndConfine(targetPath, rootDir) {
  if (typeof targetPath !== "string" || !targetPath.startsWith("/") || /[\0\r\n]/.test(targetPath)) {
    const err = new Error(`invalid path: ${JSON.stringify(targetPath)} (expected an absolute path)`);
    err.status = 400;
    throw err;
  }
  const resolved = path.resolve(targetPath);
  if (rootDir) {
    const normalizedRoot = path.resolve(rootDir);
    if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
      const err = new Error(`path escapes RUNNER_ROOT (${normalizedRoot}): ${resolved}`);
      err.status = 403;
      throw err;
    }
  }
  return resolved;
}

function runCommand({ cmd, argv, cwd, envs, timeoutSeconds = 60 }) {
  return new Promise((resolve, reject) => {
    const clampedTimeout = Math.max(1, Math.min(300, Number(timeoutSeconds) || 60));
    const spawnEnv = { ...process.env, ...(envs || {}) };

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
      if (settled) return;
      settled = true;
      const wrapped = new Error(`failed to spawn command: ${err.message}`);
      wrapped.status = err.code === "ENOENT" ? 400 : 500;
      reject(wrapped);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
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

export function createRunnerServer({ token, rootDir } = {}) {
  if (!token || typeof token !== "string" || token.trim().length === 0) {
    throw new Error("RUNNER_TOKEN is required to start the local runner");
  }
  const normalizedRoot = rootDir ? path.resolve(rootDir) : null;
  if (normalizedRoot) {
    fs.mkdirSync(path.join(normalizedRoot, "workspaces"), { recursive: true });
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/healthz") {
        sendJson(res, 200, { ok: true, backend: "local", root: normalizedRoot });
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
        const cwd = normalizeAndConfine(body.cwd, normalizedRoot);
        const result = await runCommand({
          cmd: body.cmd,
          argv: body.argv,
          cwd,
          envs: body.envs,
          timeoutSeconds: body.timeoutSeconds,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/files/content") {
        const filePath = normalizeAndConfine(url.searchParams.get("path"), normalizedRoot);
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
        const filePath = normalizeAndConfine(url.searchParams.get("path"), normalizedRoot);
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
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const token = process.env.RUNNER_TOKEN || "";
  const host = process.env.RUNNER_HOST || "127.0.0.1";
  const port = Number(process.env.RUNNER_PORT || 8788);
  const rootDir = process.env.RUNNER_ROOT || process.env.WORKBENCH_HOME || "";
  const server = createRunnerServer({ token, rootDir: rootDir || undefined });
  server.listen(port, host, () => {
    const scope = rootDir ? ` root=${path.resolve(rootDir)}` : " root=(unrestricted)";
    console.log(`workbench-mcp local runner listening on http://${host}:${port}${scope}`);
  });
}
