// Process-group lifecycle tracker for the local / self-hosted runner.
//
// Tracks each launched command by a monotonic generation ID rather than a raw
// numeric PGID alone:
//   - While the direct child (group leader) is still alive, the OS cannot reuse
//     its PGID.
//   - If the leader exits while non-detached same-group descendants remain
//     alive (for example, with redirected stdio), an active background reaper
//     polls group liveness and retires the entry as soon as ESRCH is observed,
//     preventing stale numeric PGIDs from being signaled later.
//   - Timeout escalation and shutdown bind to specific generation entries and
//     never signal retired entries.
//   - During shutdown, polling timers remain referenced so the Node event loop
//     cannot exit before SIGTERM -> SIGKILL escalation and drain complete, even
//     when all command leaders and HTTP connections have already closed.

export const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
export const DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS = 5000;
export const DEFAULT_REAP_INTERVAL_MS = 25;
export const DEFAULT_POLL_INTERVAL_MS = 25;

export class ProcessGroupRegistry {
  constructor({
    signalFn = (pid, sig) => process.kill(pid, sig),
    reapIntervalMs = DEFAULT_REAP_INTERVAL_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    nowFn = () => Date.now(),
  } = {}) {
    this.signalFn = signalFn;
    this.reapIntervalMs = reapIntervalMs;
    this.pollIntervalMs = pollIntervalMs;
    this.nowFn = nowFn;
    this._nextGen = 1;
    this._entries = new Map();
    this._reapTimer = null;
  }

  get activeCount() {
    return this._entries.size;
  }

  isGroupAlive(pgid) {
    if (!Number.isInteger(pgid) || pgid <= 0) return false;
    try {
      this.signalFn(-pgid, 0);
      return true;
    } catch (err) {
      // EPERM means the group exists even if un-signalable; ESRCH means no member remains.
      return err?.code === "EPERM";
    }
  }

  register(child) {
    const pgid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
    const entry = {
      id: this._nextGen++,
      pgid,
      child,
      leaderClosed: false,
      retired: false,
    };
    this._entries.set(entry.id, entry);
    return entry;
  }

  retire(entry) {
    if (!entry || entry.retired) return;
    entry.retired = true;
    this._entries.delete(entry.id);
    this._maybeStopReaper();
  }

  onLeaderClose(entry) {
    if (!entry || entry.retired) return;
    entry.leaderClosed = true;
    if (!entry.pgid || !this.isGroupAlive(entry.pgid)) {
      this.retire(entry);
      return;
    }
    this._ensureReaper();
  }

  reap() {
    for (const entry of Array.from(this._entries.values())) {
      if (entry.retired) {
        this._entries.delete(entry.id);
        continue;
      }
      if (entry.leaderClosed && (!entry.pgid || !this.isGroupAlive(entry.pgid))) {
        this.retire(entry);
      }
    }
    this._maybeStopReaper();
  }

  signalEntry(entry, signal) {
    if (!entry || entry.retired) return false;
    if (entry.leaderClosed && (!entry.pgid || !this.isGroupAlive(entry.pgid))) {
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
    for (const entry of Array.from(this._entries.values())) {
      this.signalEntry(entry, signal);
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
      for (const entry of snapshot) {
        if (entry.retired) continue;
        if (entry.leaderClosed && (!entry.pgid || !this.isGroupAlive(entry.pgid))) {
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
    for (const entry of snapshot) {
      this.signalEntry(entry, "SIGTERM");
    }

    await waitForDrain(startedAt + graceMs);

    let escalated = false;
    const stubborn = remaining();
    if (stubborn.length > 0) {
      escalated = true;
      for (const entry of stubborn) {
        this.signalEntry(entry, "SIGKILL");
      }
      const hardDeadline = Math.max(this.nowFn() + 200, startedAt + hardTimeoutMs);
      await waitForDrain(hardDeadline);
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
