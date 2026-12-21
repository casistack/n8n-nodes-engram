/**
 * Capability preflight for the opt-in deferred memory mode. It runs only when that mode is selected, at activation
 * and before admission; the default path never calls it and gains no platform, Python or hardware requirement.
 *
 * `runDeferredPreflight` never admits, never writes a journal row and never falls back. The caller admits only when
 * `ok` is true; otherwise it refuses with the reasons and returns no capture acknowledgement. Every subprocess and
 * wait is bounded by one deadline (at most 10 s).
 *
 * Checks, in order:
 *   platform          Linux with /proc
 *   backend           embedded only
 *   lifecycleIntent   no unresolved lifecycle intent (a crashed quarantine/restore must be recovered first)
 *   mixedVersionLock  no lock without full owner identity (written by an earlier release that ignores intents)
 *   python            configured absolute interpreter, >= 3.9, os.pidfd_open, signal.pidfd_send_signal, /proc
 *   paths             absolute normalized store path, writable directory, no symlinked graph or journal,
 *                     journal absent or of a known format (read-only probe)
 *   canary            a real child spawned by a relay worker thread, ended only by the identity-verified pidfd
 *                     reaper with a bounded wait; the relay must observe the exit and /proc must not show it alive.
 * Probes are skipped while a lifecycle intent is pending: a read-only SQLite open recreates -wal/-shm files and
 * would turn a recoverable rollback into a conflict.
 */
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { DEFERRED_SIDECAR_SUFFIX } from '../storage/DeferredSidecarGuard';
import { isIdentifiedPersistLockText, lifecycleIntentPending } from '../storage/PersistLockV2';
import {
  assertDeferredPythonUnchanged,
  DEFERRED_CHILD_ENV,
  DeferredMemoryUnavailableError,
  isUsableConfiguredPythonPath,
  MIN_PYTHON,
  mintVerifiedDeferredPython,
  parseToolJson,
  runToolSyncUnverified,
  SESSION_REAPER,
  SIDECAR_TOOL,
  type VerifiedDeferredPython,
} from './DeferredPython';

export const DEFERRED_PREFLIGHT_MAX_MS = 10000;

export interface DeferredPreflightOptions {
  backend: string;
  persistPath: string | undefined;
  pythonPath: string | undefined;
  timeoutMs?: number;
}

export interface DeferredPreflightCheck {
  ok: boolean;
  reason?: string;
  [key: string]: unknown;
}

export interface DeferredPreflightResult {
  readonly ok: boolean;
  readonly admitted: false;
  readonly reasons: readonly string[];
  readonly checks: Readonly<Record<string, DeferredPreflightCheck>>;
  readonly python?: VerifiedDeferredPython;
}

const PID = 0;
const STATE = 1;
const READY = 2;
const EXITED = 3;
const DEAD = 4;
const GEN = 5;
const SPAWNED = 1;
const SPAWN_FAILED = 2;

// Relay thread: the same topology the journal session uses (the child is owned by a worker thread).
const RELAY = `
const { workerData } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { sab, python, args, env } = workerData;
const s = new Int32Array(sab, 0, 8), st = new BigInt64Array(sab, 32, 1);
const bump = () => { Atomics.add(s, ${GEN}, 1); Atomics.notify(s, ${GEN}); };
process.on('exit', () => { Atomics.store(s, ${DEAD}, 1); bump(); });
let child;
try { child = spawn(python, args, { stdio: ['pipe', 'pipe', 'ignore'], env }); } catch { Atomics.store(s, ${STATE}, ${SPAWN_FAILED}); bump(); process.exit(0); }
child.on('error', () => { Atomics.store(s, ${STATE}, ${SPAWN_FAILED}); bump(); });
if (child.pid) {
  let t = -1n;
  try { const x = fs.readFileSync('/proc/' + child.pid + '/stat', 'latin1'); const f = x.slice(x.lastIndexOf(')') + 2).split(' '); if (/^[0-9]+$/.test(f[19])) t = BigInt(f[19]); } catch {}
  Atomics.store(st, 0, t); Atomics.store(s, ${PID}, child.pid); Atomics.store(s, ${STATE}, ${SPAWNED}); bump();
}
let buf = '';
child.stdout.on('data', (d) => { buf += d; if (buf.length > 4096) buf = buf.slice(0, 4096);
  const nl = buf.indexOf('\\n'); if (nl >= 0) { try { const m = JSON.parse(buf.slice(0, nl)); if (m && m.ready === true && m.pid === child.pid && m.nonce === workerData.nonce) Atomics.store(s, ${READY}, 1); } catch {} bump(); } });
child.on('exit', () => { Atomics.store(s, ${EXITED}, 1); bump(); try { child.stdin.destroy(); } catch {} });
`;

const deadlineLeft = (until: number): number => Math.max(1, Math.floor(until - performance.now()));

function checkPlatform(): DeferredPreflightCheck {
  return process.platform === 'linux' && fs.existsSync('/proc/self/stat')
    ? { ok: true }
    : { ok: false, reason: 'platform_unsupported' };
}

function checkLockFormat(persistPath: string | undefined): DeferredPreflightCheck {
  if (typeof persistPath !== 'string') return { ok: true };
  let text: string;
  try {
    text = fs.readFileSync(`${persistPath}.lock`, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { ok: true }
      : { ok: false, reason: 'lock_unreadable' };
  }
  return isIdentifiedPersistLockText(text)
    ? { ok: true }
    : { ok: false, reason: 'legacy_lock_present' };
}

function checkPython(
  pythonPath: string | undefined,
  until: number,
): { check: DeferredPreflightCheck; token?: VerifiedDeferredPython } {
  if (!isUsableConfiguredPythonPath(pythonPath))
    return { check: { ok: false, reason: 'python_path_invalid' } };
  let realPath: string;
  let stat: fs.Stats;
  try {
    fs.accessSync(pythonPath, fs.constants.X_OK);
    realPath = fs.realpathSync(pythonPath);
    stat = fs.statSync(realPath);
    if (!stat.isFile()) return { check: { ok: false, reason: 'python_missing' } };
  } catch {
    return { check: { ok: false, reason: 'python_missing' } };
  }
  const run = runToolSyncUnverified(pythonPath, ['caps'], deadlineLeft(until));
  const caps = run.json;
  if (!caps || !Array.isArray(caps.version) || caps.version.length < 3) {
    return { check: { ok: false, reason: run.timedOut ? 'python_timeout' : 'python_unusable' } };
  }
  const version = caps.version.slice(0, 3).map(Number) as [number, number, number];
  const [major, minor] = version;
  if (!(major === MIN_PYTHON[0] && minor >= MIN_PYTHON[1])) {
    return { check: { ok: false, reason: 'python_version_unsupported', version } };
  }
  if (caps.pidfd_open !== true || caps.pidfd_send_signal !== true) {
    return { check: { ok: false, reason: 'pidfd_unsupported', version } };
  }
  if (caps.proc !== true) return { check: { ok: false, reason: 'proc_unavailable', version } };
  // The capability report must describe the same file the token binds: refuse if the interpreter was replaced
  // while the capability probe ran.
  try {
    const after = fs.statSync(fs.realpathSync(pythonPath));
    if (
      fs.realpathSync(pythonPath) !== realPath ||
      after.dev !== stat.dev ||
      after.ino !== stat.ino
    )
      return { check: { ok: false, reason: 'python_changed' } };
  } catch {
    return { check: { ok: false, reason: 'python_changed' } };
  }
  const token = mintVerifiedDeferredPython({
    configuredPath: pythonPath,
    realPath,
    dev: stat.dev,
    ino: stat.ino,
    version,
    sqlite: typeof caps.sqlite === 'string' ? caps.sqlite : '',
  });
  return { check: { ok: true, version, sqlite: token.sqlite }, token };
}

function checkPaths(
  persistPath: string | undefined,
  python: VerifiedDeferredPython,
  until: number,
): DeferredPreflightCheck {
  if (
    typeof persistPath !== 'string' ||
    !path.isAbsolute(persistPath) ||
    persistPath.includes('\0') ||
    path.normalize(persistPath) !== persistPath
  ) {
    return { ok: false, reason: 'store_path_invalid' };
  }
  const dir = path.dirname(persistPath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return { ok: false, reason: 'store_dir_missing' };
  }
  if (!stat.isDirectory()) return { ok: false, reason: 'store_dir_not_directory' };
  const probe = path.join(dir, `.engram-preflight-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const fd = fs.openSync(
      probe,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    try {
      fs.writeSync(fd, 'p');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ok: false, reason: 'store_dir_not_writable' };
  } finally {
    try {
      fs.unlinkSync(probe);
    } catch {
      /* not created */
    }
  }
  const sidecar = persistPath + DEFERRED_SIDECAR_SUFFIX;
  for (const file of [persistPath, sidecar]) {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) return { ok: false, reason: 'store_path_symlink' };
    } catch {
      /* absent */
    }
  }
  if (!fs.existsSync(sidecar)) return { ok: true, sidecar: 'absent' };
  let executable: string;
  try {
    executable = assertDeferredPythonUnchanged(python);
  } catch {
    return { ok: false, reason: 'python_changed' };
  }
  const run = runToolSyncUnverified(executable, ['inspect', sidecar], deadlineLeft(until));
  const inspected = run.json;
  if (!inspected) return { ok: false, reason: 'sidecar_probe_failed' };
  if (inspected.ok !== true) {
    return {
      ok: false,
      reason: typeof inspected.reason === 'string' ? inspected.reason : 'sidecar_probe_failed',
    };
  }
  return { ok: true, sidecar: 'known', format: inspected.format, pending: inspected.pending };
}

function ownChildAlive(pid: number, start: bigint): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (
      Number(fields[1]) === process.pid &&
      fields[19] === String(start) &&
      fields[0] !== 'Z' &&
      fields[0] !== 'X'
    );
  } catch {
    return false;
  }
}

/** Real canary through a relay worker, ended only by the identity-verified pidfd reaper. Always cleans up. */
async function checkCanary(
  python: VerifiedDeferredPython,
  until: number,
): Promise<DeferredPreflightCheck> {
  let executable: string;
  try {
    executable = assertDeferredPythonUnchanged(python);
  } catch {
    return { ok: false, reason: 'python_changed' };
  }
  const sab = new SharedArrayBuffer(48);
  const s = new Int32Array(sab, 0, 8);
  const st = new BigInt64Array(sab, 32, 1);
  Atomics.store(st, 0, BigInt(-1));
  // The reaper accepts only this nonce format (55 characters).
  const nonce = `engram-journal-session-${crypto.randomBytes(16).toString('hex')}`;
  const worker = new Worker(RELAY, {
    eval: true,
    workerData: {
      sab,
      python: executable,
      args: ['-I', '-B', SIDECAR_TOOL, 'canary', nonce],
      env: DEFERRED_CHILD_ENV,
      nonce,
    },
  });
  worker.on('error', () => {
    /* observed through the shared state */
  });
  const wait = async (predicate: () => boolean): Promise<boolean> => {
    while (!predicate()) {
      if (performance.now() >= until) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return true;
  };
  const evidence: Record<string, unknown> = {
    relaySpawned: false,
    ready: false,
    reaper: null,
    relayObservedExit: false,
  };
  try {
    if (!(await wait(() => Atomics.load(s, STATE) !== 0 || Atomics.load(s, DEAD) !== 0))) {
      return { ok: false, reason: 'canary_spawn_timeout', evidence };
    }
    if (Atomics.load(s, STATE) !== SPAWNED)
      return { ok: false, reason: 'canary_spawn_failed', evidence };
    evidence.relaySpawned = true;
    const pid = Atomics.load(s, PID);
    const start = Atomics.load(st, 0);
    if (start < BigInt(0)) return { ok: false, reason: 'canary_start_time_unavailable', evidence };
    evidence.ready = await wait(
      () => Atomics.load(s, READY) === 1 || Atomics.load(s, EXITED) === 1,
    );
    if (!evidence.ready || Atomics.load(s, READY) !== 1)
      return { ok: false, reason: 'canary_relay_failed', evidence };
    // Re-checked immediately before this spawn: the canary wait above is a window in which the configured
    // interpreter could have been replaced. A refusal ends the canary through the relay (finally below).
    let reaperExecutable: string;
    try {
      reaperExecutable = assertDeferredPythonUnchanged(python);
    } catch {
      return { ok: false, reason: 'python_changed', evidence };
    }
    const reaper = spawnSync(
      reaperExecutable,
      ['-I', '-B', SESSION_REAPER, String(process.pid), nonce, String(pid), String(start)],
      {
        env: DEFERRED_CHILD_ENV,
        encoding: 'utf8',
        timeout: deadlineLeft(until),
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 65536,
      },
    );
    const report =
      !reaper.error && reaper.status === 0 && reaper.signal === null
        ? parseToolJson(reaper.stdout)
        : null;
    evidence.reaper = report ?? {
      status: reaper.status,
      error: (reaper.error as NodeJS.ErrnoException | undefined)?.code ?? null,
    };
    if (!report || report.confirmed !== true || report.killed !== 1 || report.waited !== 1) {
      return {
        ok: false,
        reason: reaper.status === 3 ? 'pidfd_unsupported' : 'reaper_failed',
        evidence,
      };
    }
    evidence.relayObservedExit = await wait(() => Atomics.load(s, EXITED) === 1);
    if (!evidence.relayObservedExit) return { ok: false, reason: 'canary_not_reaped', evidence };
    if (ownChildAlive(pid, start)) return { ok: false, reason: 'canary_survived', evidence };
    return { ok: true, evidence };
  } finally {
    // A still-live canary is ended through the relay's own handle (never a bare PID): terminating the relay closes
    // the canary's stdin and it exits on EOF.
    await worker.terminate().catch(() => undefined);
  }
}

/**
 * Verifies only the configured interpreter (no store probe, no canary). Lifecycle export, check and quarantine use
 * it so an operator can still export a store whose admission preflight refuses (for example a pending legacy lock).
 */
export function verifyDeferredPython(
  pythonPath: string | undefined,
  timeoutMs = DEFERRED_PREFLIGHT_MAX_MS,
): VerifiedDeferredPython {
  if (process.platform !== 'linux')
    throw new DeferredMemoryUnavailableError(['platform_unsupported']);
  const result = checkPython(
    pythonPath,
    performance.now() + Math.min(DEFERRED_PREFLIGHT_MAX_MS, timeoutMs),
  );
  if (!result.token)
    throw new DeferredMemoryUnavailableError(
      [result.check.reason ?? 'python_unusable'],
      result.check,
    );
  return result.token;
}

/** Checks that need no subprocess. Also run on every admission, including when a positive preflight is cached. */
export function runDeferredStaticChecks(
  options: Pick<DeferredPreflightOptions, 'backend' | 'persistPath'>,
): {
  checks: Record<string, DeferredPreflightCheck>;
  reasons: string[];
} {
  const checks: Record<string, DeferredPreflightCheck> = {};
  const reasons: string[] = [];
  const record = (key: string, check: DeferredPreflightCheck): void => {
    checks[key] = check;
    if (!check.ok && check.reason) reasons.push(check.reason);
  };
  record('platform', checkPlatform());
  record(
    'backend',
    options.backend === 'embedded' ? { ok: true } : { ok: false, reason: 'backend_unsupported' },
  );
  record(
    'lifecycleIntent',
    typeof options.persistPath === 'string' && lifecycleIntentPending(options.persistPath)
      ? { ok: false, reason: 'lifecycle_intent_pending' }
      : { ok: true },
  );
  record('mixedVersionLock', checkLockFormat(options.persistPath));
  return { checks, reasons };
}

export async function runDeferredPreflight(
  options: DeferredPreflightOptions,
): Promise<DeferredPreflightResult> {
  const budget =
    Number.isFinite(options.timeoutMs) && (options.timeoutMs as number) > 0
      ? Math.min(DEFERRED_PREFLIGHT_MAX_MS, options.timeoutMs as number)
      : DEFERRED_PREFLIGHT_MAX_MS;
  const until = performance.now() + budget;
  const { checks, reasons } = runDeferredStaticChecks(options);
  const record = (key: string, check: DeferredPreflightCheck): boolean => {
    checks[key] = check;
    if (!check.ok && check.reason) reasons.push(check.reason);
    return check.ok;
  };
  // Nothing is spawned on an unsupported platform or backend.
  let token: VerifiedDeferredPython | undefined;
  if (checks.platform.ok && checks.backend.ok) {
    const python = checkPython(options.pythonPath, until);
    record('python', python.check);
    token = python.token;
    if (token && checks.lifecycleIntent.ok) {
      record('paths', checkPaths(options.persistPath, token, until));
      record('canary', await checkCanary(token, until));
    }
  }
  const ok = reasons.length === 0 && token !== undefined;
  return Object.freeze({
    ok,
    admitted: false as const,
    reasons: Object.freeze([...reasons]),
    checks: Object.freeze(checks),
    ...(ok ? { python: token } : {}),
  });
}
