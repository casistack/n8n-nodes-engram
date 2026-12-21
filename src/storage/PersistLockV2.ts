/**
 * Embedded-store persist lock with verifiable owner identity and a lifecycle-intent barrier.
 *
 * Lock file format (line oriented; line 0 is the token, which is all that earlier releases read on release):
 *   token \n pid \n ISO-created \n role \n procStartTicks \n bootId \n hostname \n pidNamespace \n
 * Locks written by earlier releases are `token\npid\nISO\n`.
 *
 * Steal policy (`classifyPersistLock`):
 * - Same host, same boot and same PID namespace (all recorded and equal to this process's values): the owner is
 *   checked through /proc. A live owner is never stolen whatever the mtime (a blocked event loop cannot heartbeat).
 *   A missing owner or a reused PID (different start ticks) is verified dead.
 * - Another host, another boot, another or unrecorded PID namespace: PID identity cannot be checked from here, so
 *   the previous heartbeat-mtime rule applies, with a process warning on removal. This keeps sequential container
 *   recreation working. It is not safe for concurrent writers in different PID namespaces on one embedded store;
 *   that topology is unsupported.
 * - Earlier-release lock (no start ticks): stale and PID absent, or PID started after the lock was written, is dead;
 *   a PID that may still be an earlier-release owner is never stolen.
 * - No /proc: the previous mtime rule, unchanged.
 * Every removal runs under an O_EXCL steal guard, re-verifies inode and text, renames aside and verifies again.
 *
 * Lifecycle intent barrier: while `${persistPath}.lifecycle-intent.json` or `.commit` exists, a storage acquire waits
 * for a live owner and otherwise refuses with ENGRAM_LIFECYCLE_INTENT_PENDING. Storage never guesses a recovery.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type PersistLockRole = 'storage' | 'lifecycle';

export interface PersistLockClassification {
  state: 'alive' | 'dead' | 'uncertain' | 'fresh';
  reason: string;
  /** Dead by checked identity (owner gone or PID reused), not by heartbeat age. */
  verified?: boolean;
  /** Removal relies on the heartbeat rule for an identity that cannot be checked from here. */
  warn?: boolean;
}

export interface ObservedPersistLock {
  text: string;
  ino: number;
  dev: number;
  mtimeMs: number;
}

export interface PersistLockEvent {
  event: 'stale_lock_removed';
  reason: string;
}

export interface PersistLockTimings {
  timeoutMs: number;
  staleMs: number;
  heartbeatMs: number;
  role?: PersistLockRole;
  /** False only for the lifecycle owner of an intent, which must be able to recover it. */
  intentBarrier?: boolean;
  /** Extra restriction applied before and again under the steal guard. */
  canSteal?: (classification: PersistLockClassification, lock: ObservedPersistLock) => boolean;
}

interface HeldPersistLock {
  lockPath: string;
  token: string;
  ino: number;
  persistPath: string;
}

export interface PersistLockOwner {
  persistLockHeldV2?: HeldPersistLock;
  persistLockEventsV2?: (event: PersistLockEvent) => void;
}

export class PersistLockError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = 'PersistLockError';
  }
}

const CLK_TCK = 100; // USER_HZ exported through /proc on supported Linux architectures
const LEGACY_REUSE_MARGIN_MS = 2000;
const PIDNS_RE = /^pid:\[\d+\]$/;

const readOptional = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

export const HAS_PROC = readOptional('/proc/self/stat') !== null;
export const BOOT_ID = (readOptional('/proc/sys/kernel/random/boot_id') ?? '').trim();
export const HOST = os.hostname();
const BTIME_MS = (() => {
  const match = /^btime (\d+)$/m.exec(readOptional('/proc/stat') ?? '');
  return match ? Number(match[1]) * 1000 : null;
})();

export function procStartTicks(pid: number): string | null {
  if (!HAS_PROC || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch {
    return null;
  }
}

function pidPresent(pid: number): boolean {
  if (procStartTicks(pid) !== null) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const SELF_START = procStartTicks(process.pid) ?? '';
/** Recorded only when /proc belongs to this process's PID namespace (`/proc/self` resolves to our own PID). */
export const SELF_PIDNS = (() => {
  if (!HAS_PROC) return '';
  try {
    if (fs.readlinkSync('/proc/self') !== String(process.pid)) return '';
    const ns = fs.readlinkSync('/proc/self/ns/pid');
    return PIDNS_RE.test(ns) ? ns : '';
  } catch {
    return '';
  }
})();

export const lifecycleIntentPath = (persistPath: string): string =>
  `${persistPath}.lifecycle-intent.json`;
export const lifecycleCommitPath = (persistPath: string): string =>
  `${persistPath}.lifecycle-intent.commit`;
export const lifecycleIntentPending = (persistPath: string): boolean =>
  fs.existsSync(lifecycleIntentPath(persistPath)) ||
  fs.existsSync(lifecycleCommitPath(persistPath));

export function lifecycleIntentError(persistPath: string): PersistLockError {
  return new PersistLockError(
    'ENGRAM_LIFECYCLE_INTENT_PENDING',
    `Engram storage refused: a lifecycle operation intent is pending for ${persistPath}; run lifecycle recovery`,
    'lifecycle_intent_pending',
  );
}

export function readPersistLock(lockPath: string): ObservedPersistLock | null {
  try {
    const stat = fs.lstatSync(lockPath);
    return {
      text: fs.readFileSync(lockPath, 'utf8'),
      ino: stat.ino,
      dev: stat.dev,
      mtimeMs: stat.mtimeMs,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function classifyPersistLock(
  lock: Pick<ObservedPersistLock, 'text' | 'mtimeMs'>,
  staleMs: number,
  now = Date.now(),
): PersistLockClassification {
  const [token, pidText, iso, , start, boot, host, pidns] = lock.text.split('\n');
  const stale = now - lock.mtimeMs > staleMs;
  if (!HAS_PROC) {
    return stale
      ? { state: 'dead', reason: 'no_proc_mtime_stale' }
      : { state: 'fresh', reason: 'no_proc_mtime_fresh' };
  }
  if (!token || !/^\d+$/.test(pidText || '')) {
    return stale
      ? { state: 'dead', reason: 'malformed_stale' }
      : { state: 'fresh', reason: 'malformed_fresh' };
  }
  const pid = Number(pidText);
  if (host && host !== HOST) {
    return stale
      ? { state: 'dead', reason: 'foreign_host_heartbeat_stale', warn: true }
      : { state: 'fresh', reason: 'foreign_host_heartbeat_fresh' };
  }
  if (start) {
    const sameBoot = !!boot && !!BOOT_ID && boot === BOOT_ID;
    const sameNs = !!pidns && !!SELF_PIDNS && PIDNS_RE.test(pidns) && pidns === SELF_PIDNS;
    if (!host || !sameBoot || !sameNs) {
      const why =
        !host || !boot || !pidns
          ? 'identity_incomplete'
          : !sameBoot
            ? 'other_boot'
            : 'foreign_pidns';
      return stale
        ? { state: 'dead', reason: `${why}_heartbeat_stale`, warn: true }
        : { state: 'fresh', reason: `${why}_heartbeat_fresh` };
    }
    const current = procStartTicks(pid);
    if (current === null) return { state: 'dead', reason: 'owner_gone', verified: true };
    if (current !== start) return { state: 'dead', reason: 'pid_reused', verified: true };
    return { state: 'alive', reason: 'owner_alive' };
  }
  if (!stale) return { state: 'fresh', reason: 'legacy_fresh' };
  if (!pidPresent(pid)) return { state: 'dead', reason: 'legacy_owner_gone' };
  const ticks = procStartTicks(pid);
  const created = Date.parse(iso || '');
  if (ticks !== null && BTIME_MS !== null && Number.isFinite(created)) {
    const startedMs = BTIME_MS + (Number(ticks) * 1000) / CLK_TCK;
    if (startedMs > created + LEGACY_REUSE_MARGIN_MS)
      return { state: 'dead', reason: 'legacy_pid_reused' };
  }
  return { state: 'uncertain', reason: 'legacy_owner_maybe_alive' };
}

function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best effort */
  }
}

/** Creates `target` atomically with its full content (link of a written temp file). EEXIST if it exists. */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

function createWithContent(target: string, text: string): { fd: number; ino: number } {
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.new`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let linkUnsupported = false;
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    try {
      fs.linkSync(tmp, target);
    } catch (error) {
      fs.closeSync(fd);
      if (!LINK_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      linkUnsupported = true;
    }
    if (!linkUnsupported) return { fd, ino: fs.fstatSync(fd).ino };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  // Filesystems without hard links (for example FAT or some SMB mounts): exclusive create as in earlier releases.
  // The lock is briefly empty; an empty lock is classified `malformed_fresh`, so other writers wait.
  const direct = fs.openSync(target, 'wx', 0o600);
  try {
    fs.writeFileSync(direct, text, 'utf8');
    fs.fsyncSync(direct);
    return { fd: direct, ino: fs.fstatSync(direct).ino };
  } catch (error) {
    fs.closeSync(direct);
    fs.rmSync(target, { force: true });
    throw error;
  }
}

export function persistLockIdentityText(token: string, role: string): string {
  return `${token}\n${process.pid}\n${new Date().toISOString()}\n${role}\n${SELF_START}\n${BOOT_ID}\n${HOST}\n${SELF_PIDNS}\n`;
}

/** True when `text` carries the full identity this protocol writes (used by the mixed-version activation check). */
export function isIdentifiedPersistLockText(text: string): boolean {
  const lines = text.split('\n');
  return (
    lines.length >= 9 &&
    /^[0-9a-f-]{36}$/.test(lines[0]) &&
    /^\d+$/.test(lines[1]) &&
    (lines[3] === 'storage' || lines[3] === 'lifecycle') &&
    /^\d+$/.test(lines[4]) &&
    lines[5] !== '' &&
    lines[6] !== ''
  );
}

function removeAsideIfSame(target: string, observed: ObservedPersistLock): boolean {
  const aside = `${target}.dead-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(target, aside);
  } catch {
    return false;
  }
  const moved = readPersistLock(aside);
  if (moved && moved.ino === observed.ino && moved.text === observed.text) {
    fs.rmSync(aside, { force: true });
    fsyncDirBestEffort(path.dirname(target));
    return true;
  }
  try {
    fs.linkSync(aside, target);
    fs.rmSync(aside, { force: true });
  } catch {
    throw new PersistLockError(
      'ENGRAM_PERSIST_LOCK_STEAL_CONFLICT',
      `Engram storage lock changed during stale removal; kept ${aside}`,
      'steal_conflict',
    );
  }
  return false;
}

/** Removes `lockPath` only if it is still the exact lock (inode + text) classified dead. */
export function removeVerifiedDeadPersistLock(
  lockPath: string,
  observed: ObservedPersistLock,
  staleMs: number,
  onEvent?: (event: PersistLockEvent) => void,
  canSteal?: PersistLockTimings['canSteal'],
): boolean {
  const guard = `${lockPath}.steal`;
  let created: { fd: number; ino: number };
  try {
    created = createWithContent(guard, persistLockIdentityText(crypto.randomUUID(), 'steal-guard'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const guardLock = readPersistLock(guard);
    if (guardLock && classifyPersistLock(guardLock, staleMs).state === 'dead')
      removeAsideIfSame(guard, guardLock);
    return false;
  }
  try {
    const current = readPersistLock(lockPath);
    if (!current || current.ino !== observed.ino || current.text !== observed.text) return false;
    const classification = classifyPersistLock(current, staleMs);
    if (classification.state !== 'dead') return false;
    if (canSteal && !canSteal(classification, current)) return false;
    const removed = removeAsideIfSame(lockPath, current);
    if (removed && classification.warn) {
      process.emitWarning(
        `Engram removed a storage lock from another host/container after ${staleMs} ms without heartbeat: ${lockPath}`,
        { code: 'ENGRAM_FOREIGN_LOCK_REMOVED' },
      );
    }
    if (removed) onEvent?.({ event: 'stale_lock_removed', reason: classification.reason });
    return removed;
  } finally {
    fs.closeSync(created.fd);
    try {
      const current = readPersistLock(guard);
      if (current && current.ino === created.ino) fs.rmSync(guard, { force: true });
    } catch {
      /* gone */
    }
  }
}

export async function acquirePersistLockV2(
  owner: PersistLockOwner,
  persistPath: string,
  check: (() => void) | undefined,
  timings: PersistLockTimings,
): Promise<() => Promise<void>> {
  const { timeoutMs, staleMs, heartbeatMs, canSteal } = timings;
  const role = timings.role ?? 'storage';
  const intentBarrier = timings.intentBarrier !== false;
  const lockPath = `${persistPath}.lock`;
  const startedAt = Date.now();
  let lastReason = 'busy';
  for (;;) {
    check?.();
    if (intentBarrier && lifecycleIntentPending(persistPath)) {
      const current = readPersistLock(lockPath);
      if (!current || classifyPersistLock(current, staleMs).state !== 'alive')
        throw lifecycleIntentError(persistPath);
      lastReason = 'lifecycle_in_progress';
    } else {
      const token = crypto.randomUUID();
      let created: { fd: number; ino: number } | null = null;
      try {
        created = createWithContent(lockPath, persistLockIdentityText(token, role));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (created) {
        const held: HeldPersistLock = { lockPath, token, ino: created.ino, persistPath };
        const handle = created.fd;
        const heartbeat = setInterval(() => {
          try {
            const time = new Date();
            fs.futimesSync(handle, time, time);
          } catch {
            /* closed */
          }
        }, heartbeatMs);
        heartbeat.unref();
        const release = async (): Promise<void> => {
          clearInterval(heartbeat);
          if (owner.persistLockHeldV2 === held) owner.persistLockHeldV2 = undefined;
          try {
            fs.closeSync(handle);
          } catch {
            /* closed */
          }
          const current = readPersistLock(lockPath);
          if (current && current.ino === held.ino && current.text.split('\n')[0] === token) {
            fs.rmSync(lockPath, { force: true });
          }
        };
        try {
          check?.();
          if (intentBarrier && lifecycleIntentPending(persistPath))
            throw lifecycleIntentError(persistPath);
        } catch (error) {
          await release();
          throw error;
        }
        owner.persistLockHeldV2 = held;
        return release;
      }
      const current = readPersistLock(lockPath);
      if (current) {
        const classification = classifyPersistLock(current, staleMs);
        lastReason = classification.reason;
        check?.();
        if (
          classification.state === 'dead' &&
          (!canSteal || canSteal(classification, current)) &&
          removeVerifiedDeadPersistLock(
            lockPath,
            current,
            staleMs,
            owner.persistLockEventsV2,
            canSteal,
          )
        ) {
          continue;
        }
      }
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new PersistLockError(
        'ENGRAM_PERSIST_LOCK_TIMEOUT',
        `Timed out waiting for Engram storage lock: ${lockPath} (${lastReason})`,
        lastReason,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    check?.();
  }
}

/** Called immediately before replacing the graph file: the lock must still be ours and no intent may be pending. */
export function assertPersistLockOwned(owner: PersistLockOwner, targetPath: string): void {
  const held = owner.persistLockHeldV2;
  if (!held || held.persistPath !== targetPath) return;
  const current = readPersistLock(held.lockPath);
  if (!current || current.ino !== held.ino || current.text.split('\n')[0] !== held.token) {
    throw new PersistLockError(
      'ENGRAM_PERSIST_LOCK_LOST',
      `Engram storage lock was lost before write: ${held.lockPath}`,
      'lock_lost',
    );
  }
  if (lifecycleIntentPending(held.persistPath)) throw lifecycleIntentError(held.persistPath);
}
