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
//   RUNNER_PORT        Listen port (default: 8788; 0 for an ephemeral port).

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
const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
const DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS = 5000;
const PROCESS_GROUP_POLL_MS = 25;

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

function isFilesystemRoot(candidatePath) {
  return candidatePath === path.parse(candidatePath).root;
}

function resolveCanonicalRootBeforeCreate(normalizedRoot, fsOps, seen = new Set()) {
  if (seen.has(normalizedRoot)) {
    throw new Error("RUNNER_ROOT contains a symbolic link loop");
  }
  seen.add(normalizedRoot);

  const trailing = [];
  let cursor = normalizedRoot;
  while (true) {
    try {
      const realAncestor = fsOps.realpathSync(cursor);
      return path.resolve(realAncestor, ...trailing);
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
      try {
        const lst = fsOps.lstatSync(cursor);
        if (lst.isSymbolicLink()) {
          const parentReal = resolveCanonicalRootBeforeCreate(path.dirname(cursor), fsOps, seen);
          const linkTarget = path.resolve(parentReal, fsOps.readlinkSync(cursor));
          return resolveCanonicalRootBeforeCreate(path.resolve(linkTarget, ...trailing), fsOps, seen);
        }
      } catch (lstatErr) {
        if (lstatErr.code !== "ENOENT") {
          throw lstatErr;
        }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.resolve(cursor, ...trailing);
      }
      trailing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM means the process group exists even if un-signalable; ESRCH means no member remains.
    return err.code === "EPERM";
  }
}

// Returns true if the process group was still reachable, false if ESRCH (no members left).
function signalProcessGroupById(pgid, signal, fallbackChild = null) {
  if (Number.isInteger(pgid) && pgid > 0) {
    try {
      process.kill(-pgid, signal);
      return true;
    } catch (err) {
      if (err.code === "ESRCH") return false;
      // Fall through to direct child.kill only if process-group signaling is unsupported.
    }
  }
  if (fallbackChild && fallbackChild.exitCode === null && fallbackChild.signalCode === null) {
    try {
      fallbackChild.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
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

function runCommand({ cmd, argv, cwd, envs, timeoutSeconds = 60, baseEnv = process.env, activeChildren, activeGroups }) {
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

    // Spawn in its own process group so timeouts and safe shutdown can track
    // and signal both the command and its ordinary shell/child descendants
    // even when descendants redirect stdio.
    const child = spawn(command, args, {
      cwd,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const pgid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
    if (activeChildren) activeChildren.add(child);
    if (activeGroups && pgid) activeGroups.set(pgid, { child });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timeoutKillTimer = null;

    const timer = setTimeout(() => {
      timedOut = true;
      if (pgid) {
        const alive = signalProcessGroupById(pgid, "SIGTERM", child);
        if (alive) {
          timeoutKillTimer = setTimeout(() => {
            if (isProcessGroupAlive(pgid)) {
              signalProcessGroupById(pgid, "SIGKILL", child);
            }
          }, DEFAULT_SHUTDOWN_GRACE_MS);
          timeoutKillTimer.unref?.();
        }
      } else {
        signalProcessGroupById(null, "SIGTERM", child);
      }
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
      clearTimeout(timeoutKillTimer);
      if (activeChildren) activeChildren.delete(child);
      if (activeGroups && pgid && !isProcessGroupAlive(pgid)) {
        activeGroups.delete(pgid);
      }
      if (settled) return;
      settled = true;
      const wrapped = new Error(`failed to spawn command: ${err.message}`);
      wrapped.status = err.code === "ENOENT" ? 400 : 500;
      reject(wrapped);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (activeChildren) activeChildren.delete(child);
      // Only release the tracked process group if no same-group member remains
      // alive. Once ESRCH is observed, the entry is dropped immediately so a
      // later reused PGID is never signaled.
      if (activeGroups && pgid && !isProcessGroupAlive(pgid)) {
        clearTimeout(timeoutKillTimer);
        activeGroups.delete(pgid);
      }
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

export function createRunnerServer({ token, rootDir, baseEnv, fsOps } = {}) {
  if (!token || typeof token !== "string" || token.trim().length === 0) {
    throw new Error("RUNNER_TOKEN or RUNNER_TOKEN_FILE is required to start the local runner");
  }
  if (!rootDir || typeof rootDir !== "string" || !rootDir.startsWith("/") || /[\0\r\n]/.test(rootDir)) {
    throw new Error(
      "RUNNER_ROOT (or WORKBENCH_HOME) is required and must be a dedicated absolute directory path",
    );
  }
  const syncFs = {
    mkdirSync: fsOps?.mkdirSync || fs.mkdirSync,
    realpathSync: fsOps?.realpathSync || fs.realpathSync,
    lstatSync: fsOps?.lstatSync || fs.lstatSync,
    readlinkSync: fsOps?.readlinkSync || fs.readlinkSync,
  };
  const normalizedRoot = path.resolve(rootDir);
  if (isFilesystemRoot(normalizedRoot)) {
    throw new Error("RUNNER_ROOT must be a dedicated directory, not the filesystem root");
  }
  const canonicalRootBeforeCreate = resolveCanonicalRootBeforeCreate(normalizedRoot, syncFs);
  if (isFilesystemRoot(canonicalRootBeforeCreate)) {
    throw new Error("RUNNER_ROOT must be a dedicated directory, not a filesystem-root alias");
  }
  syncFs.mkdirSync(path.join(canonicalRootBeforeCreate, "workspaces"), { recursive: true });
  const realRoot = syncFs.realpathSync(normalizedRoot);
  if (isFilesystemRoot(realRoot)) {
    throw new Error("RUNNER_ROOT must be a dedicated directory, not a filesystem-root alias");
  }
  const rootInfo = { normalizedRoot, realRoot };
  const activeChildren = new Set();
  const activeGroups = new Map();
  let shuttingDown = false;
  let shutdownPromise = null;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/healthz") {
        if (shuttingDown) {
          sendJson(res, 503, { ok: false, error: "shutting down" });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (!timingSafeTokenMatch(token, extractToken(req))) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (shuttingDown) {
        sendJson(res, 503, { error: "runner is shutting down" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/exec") {
        const raw = await readBody(req, MAX_JSON_BODY);
        if (shuttingDown) {
          sendJson(res, 503, { error: "runner is shutting down" });
          return;
        }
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
        if (shuttingDown) {
          sendJson(res, 503, { error: "runner is shutting down" });
          return;
        }
        const result = await runCommand({
          cmd: body.cmd,
          argv: body.argv,
          cwd,
          envs: body.envs,
          timeoutSeconds: body.timeoutSeconds,
          baseEnv: baseEnv || process.env,
          activeChildren,
          activeGroups,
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
        if (shuttingDown) {
          sendJson(res, 503, { error: "runner is shutting down" });
          return;
        }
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

  server.terminateActiveChildren = (signal = "SIGTERM") => {
    for (const [pgid, entry] of activeGroups) {
      const alive = signalProcessGroupById(pgid, signal, entry.child);
      if (!alive) activeGroups.delete(pgid);
    }
  };

  server.shutdown = ({
    graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
    hardTimeoutMs = DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS,
  } = {}) => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;

    shutdownPromise = (async () => {
      const closeServerPromise = server.listening
        ? new Promise((resolve) => server.close(() => resolve()))
        : Promise.resolve();
      server.closeIdleConnections?.();

      // Take a shutdown-specific snapshot of launched process groups that are
      // currently alive. Track each group independently of leader/stdio closure
      // and drop a PGID as soon as ESRCH is observed so reused PGIDs are never signaled.
      const liveGroups = new Map();
      for (const [pgid, entry] of activeGroups) {
        if (isProcessGroupAlive(pgid)) {
          liveGroups.set(pgid, entry.child);
        } else {
          activeGroups.delete(pgid);
        }
      }

      const pruneDeadGroups = () => {
        for (const pgid of liveGroups.keys()) {
          if (!isProcessGroupAlive(pgid)) {
            liveGroups.delete(pgid);
            activeGroups.delete(pgid);
          }
        }
      };

      const waitForGroupsToDrain = async (deadlineMs) => {
        while (Date.now() < deadlineMs) {
          pruneDeadGroups();
          if (liveGroups.size === 0 && activeChildren.size === 0) return;
          await sleep(Math.min(PROCESS_GROUP_POLL_MS, Math.max(1, deadlineMs - Date.now())));
        }
        pruneDeadGroups();
      };

      let escalated = false;
      if (liveGroups.size > 0) {
        const startedAt = Date.now();
        for (const [pgid, child] of liveGroups) {
          const alive = signalProcessGroupById(pgid, "SIGTERM", child);
          if (!alive) {
            liveGroups.delete(pgid);
            activeGroups.delete(pgid);
          }
        }

        await waitForGroupsToDrain(startedAt + graceMs);

        if (liveGroups.size > 0) {
          escalated = true;
          for (const [pgid, child] of liveGroups) {
            const alive = signalProcessGroupById(pgid, "SIGKILL", child);
            if (!alive) {
              liveGroups.delete(pgid);
              activeGroups.delete(pgid);
            }
          }
          const hardDeadline = Math.max(Date.now() + 200, startedAt + hardTimeoutMs);
          await waitForGroupsToDrain(hardDeadline);
        }
      }

      server.closeAllConnections?.();
      await Promise.race([
        closeServerPromise,
        sleep(500),
      ]);

      pruneDeadGroups();
      return {
        exitedCleanly: liveGroups.size === 0 && activeChildren.size === 0,
        escalated,
      };
    })();

    return shutdownPromise;
  };

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const token = resolveRunnerToken(process.env);
  const host = process.env.RUNNER_HOST || "127.0.0.1";
  const rawPort = process.env.RUNNER_PORT;
  const port = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : 8788;
  const rootDir = (process.env.RUNNER_ROOT || process.env.WORKBENCH_HOME || "").trim();

  // Remove management credentials from process.env before accepting requests.
  // Child processes still run as the same OS user (not an OS sandbox).
  delete process.env.RUNNER_TOKEN;
  delete process.env.RUNNER_TOKEN_FILE;

  const server = createRunnerServer({ token, rootDir });
  server.listen(port, host, () => {
    const boundPort = server.address()?.port ?? port;
    const isLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
    if (!isLoopback) {
      console.warn(
        `WARNING: binding local runner to non-loopback host ${host}; place TLS and access controls in front of it.`,
      );
    }
    console.log(
      `workbench-mcp local runner listening on http://${host}:${boundPort} root=${path.resolve(rootDir)} (privileged single-operator service; not an OS sandbox)`,
    );
  });

  const handleSignal = (signal) => {
    console.log(`Received ${signal}; shutting down local runner...`);
    server.shutdown({
      graceMs: DEFAULT_SHUTDOWN_GRACE_MS,
      hardTimeoutMs: DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS,
    }).then(
      ({ exitedCleanly }) => process.exit(exitedCleanly ? 0 : 1),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
}
