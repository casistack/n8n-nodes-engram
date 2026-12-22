import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MessageChannel, MessagePort, receiveMessageOnPort, Worker } from 'node:worker_threads';
import {
  assertDeferredPythonUnchanged,
  DEFERRED_CHILD_ENV,
  DEFERRED_PYTHON_DIR,
  SESSION_REAPER,
  type VerifiedDeferredPython,
} from './DeferredPython';

/**
 * Killable synchronous journal session for use inside a synchronous graph-lock callback (TS port of the qualified
 * candidate23 journal-session.js; request/step/finish semantics and the launch/abandon state machine are unchanged).
 *
 *   open      before the graph lock: a relay thread spawns ONE Python session (journal-session.py) with the verified
 *             interpreter (re-checked immediately before the relay is created).
 *   runChain  inside the hold, synchronous: one request per step, each bounded by min(5000 ms, remaining deadline); on
 *             overrun the session is terminated and the step is unobservable (journalStep null).
 *   finish    inside the hold: end stdin, wait up to FINISH_GRACE_MS (capped by the deadline) for CLOSED, else terminate.
 *             The hold never returns before termination is confirmed.
 *
 * Launch/abandon (shared Int32 STATE, every transition by Atomics CAS/store):
 *   INIT --relay CAS--> SPAWNING --spawn ok--> SPAWNED (pid + start time published, then STATE)
 *                                --no child--> NOSPAWN
 *                                --threw----> UNCERTAIN (a child may exist; identified by nonce)
 *   INIT --main CAS--> ABANDONED (the relay's CAS then fails and it never spawns).
 * A dead relay is never handled by a bare-PID kill: the identity-verified pidfd reaper confirms termination, and an
 * unsupported or failing reaper fails closed (retry every second, never return unconfirmed). The post-kill wait has no
 * upper bound (as spawnSync after its kill; Linux D state).
 */
export const SESSION_PY = path.join(DEFERRED_PYTHON_DIR, 'journal-session.py');
export const STEP_CAP_MS = 5000;
export const FINISH_GRACE_MS = 1000;
const ORDINARY_CAP = 1048576;
const REPLY_CAP = 4194304;
const REAPER_RETRY_MS = 1000;
const GEN = 0;
const CLOSED = 1;
const PID = 2;
const DEAD = 3;
const STATE = 5;
const EXITED = 6;
const INT_SLOTS = 8;
export const SESSION_STATES = Object.freeze({
  INIT: 0,
  SPAWNING: 1,
  ABANDONED: 2,
  SPAWNED: 3,
  NOSPAWN: 4,
  UNCERTAIN: 5,
});
const { INIT, ABANDONED, SPAWNED, NOSPAWN } = SESSION_STATES;
export const JOURNAL_CHAINS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  resolve: ['resolve'],
  'start,read': ['start', 'read'],
  'read,history': ['read', 'history'],
  read: ['read'],
});
const STEP_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  resolve: ['operation', 'claim'],
  start: ['operation'],
  read: ['operation'],
  history: ['operation', 'limit'],
});
const COMMON = ['filename', 'authority', 'event', 'invocation', 'digest', 'host', 'policy'];
export const JOURNAL_LIMITS = Object.freeze({ ORDINARY_CAP, REPLY_CAP });

/**
 * Relay thread source (port of the qualified journal-session-worker.js). It owns the ChildProcess, so the child is
 * spawned, killed and reaped on this thread's event loop while the main thread blocks in Atomics.wait. The exit
 * publication is registered first; the launch is claimed by CAS INIT->SPAWNING; start time, PID, then STATE=SPAWNED are
 * published before the loop can reap the child; 'exit' (after waitpid) publishes EXITED. Evaluated in a worker so the
 * same bytes run under ts-jest and from the compiled package.
 */
export const JOURNAL_RELAY_SOURCE = `'use strict';
const fs = require('node:fs');
const { workerData } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const { sab, toMain, fromMain, python, args, env, replyCap } = workerData;
const GEN = 0, CLOSED = 1, PID = 2, DEAD = 3, SPAWN_FAILED = 4, STATE = 5, EXITED = 6, INT_SLOTS = 8;
const INIT = 0, SPAWNING = 1, SPAWNED = 3, NOSPAWN = 4, UNCERTAIN = 5;
const s = new Int32Array(sab, 0, INT_SLOTS);
const startTime = new BigInt64Array(sab, INT_SLOTS * 4, 1);
const bump = () => { Atomics.add(s, GEN, 1); Atomics.notify(s, GEN); };
process.on('exit', () => { Atomics.store(s, DEAD, 1); bump(); });
const closePorts = () => { try { fromMain.close(); } catch { /* closed */ } try { toMain.close(); } catch { /* closed */ } };
function readStartTime(pid) {
  try {
    const st = fs.readFileSync('/proc/' + pid + '/stat', 'latin1');
    const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
    return /^[0-9]+$/.test(f[19]) ? BigInt(f[19]) : BigInt(-1);
  } catch { return -1n; }
}
if (Atomics.compareExchange(s, STATE, INIT, SPAWNING) !== INIT) {
  closePorts();
} else {
  let child;
  try { child = spawn(python, args, { stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true }); }
  catch {
    Atomics.store(s, STATE, UNCERTAIN); Atomics.store(s, SPAWN_FAILED, 1); bump();
    closePorts();
    process.exit(0);
  }
  if (child !== undefined) {
    child.on('exit', () => { Atomics.store(s, EXITED, 1); bump(); });
    child.on('close', () => { Atomics.store(s, CLOSED, 1); bump(); closePorts(); });
    child.on('error', () => { if (child.pid === undefined) { Atomics.store(s, SPAWN_FAILED, 1); Atomics.store(s, CLOSED, 1); bump(); closePorts(); } });
    child.stdin.on('error', () => { /* EPIPE after the child died: surfaced through 'close' */ });
    if (child.pid === undefined) {
      Atomics.store(s, STATE, NOSPAWN); bump();
    } else {
      Atomics.store(startTime, 0, readStartTime(child.pid));
      Atomics.store(s, PID, child.pid);
      Atomics.store(s, STATE, SPAWNED); bump();
    }
    let pending = [], size = 0;
    child.stdout.on('data', (chunk) => {
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        pending.push(chunk.subarray(start, i)); size += i - start;
        const line = Buffer.concat(pending, size).toString('utf8');
        pending = []; size = 0; start = i + 1;
        toMain.postMessage(line); bump();
      }
      if (start < chunk.length) { pending.push(chunk.subarray(start)); size += chunk.length - start; }
      if (size > replyCap) child.kill('SIGKILL');
    });
    fromMain.on('message', (m) => {
      if (m && m.kind === 'req' && typeof m.line === 'string') child.stdin.write(m.line + '\\n');
      else if (m && m.kind === 'end') child.stdin.end();
      else child.kill('SIGKILL');
    });
  } else {
    closePorts();
  }
}
`;

export interface JournalStepError extends Error {
  journalStep: number | null;
}

const rejected = (step: number | null, message = 'deferred journal rejected'): JournalStepError => {
  const error = new Error(message) as JournalStepError;
  error.journalStep = step;
  return error;
};
const isObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value: unknown, keys: readonly string[]): boolean =>
  isObj(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export interface JournalSessionOptions {
  readonly python: VerifiedDeferredPython;
  /** Tests only: substitute session script / reaper (fail-closed controls). Production uses the packaged helpers. */
  readonly command?: string;
  readonly reaper?: string;
  readonly relaySource?: string;
}

export type JournalSessionTermination =
  | 'abandoned_before_spawn'
  | 'closed'
  | 'dead_relay_exited'
  | 'dead_relay_no_child'
  | 'dead_relay_reaper';

export class JournalSession {
  readonly #s: Int32Array;
  readonly #start: BigInt64Array;
  readonly #toWorker: MessagePort;
  readonly #fromWorker: MessagePort;
  readonly #python: VerifiedDeferredPython;
  readonly #nonce: string;
  readonly #reaper: string;
  #state: 'open' | 'finishing' | 'closed' = 'open';
  #seq = 0;
  #termination: JournalSessionTermination | null = null;

  constructor(options: JournalSessionOptions) {
    // Throws DeferredMemoryUnavailableError before any thread or process exists if the interpreter changed.
    const executable = assertDeferredPythonUnchanged(options.python);
    this.#python = options.python;
    this.#reaper = options.reaper ?? SESSION_REAPER;
    const command = options.command ?? SESSION_PY;
    const sab = new SharedArrayBuffer(INT_SLOTS * 4 + 8);
    this.#s = new Int32Array(sab, 0, INT_SLOTS);
    this.#start = new BigInt64Array(sab, INT_SLOTS * 4, 1);
    Atomics.store(this.#start, 0, BigInt(-1));
    this.#nonce = `engram-journal-session-${crypto.randomBytes(16).toString('hex')}`;
    const a = new MessageChannel();
    const b = new MessageChannel();
    this.#toWorker = a.port1;
    this.#fromWorker = b.port1;
    const worker = new Worker(options.relaySource ?? JOURNAL_RELAY_SOURCE, {
      eval: true,
      workerData: {
        sab,
        toMain: b.port2,
        fromMain: a.port2,
        python: executable,
        args: ['-B', command, this.#nonce],
        env: { ...DEFERRED_CHILD_ENV },
        replyCap: REPLY_CAP,
      },
      transferList: [b.port2, a.port2],
    });
    worker.unref();
    this.#toWorker.unref();
    this.#fromWorker.unref();
    worker.on('error', () => {
      /* surfaced through STATE / DEAD / the abandon CAS */
    });
  }

  get state(): 'open' | 'finishing' | 'closed' {
    return this.#state;
  }

  /** Brand check: true only for objects constructed by this class (private-field presence, not shape). */
  static isSession(value: unknown): value is JournalSession {
    return value !== null && typeof value === 'object' && #s in value;
  }

  get pid(): number | null {
    const pid = Atomics.load(this.#s, PID);
    return pid > 0 ? pid : null;
  }

  /** Diagnostic only: how termination was confirmed (null while open). */
  get termination(): JournalSessionTermination | null {
    return this.#termination;
  }

  #wait(until: number): { line?: string; gone?: true; timeout?: true } {
    for (;;) {
      const generation = Atomics.load(this.#s, GEN);
      const message = receiveMessageOnPort(this.#fromWorker);
      if (message) return { line: message.message as string };
      if (Atomics.load(this.#s, CLOSED) || Atomics.load(this.#s, DEAD)) {
        const late = receiveMessageOnPort(this.#fromWorker);
        return late ? { line: late.message as string } : { gone: true };
      }
      const left = until - performance.now();
      if (!(left > 0)) return { timeout: true };
      Atomics.wait(this.#s, GEN, generation, Math.min(left, 50));
    }
  }

  #reapDeadRelay(state: number): JournalSessionTermination {
    if (Atomics.load(this.#s, EXITED)) return 'dead_relay_exited';
    if (state === NOSPAWN || state === ABANDONED) return 'dead_relay_no_child';
    const pid = state === SPAWNED ? Atomics.load(this.#s, PID) : -1;
    const start = state === SPAWNED ? Atomics.load(this.#start, 0) : BigInt(-1);
    const args = [
      '-I',
      '-B',
      this.#reaper,
      String(process.pid),
      this.#nonce,
      String(pid > 0 ? pid : -1),
      String(start),
    ];
    for (;;) {
      let executable: string | undefined;
      try {
        executable = assertDeferredPythonUnchanged(this.#python);
      } catch {
        executable = undefined; // fail closed: retry, never return unconfirmed
      }
      if (executable !== undefined) {
        // No timeout: the confirmation wait is unbounded by contract (the reaper blocks on its pidfd until exit).
        const result = spawnSync(executable, args, {
          env: DEFERRED_CHILD_ENV,
          stdio: ['ignore', 'pipe', 'ignore'],
          encoding: 'utf8',
          windowsHide: true,
        });
        if (!result.error && result.status === 0 && result.signal === null) {
          let out: unknown = null;
          try {
            out = JSON.parse(result.stdout);
          } catch {
            out = null;
          }
          if (isObj(out) && out.confirmed === true) return 'dead_relay_reaper';
        }
      }
      sleep(REAPER_RETRY_MS);
    }
  }

  #terminate(): void {
    if (this.#state === 'closed') return;
    if (Atomics.compareExchange(this.#s, STATE, INIT, ABANDONED) === INIT) {
      this.#termination = 'abandoned_before_spawn';
    } else {
      if (!Atomics.load(this.#s, CLOSED)) this.#toWorker.postMessage({ kind: 'kill' });
      for (;;) {
        const generation = Atomics.load(this.#s, GEN);
        if (Atomics.load(this.#s, CLOSED)) {
          this.#termination = 'closed';
          break;
        }
        if (Atomics.load(this.#s, DEAD)) {
          if (Atomics.load(this.#s, CLOSED)) {
            this.#termination = 'closed';
            break;
          }
          this.#termination = this.#reapDeadRelay(Atomics.load(this.#s, STATE));
          break;
        }
        Atomics.wait(this.#s, GEN, generation, 50);
      }
    }
    while (receiveMessageOnPort(this.#fromWorker));
    this.#state = 'closed';
  }

  /**
   * Run ONE whitelisted chain. Returns the per-step results or throws with journalStep = index of the failed step
   * (later steps never ran) or null when unobservable. `deadline` is an absolute performance.now() deadline.
   */
  runChain(
    common: Record<string, unknown>,
    steps: ReadonlyArray<Record<string, unknown>>,
    deadline: number,
  ): unknown[] {
    if (this.#state !== 'open') throw rejected(null);
    const names = Array.isArray(steps)
      ? steps.map((step) => (step as { operation?: unknown })?.operation).join(',')
      : null;
    if (
      names === null ||
      !Object.prototype.hasOwnProperty.call(JOURNAL_CHAINS, names) ||
      !sameKeys(common, COMMON) ||
      !Number.isFinite(deadline)
    )
      throw rejected(null);
    steps.forEach((step, index) => {
      if (!sameKeys(step, STEP_KEYS[JOURNAL_CHAINS[names][index]])) throw rejected(null);
    });
    const results: unknown[] = [];
    for (let index = 0; index < steps.length; index++) {
      const left = Math.floor(deadline - performance.now());
      if (!(left > 0)) {
        if (index === 0) throw rejected(0, 'deferred grant expired');
        this.#terminate();
        throw rejected(null);
      }
      const seq = ++this.#seq;
      const line = JSON.stringify(
        index === 0
          ? { seq, chain: names, index: 0, step: steps[0], common }
          : { seq, chain: names, index, step: steps[index] },
      );
      if (Buffer.byteLength(line) > ORDINARY_CAP) {
        if (index === 0) throw rejected(null);
        this.#terminate();
        throw rejected(null);
      }
      const bound = Math.max(1, Math.min(STEP_CAP_MS, left));
      this.#toWorker.postMessage({ kind: 'req', line });
      const reply = this.#wait(performance.now() + bound);
      if (reply.line === undefined) {
        this.#terminate();
        throw rejected(null);
      }
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(reply.line);
      } catch {
        parsed = null;
      }
      if (
        sameKeys(parsed, ['seq', 'ok', 'result']) &&
        (parsed as { seq: unknown }).seq === seq &&
        (parsed as { ok: unknown }).ok === true
      ) {
        results.push((parsed as { result: unknown }).result);
        continue;
      }
      if (
        sameKeys(parsed, ['seq', 'ok']) &&
        (parsed as { seq: unknown }).seq === seq &&
        (parsed as { ok: unknown }).ok === false
      )
        throw rejected(index);
      this.#terminate();
      throw rejected(null);
    }
    return results;
  }

  /** End the session and confirm termination. Bounded orderly exit (min(1000, remaining)); otherwise terminate. */
  finish(deadline?: number): void {
    if (this.#state === 'closed') return;
    this.#state = 'finishing';
    if (!Atomics.load(this.#s, CLOSED)) this.#toWorker.postMessage({ kind: 'end' });
    const left =
      deadline !== undefined && Number.isFinite(deadline)
        ? Math.floor(deadline - performance.now())
        : FINISH_GRACE_MS;
    const until = performance.now() + Math.max(1, Math.min(FINISH_GRACE_MS, left));
    for (;;) {
      const reply = this.#wait(until);
      if (reply.line !== undefined) continue;
      break;
    }
    this.#terminate();
  }
}

export function openJournalSession(options: JournalSessionOptions): JournalSession {
  return new JournalSession(options);
}

export const isJournalSession = (value: unknown): value is JournalSession =>
  JournalSession.isSession(value);
