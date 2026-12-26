import fs from "node:fs";
import path from "node:path";

// Process-group lifecycle tracker for the local / self-hosted runner.
//
// Tracks each launched command by a monotonic generation ID rather than a raw
// numeric PGID alone:
//   - While the direct child (group leader) is still alive, the OS cannot reuse
//     its PGID.
//   - If the leader exits while non-detached same-group descendants remain
//     alive (for example, with redirected stdio), an active background reaper
//     polls group liveness and retires the entry as soon as no live member
//     remains (ESRCH, or confirmed zombie-only /proc membership on Linux
//     containers without timely PID 1 reaping), preventing stale numeric PGIDs
//     from being signaled later and avoiding false shutdown timeouts.
//   - Because /proc enumeration is non-atomic and can miss newly spawned
//     descendants or encounter unreadable/malformed stat entries, a single
//     zombie-only observation is treated as provisional and must be confirmed
//     with a fresh, complete enumeration showing unchanged zombie membership
//     before permanently retiring an entry.
//   - Timeout escalation and shutdown bind to specific generation entries and
//     never signal retired entries.
//   - During shutdown, polling timers remain referenced so the Node event loop
//     cannot exit before SIGTERM -> SIGKILL escalation and drain complete, even
//     when all command leaders and HTTP connections have already closed.

export const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
export const DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS = 5000;
export const DEFAULT_REAP_INTERVAL_MS = 25;
export const DEFAULT_POLL_INTERVAL_MS = 25;

const DEAD_PROC_STATES = new Set(["Z", "X", "x"]);

function isDisappearingProcError(err) {
  return err?.code === "ENOENT" || err?.code === "ESRCH";
}

function parseLinuxProcStatDetailed(statText) {
  if (typeof statText !== "string") return null;
  const openParen = statText.indexOf("(");
  const closeParen = statText.lastIndexOf(")");
  if (openParen === -1 || closeParen === -1 || closeParen < openParen) return null;
  const pidStr = statText.slice(0, openParen).trim();
  if (!/^\d+$/.test(pidStr)) return null;
  const pid = Number(pidStr);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const rest = statText.slice(closeParen + 1).trim();
  if (!rest) return null;
  const fields = rest.split(/\s+/);
  // After "(comm)": fields[0] = state, fields[1] = ppid, fields[2] = pgrp,
  // and (when the full Linux stat line is present) fields[19] = starttime.
  if (fields.length < 3) return null;
  const state = fields[0];
  if (!/^[A-Za-z]$/.test(state)) return null;
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  if (!Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(pgrp) || pgrp < 0) return null;
  const starttime = fields.length > 19 && /^\d+$/.test(fields[19]) ? fields[19] : "";
  return { pid, state, ppid, pgrp, starttime };
}

export function parseLinuxProcStat(statText) {
  const parsed = parseLinuxProcStatDetailed(statText);
  if (!parsed) return null;
  return { state: parsed.state, ppid: parsed.ppid, pgrp: parsed.pgrp };
}

export function scanLinuxProcessGroups({ procDir = "/proc", fsOps = fs } = {}) {
  let entries;
  try {
    entries = fsOps.readdirSync(procDir);
  } catch {
    return {
      ok: false,
      sawReadableStat: false,
      incomplete: true,
      liveGroups: new Set(),
      zombieGroups: new Map(),
    };
  }

  let sawReadableStat = false;
  let incomplete = false;
  const liveGroups = new Set();
  const zombieGroups = new Map();

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let statText;
    try {
      statText = fsOps.readFileSync(path.join(procDir, name, "stat"), "utf8");
    } catch (err) {
      // ENOENT / ESRCH indicate a process vanished between readdir and read.
      // Any other read error leaves membership visibility incomplete.
      if (!isDisappearingProcError(err)) {
        incomplete = true;
      }
      continue;
    }

    const expectedPid = Number(name);
    const parsed = parseLinuxProcStatDetailed(statText);
    if (!parsed || parsed.pid !== expectedPid) {
      incomplete = true;
      continue;
    }

    sawReadableStat = true;
    if (DEAD_PROC_STATES.has(parsed.state)) {
      let members = zombieGroups.get(parsed.pgrp);
      if (!members) {
        members = [];
        zombieGroups.set(parsed.pgrp, members);
      }
      members.push(`${parsed.pid}:${parsed.ppid}:${parsed.state}:${parsed.starttime}`);
    } else {
      liveGroups.add(parsed.pgrp);
    }
  }

  return {
    ok: true,
    sawReadableStat,
    incomplete,
    liveGroups,
    zombieGroups,
  };
}

function classifyLinuxProcessGroup(snapshot, pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return { status: "absent", signature: null };
  }
  if (!snapshot || !snapshot.ok) {
    return { status: "unknown", signature: null };
  }
  if (snapshot.liveGroups.has(pgid)) {
    return { status: "live", signature: null };
  }
  if (snapshot.incomplete) {
    return { status: "unknown", signature: null };
  }
  const zombies = snapshot.zombieGroups.get(pgid);
  if (zombies && zombies.length > 0) {
    const signature = [...zombies].sort().join(",");
    return { status: "zombie-only", signature };
  }
  return {
    status: snapshot.sawReadableStat ? "absent" : "unknown",
    signature: null,
  };
}

export function inspectLinuxProcessGroup(pgid, { procDir = "/proc", fsOps = fs } = {}) {
  if (!Number.isInteger(pgid) || pgid <= 0) return "absent";
  const snapshot = scanLinuxProcessGroups({ procDir, fsOps });
  return classifyLinuxProcessGroup(snapshot, pgid).status;
}

export class ProcessGroupRegistry {
  constructor({
    signalFn,
    reapIntervalMs = DEFAULT_REAP_INTERVAL_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    nowFn = () => Date.now(),
    platform = process.platform,
    procDir,
    fsOps = fs,
  } = {}) {
    const usesDefaultSignal = typeof signalFn !== "function";
    this.signalFn = usesDefaultSignal ? (pid, sig) => process.kill(pid, sig) : signalFn;
    this.reapIntervalMs = reapIntervalMs;
    this.pollIntervalMs = pollIntervalMs;
    this.nowFn = nowFn;
    this.platform = platform;
    this.fsOps = fsOps;
    // Only inspect /proc when explicitly configured or when using real OS
    // signaling on Linux, keeping synthetic signalFn tests isolated from host /proc.
    this.procDir =
      typeof procDir === "string" && procDir.length > 0
        ? procDir
        : platform === "linux" && usesDefaultSignal
          ? "/proc"
          : null;
    this._nextGen = 1;
    this._scanSeq = 0;
    this._entries = new Map();
    this._reapTimer = null;
  }

  get activeCount() {
    return this._entries.size;
  }

  _probeSignalZero(pgid) {
    try {
      this.signalFn(-pgid, 0);
      return "alive";
    } catch (err) {
      // EPERM means the group exists even if un-signalable; ESRCH means no member remains.
      return err?.code === "EPERM" ? "eperm" : "esrch";
    }
  }

  _scanLinux() {
    this._scanSeq += 1;
    return {
      scanId: this._scanSeq,
      snapshot: scanLinuxProcessGroups({
        procDir: this.procDir,
        fsOps: this.fsOps,
      }),
    };
  }

  _createCycleContext() {
    let linuxScan = null;
    return {
      getLinuxScan: () => {
        if (!linuxScan) {
          linuxScan = this._scanLinux();
        }
        return linuxScan;
      },
    };
  }

  _isEntryAlive(entry, cycleContext = null) {
    const pgid = entry?.pgid;
    if (!Number.isInteger(pgid) || pgid <= 0) {
      if (entry) entry.zombieCandidate = null;
      return false;
    }

    const probe = this._probeSignalZero(pgid);
    if (probe === "esrch") {
      entry.zombieCandidate = null;
      return false;
    }
    if (probe === "eperm") {
      entry.zombieCandidate = null;
      return true;
    }

    if (this.platform === "linux" && this.procDir) {
      const { scanId, snapshot } = cycleContext ? cycleContext.getLinuxScan() : this._scanLinux();
      const { status, signature } = classifyLinuxProcessGroup(snapshot, pgid);
      if (status === "live") {
        entry.zombieCandidate = null;
        return true;
      }
      if (status === "zombie-only") {
        // Treat a single zombie-only scan as provisional: only retire once a
        // subsequent fresh enumeration observes the exact same zombie membership.
        if (
          entry.zombieCandidate &&
          entry.zombieCandidate.signature === signature &&
          entry.zombieCandidate.scanId < scanId
        ) {
          entry.zombieCandidate = null;
          return false;
        }
        entry.zombieCandidate = { signature, scanId };
        return true;
      }
      if (status === "absent") {
        entry.zombieCandidate = null;
        // Re-probe once: if the group exited mid-scan, ESRCH confirms absence;
        // otherwise fail safe and keep treating the group as alive.
        return this._probeSignalZero(pgid) !== "esrch";
      }
      // /proc unavailable, unreadable, or incomplete: fail safe to POSIX kill(-pgid, 0).
      entry.zombieCandidate = null;
      return true;
    }

    entry.zombieCandidate = null;
    return true;
  }

  isGroupAlive(pgid) {
    if (!Number.isInteger(pgid) || pgid <= 0) return false;
    const probe = this._probeSignalZero(pgid);
    if (probe === "esrch") return false;
    if (probe === "eperm") return true;

    if (this.platform === "linux" && this.procDir) {
      const first = classifyLinuxProcessGroup(this._scanLinux().snapshot, pgid);
      if (first.status === "live") return true;
      if (first.status === "zombie-only") {
        // Confirm a provisional zombie-only observation with a fresh enumeration
        // before reporting the group as drained.
        const reProbe = this._probeSignalZero(pgid);
        if (reProbe === "esrch") return false;
        if (reProbe === "eperm") return true;
        const confirm = classifyLinuxProcessGroup(this._scanLinux().snapshot, pgid);
        if (confirm.status === "zombie-only" && confirm.signature === first.signature) {
          return false;
        }
        if (confirm.status === "absent") {
          return this._probeSignalZero(pgid) !== "esrch";
        }
        return true;
      }
      if (first.status === "absent") {
        // Re-probe once: if the group exited mid-scan, ESRCH confirms absence;
        // otherwise fail safe and keep treating the group as alive.
        return this._probeSignalZero(pgid) !== "esrch";
      }
      // /proc unavailable, unreadable, or incomplete: fail safe to POSIX kill(-pgid, 0).
      return true;
    }

    return true;
  }

  register(child) {
    const pgid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
    const entry = {
      id: this._nextGen++,
      pgid,
      child,
      leaderClosed: false,
      retired: false,
      zombieCandidate: null,
    };
    this._entries.set(entry.id, entry);
    return entry;
  }

  retire(entry) {
    if (!entry || entry.retired) return;
    entry.retired = true;
    entry.zombieCandidate = null;
    this._entries.delete(entry.id);
    this._maybeStopReaper();
  }

  onLeaderClose(entry) {
    if (!entry || entry.retired) return;
    entry.leaderClosed = true;
    if (!entry.pgid || !this._isEntryAlive(entry)) {
      this.retire(entry);
      return;
    }
    this._ensureReaper();
  }

  reap() {
    const cycle = this._createCycleContext();
    for (const entry of Array.from(this._entries.values())) {
      if (entry.retired) {
        this._entries.delete(entry.id);
        continue;
      }
      if (entry.leaderClosed && (!entry.pgid || !this._isEntryAlive(entry, cycle))) {
        this.retire(entry);
      }
    }
    this._maybeStopReaper();
  }

  signalEntry(entry, signal, cycleContext = null) {
    if (!entry || entry.retired) return false;
    if (entry.leaderClosed && (!entry.pgid || !this._isEntryAlive(entry, cycleContext))) {
      this.retire(entry);
      return false;
    }
    if (entry.pgid) {
      try {
        this.signalFn(-entry.pgid, signal);
        return true;
      } catch (err) {
        if (err?.code === "ESRCH") {
          if (entry.leaderClosed) this.retire(entry);
          return false;
        }
        // Fall through to direct child.kill only if process-group signaling is unsupported.
      }
    }
    if (entry.child && entry.child.exitCode === null && entry.child.signalCode === null) {
      try {
        entry.child.kill(signal);
        return true;
      } catch {
        return false;
      }
    }
    if (entry.leaderClosed) this.retire(entry);
    return false;
  }

  signalAll(signal) {
    this.reap();
    const cycle = this._createCycleContext();
    for (const entry of Array.from(this._entries.values())) {
      this.signalEntry(entry, signal, cycle);
    }
  }

  async shutdown({
    graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
    hardTimeoutMs = DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS,
  } = {}) {
    this._stopReaper();
    this.reap();

    const snapshot = Array.from(this._entries.values()).filter((entry) => !entry.retired);
    if (snapshot.length === 0) {
      return { exitedCleanly: true, escalated: false };
    }

    const pruneDead = () => {
      const cycle = this._createCycleContext();
      for (const entry of snapshot) {
        if (entry.retired) continue;
        if (entry.leaderClosed && (!entry.pgid || !this._isEntryAlive(entry, cycle))) {
          this.retire(entry);
        }
      }
    };

    const remaining = () => snapshot.filter((entry) => !entry.retired);

    const waitReferenced = (ms) =>
      new Promise((resolve) => {
        // Intentionally referenced (never unref'd) so the event loop stays alive
        // through grace-period polling, SIGKILL escalation, and drain even when
        // all command leaders and HTTP connections have already closed.
        setTimeout(resolve, ms);
      });

    const waitForDrain = async (deadlineMs) => {
      while (this.nowFn() < deadlineMs) {
        pruneDead();
        if (remaining().length === 0) return;
        const step = Math.min(this.pollIntervalMs, Math.max(1, deadlineMs - this.nowFn()));
        await waitReferenced(step);
      }
      pruneDead();
    };

    const startedAt = this.nowFn();
    const termCycle = this._createCycleContext();
    for (const entry of snapshot) {
      this.signalEntry(entry, "SIGTERM", termCycle);
    }

    await waitForDrain(startedAt + graceMs);

    let escalated = false;
    const stubborn = remaining();
    if (stubborn.length > 0) {
      const killCycle = this._createCycleContext();
      for (const entry of stubborn) {
        if (this.signalEntry(entry, "SIGKILL", killCycle)) {
          escalated = true;
        }
      }
      if (remaining().length > 0) {
        const hardDeadline = Math.max(this.nowFn() + 200, startedAt + hardTimeoutMs);
        await waitForDrain(hardDeadline);
      }
    }

    return {
      exitedCleanly: remaining().length === 0,
      escalated,
    };
  }

  _ensureReaper() {
    if (this._reapTimer) return;
    this._reapTimer = setInterval(() => this.reap(), this.reapIntervalMs);
    this._reapTimer.unref?.();
  }

  _maybeStopReaper() {
    if (!this._reapTimer) return;
    for (const entry of this._entries.values()) {
      if (entry.leaderClosed && !entry.retired) return;
    }
    this._stopReaper();
  }

  _stopReaper() {
    if (this._reapTimer) {
      clearInterval(this._reapTimer);
      this._reapTimer = null;
    }
  }
}
