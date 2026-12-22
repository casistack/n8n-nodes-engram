import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { embeddedAutomaticCaptureStoreHash } from '../storage/AutomaticCaptureStore';
import { GraphologyStorage } from '../storage/GraphologyStorage';
import { DEFERRED_SIDECAR_SUFFIX } from '../storage/DeferredSidecarGuard';
import {
  assertDeferredPythonUnchanged,
  DEFERRED_CHILD_ENV,
  DEFERRED_PYTHON_DIR,
  type VerifiedDeferredPython,
} from './DeferredPython';
import { isJournalSession } from './JournalSession';

/**
 * Opaque one-use deferred READ GRANT registry (TS port of the qualified candidate23 deferred-read-grant.js).
 *
 * ISSUE runs the fixed backend journal gate (producer host, fresh current policy, invocation ownership, request/body
 * integrity) for an authority the caller verified on the owner's checked snapshot, binds the journal file to the actual
 * storage owner and its store identity, and returns an empty frozen null-prototype object whose only meaning is its
 * identity in a private WeakMap. CONSUME deletes the entry first (one use), then rechecks owner, store identity,
 * deadline/cancel, current policy and re-runs the same fixed gate. Copied, forged, reused or foreign-owner grants have
 * no entry or fail the rechecks. Every subprocess uses the verified configured interpreter, re-checked before spawn.
 */
export const DEFERRED_MEMORY_COMMAND = path.join(DEFERRED_PYTHON_DIR, 'deferred-memory-command.py');
const ORDINARY_CAP = 1048576;
const BATCH_SELECTOR = 'ENGRAM-LAB-FINISH-BATCH-V1\n';
const BATCH_CAP = 5177344;
export const COMMAND_LIMITS = Object.freeze({ ORDINARY_CAP, BATCH_SELECTOR, BATCH_CAP });
const AUTH_KEYS = [
  'store',
  'namespace',
  'issuer',
  'actor',
  'bindingId',
  'revision',
  'subjectId',
  'fingerprint',
] as const;
const HOST_KEYS = ['workflow', 'execution', 'instance'] as const;
const REQUEST_KEYS = [
  'authority',
  'event',
  'invocation',
  'digest',
  'host',
  'policy',
  'deadline',
  'signal',
] as const;
const SEQUENCES = Object.freeze(['start,read', 'read,history']);
const SEQUENCE_COMMON = [
  'filename',
  'authority',
  'event',
  'invocation',
  'digest',
  'host',
  'policy',
];

export interface DeferredAuthority {
  readonly store: string;
  readonly namespace: string;
  readonly issuer: string;
  readonly actor: string;
  readonly bindingId: string;
  readonly revision: number;
  readonly subjectId: string;
  readonly fingerprint: string;
}
export interface DeferredHost {
  readonly workflow: string;
  readonly execution: string;
  readonly instance: string;
}
export interface DeferredGrantRequest {
  readonly authority: DeferredAuthority;
  readonly event: string;
  readonly invocation: string;
  readonly digest: string;
  readonly host: DeferredHost;
  readonly policy: string;
  readonly deadline: number;
  readonly signal: { readonly aborted: boolean };
}
export type DeferredReadGrant = Readonly<Record<string, never>>;

interface GrantEntry {
  readonly owner: GraphologyStorage;
  readonly python: VerifiedDeferredPython;
  readonly journal: string;
  readonly authority: DeferredAuthority;
  readonly host: DeferredHost;
  readonly event: string;
  readonly invocation: string;
  readonly digest: string;
  readonly policyDigest: string;
  readonly deadline: number;
  readonly signal: { readonly aborted: boolean };
  readonly sequence: number;
}

export interface JournalCommandError extends Error {
  journalStep?: number | null;
  grantUnknown?: boolean;
}

const registry = new WeakMap<object, GrantEntry>();
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const fail = (message: string): JournalCommandError => new Error(message);
const isObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Spawn the fixed command with the verified interpreter (re-checked first). */
function spawnCommand(
  python: VerifiedDeferredPython,
  input: string,
  timeoutMs: number,
  maxBuffer: number,
): ReturnType<typeof spawnSync> & { stdout: string } {
  const executable = assertDeferredPythonUnchanged(python);
  return spawnSync(executable, ['-B', DEFERRED_MEMORY_COMMAND], {
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    env: DEFERRED_CHILD_ENV,
  }) as ReturnType<typeof spawnSync> & { stdout: string };
}

/** Ordinary bound operation (1 MiB cap); only 'finish_batch' goes behind the fixed selector with BATCH_CAP. */
export function journalCommand(
  python: VerifiedDeferredPython,
  payload: Record<string, unknown>,
  timeoutMs: number,
): unknown {
  const body = JSON.stringify(payload);
  const batch = payload?.operation === 'finish_batch';
  if (Buffer.byteLength(body) > (batch ? BATCH_CAP : ORDINARY_CAP))
    throw fail('deferred journal rejected');
  const result = spawnCommand(python, batch ? BATCH_SELECTOR + body : body, timeoutMs, 4194304);
  if (result.error || result.status !== 0) throw fail('deferred journal rejected');
  const parsed = JSON.parse(result.stdout) as { ok?: unknown; result?: unknown };
  if (parsed.ok !== true) throw fail('deferred journal unconfirmed');
  return parsed.result;
}

/**
 * ONE subprocess for a fixed whitelisted pair of bound operations under the same graph lock and identity. Failure
 * carries journalStep = index of the first failed step, or null when unobservable.
 */
export function journalCommandSequence(
  python: VerifiedDeferredPython,
  common: Record<string, unknown>,
  steps: ReadonlyArray<Record<string, unknown>>,
  timeoutMs: number,
): unknown[] {
  if (!Array.isArray(steps) || !SEQUENCES.includes(steps.map((step) => step?.operation).join(',')))
    throw fail('deferred journal rejected');
  if (!isObj(common) || Object.keys(common).join(',') !== SEQUENCE_COMMON.join(','))
    throw fail('deferred journal rejected');
  const body = JSON.stringify({ operation: 'sequence', ...common, steps });
  if (Buffer.byteLength(body) > ORDINARY_CAP) throw fail('deferred journal rejected');
  const result = spawnCommand(python, body, timeoutMs, 4194304 * steps.length);
  let parsed: unknown = null;
  if (!result.error && typeof result.stdout === 'string') {
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = null;
    }
  }
  if (!result.error && result.status === 0) {
    if (
      isObj(parsed) &&
      parsed.ok === true &&
      isObj(parsed.result) &&
      Object.keys(parsed).length === 2 &&
      Object.keys(parsed.result).length === 1 &&
      Array.isArray(parsed.result.steps) &&
      parsed.result.steps.length === steps.length
    )
      return parsed.result.steps as unknown[];
    const error = fail('deferred journal unconfirmed');
    error.journalStep = null;
    throw error;
  }
  const step =
    !result.error &&
    result.status === 1 &&
    isObj(parsed) &&
    parsed.ok === false &&
    Object.keys(parsed).length === 2 &&
    Number.isSafeInteger(parsed.failedStep) &&
    (parsed.failedStep as number) >= 0 &&
    (parsed.failedStep as number) < steps.length
      ? (parsed.failedStep as number)
      : null;
  const error = fail('deferred journal rejected');
  error.journalStep = step;
  throw error;
}

function plain<K extends string>(
  value: unknown,
  keys: readonly K[],
): Readonly<Record<K, unknown>> | null {
  if (!isObj(value)) return null;
  const own = Object.keys(value);
  if (
    own.length !== keys.length ||
    !keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  )
    return null;
  const out = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return null;
    out[key] = descriptor.value;
  }
  return Object.freeze(out);
}
const str = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= max;

function checkAuthority(value: unknown): DeferredAuthority | null {
  const x = plain(value, AUTH_KEYS);
  if (
    !x ||
    typeof x.store !== 'string' ||
    !/^[0-9a-f]{64}$/.test(x.store) ||
    !Number.isSafeInteger(x.revision) ||
    (x.revision as number) < 1
  )
    return null;
  for (const key of [
    'namespace',
    'issuer',
    'actor',
    'bindingId',
    'subjectId',
    'fingerprint',
  ] as const)
    if (!str(x[key], 512)) return null;
  return x as unknown as DeferredAuthority;
}

const OWNER_METHODS = [
  'getNativeAutomaticCaptureStoreIdentityV4',
  'readOwnedSnapshotV4',
  'readCompositionalRetrievalSnapshotV3',
  'readUnchangedSnapshotV1',
];

/** The persist path of a genuine embedded owner (private field in TS; read as the qualified runtime did). */
export function deferredOwnerPersistPath(owner: GraphologyStorage): unknown {
  return (owner as unknown as { persistPath?: unknown }).persistPath;
}

/**
 * Owner = a genuine embedded GraphologyStorage (exact prototype, no own overrides of the read/identity methods) whose
 * store identity, recomputed independently from its persist path, equals the reported one. Residual: in-process code
 * able to construct objects on this prototype is outside this threat model (it could call the journal directly).
 */
export function deferredOwnerStore(owner: unknown): string {
  if (
    !(owner instanceof GraphologyStorage) ||
    Object.getPrototypeOf(owner) !== GraphologyStorage.prototype ||
    OWNER_METHODS.some((method) => Object.prototype.hasOwnProperty.call(owner, method))
  )
    throw fail('deferred grant owner');
  const persistPath = deferredOwnerPersistPath(owner);
  if (typeof persistPath !== 'string' || !path.isAbsolute(persistPath))
    throw fail('deferred grant owner');
  const store = owner.getNativeAutomaticCaptureStoreIdentityV4();
  if (typeof store !== 'string' || store !== embeddedAutomaticCaptureStoreHash(persistPath))
    throw fail('deferred grant owner');
  return store;
}

const journalOf = (owner: GraphologyStorage): string =>
  (deferredOwnerPersistPath(owner) as string) + DEFERRED_SIDECAR_SUFFIX;

function remaining(deadline: number): number {
  const ms = Math.floor(deadline - performance.now());
  if (!(ms > 0)) throw fail('deferred grant expired');
  return Math.min(5000, ms);
}

const gateCommon = (entry: GrantEntry, policy: string) => ({
  filename: entry.journal,
  authority: { ...entry.authority },
  event: entry.event,
  invocation: entry.invocation,
  digest: entry.digest,
  host: { ...entry.host },
  policy,
});

function gate(entry: GrantEntry, policy: string): { sequence: number } {
  const result = journalCommand(
    entry.python,
    { operation: 'read', ...gateCommon(entry, policy) },
    remaining(entry.deadline),
  ) as { sequence?: unknown } | null;
  if (!result || !Number.isSafeInteger(result.sequence) || (result.sequence as number) < 1)
    throw fail('deferred journal unconfirmed');
  return result as { sequence: number };
}

function checkedRequest(
  owner: unknown,
  request: unknown,
): {
  q: Readonly<Record<(typeof REQUEST_KEYS)[number], unknown>>;
  authority: DeferredAuthority;
  host: DeferredHost;
} {
  const q = plain(request, REQUEST_KEYS);
  if (!q) throw fail('deferred grant request');
  const authority = checkAuthority(q.authority);
  const host = plain(q.host, HOST_KEYS);
  const signal = q.signal as { aborted?: unknown } | null;
  if (
    !authority ||
    !host ||
    !HOST_KEYS.every((key) => str(host[key], 512)) ||
    !str(q.event, 512) ||
    typeof q.invocation !== 'string' ||
    !/^[0-9a-f]{64}$/.test(q.invocation) ||
    typeof q.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(q.digest) ||
    !str(q.policy, 256) ||
    !Number.isFinite(q.deadline) ||
    !signal ||
    typeof signal.aborted !== 'boolean'
  )
    throw fail('deferred grant request');
  if (signal.aborted) throw fail('deferred grant cancelled');
  if (deferredOwnerStore(owner) !== authority.store) throw fail('deferred grant owner');
  return { q, authority, host: host as unknown as DeferredHost };
}

function newEntry(
  owner: GraphologyStorage,
  python: VerifiedDeferredPython,
  checked: ReturnType<typeof checkedRequest>,
): GrantEntry {
  const { q, authority, host } = checked;
  return {
    owner,
    python,
    journal: journalOf(owner),
    authority,
    host,
    event: q.event as string,
    invocation: q.invocation as string,
    digest: q.digest as string,
    policyDigest: sha(q.policy as string),
    deadline: q.deadline as number,
    signal: q.signal as { aborted: boolean },
    sequence: 0,
  };
}

function register(entry: GrantEntry, sequence: number): DeferredReadGrant {
  if (entry.signal.aborted) throw fail('deferred grant cancelled');
  const grant = Object.freeze(Object.create(null) as DeferredReadGrant);
  registry.set(grant, Object.freeze({ ...entry, sequence }));
  return grant;
}

/** Issue after verifying `authority` on the owner's checked snapshot (caller holds the graph lock). */
export function issueDeferredReadGrantWithGateV1(
  python: VerifiedDeferredPython,
  owner: GraphologyStorage,
  request: DeferredGrantRequest,
): { readonly grant: DeferredReadGrant; readonly gate: { sequence: number } } {
  const entry = newEntry(owner, python, checkedRequest(owner, request));
  const gated = gate(entry, request.policy);
  return Object.freeze({ grant: register(entry, gated.sequence), gate: gated });
}

export function issueDeferredReadGrantV1(
  python: VerifiedDeferredPython,
  owner: GraphologyStorage,
  request: DeferredGrantRequest,
): DeferredReadGrant {
  return issueDeferredReadGrantWithGateV1(python, owner, request).grant;
}

/** The gate 'read' and the memory's 'history' as ONE fixed 'read,history' sequence (unchanged error mapping). */
export function issueDeferredReadGrantWithHistoryV1(
  python: VerifiedDeferredPython,
  owner: GraphologyStorage,
  request: DeferredGrantRequest,
  history: { readonly limit: number },
): {
  readonly grant: DeferredReadGrant;
  readonly gate: { sequence: number };
  readonly history: unknown;
} {
  const checked = checkedRequest(owner, request);
  const hq = plain(history, ['limit']);
  if (!hq) throw fail('deferred grant request');
  const entry = newEntry(owner, python, checked);
  const ms = Math.floor(entry.deadline - performance.now());
  if (!(ms > 0)) throw fail('deferred grant expired');
  let gated: { sequence?: unknown } | null;
  let rows: unknown;
  try {
    [gated, rows] = journalCommandSequence(
      python,
      gateCommon(entry, request.policy),
      [{ operation: 'read' }, { operation: 'history', limit: hq.limit }],
      Math.min(10000, ms),
    ) as [{ sequence?: unknown } | null, unknown];
  } catch (error) {
    throw fail(
      (error as Error).message === 'deferred journal unconfirmed'
        ? 'deferred journal unconfirmed'
        : 'deferred journal rejected',
    );
  }
  if (!gated || !Number.isSafeInteger(gated.sequence) || (gated.sequence as number) < 1)
    throw fail('deferred journal unconfirmed');
  return Object.freeze({
    grant: register(entry, gated.sequence as number),
    gate: gated as { sequence: number },
    history: rows,
  });
}

function sessionChain(
  session: unknown,
  common: Record<string, unknown>,
  steps: ReadonlyArray<Record<string, unknown>>,
  deadline: number,
): unknown[] {
  if (!isJournalSession(session)) throw fail('deferred journal rejected');
  return session.runChain(common, steps, deadline);
}

/** Same issue contract, executed through the caller's killable per-hold journal session. */
export function issueDeferredReadGrantWithHistorySessionV1(
  python: VerifiedDeferredPython,
  owner: GraphologyStorage,
  request: DeferredGrantRequest,
  history: { readonly limit: number },
  session: unknown,
): {
  readonly grant: DeferredReadGrant;
  readonly gate: { sequence: number };
  readonly history: unknown;
} {
  const checked = checkedRequest(owner, request);
  const hq = plain(history, ['limit']);
  if (!hq) throw fail('deferred grant request');
  const entry = newEntry(owner, python, checked);
  const ms = Math.floor(entry.deadline - performance.now());
  if (!(ms > 0)) throw fail('deferred grant expired');
  let gated: { sequence?: unknown } | null;
  let rows: unknown;
  try {
    [gated, rows] = sessionChain(
      session,
      gateCommon(entry, request.policy),
      [{ operation: 'read' }, { operation: 'history', limit: hq.limit }],
      entry.deadline,
    ) as [{ sequence?: unknown } | null, unknown];
  } catch {
    throw fail('deferred journal rejected');
  }
  if (!gated || !Number.isSafeInteger(gated.sequence) || (gated.sequence as number) < 1)
    throw fail('deferred journal unconfirmed');
  return Object.freeze({
    grant: register(entry, gated.sequence as number),
    gate: gated as { sequence: number },
    history: rows,
  });
}

function gateSession(entry: GrantEntry, policy: string, session: unknown): { sequence: number } {
  remaining(entry.deadline);
  let result: { sequence?: unknown } | null;
  try {
    [result] = sessionChain(
      session,
      gateCommon(entry, policy),
      [{ operation: 'read' }],
      entry.deadline,
    ) as [{ sequence?: unknown } | null];
  } catch (error) {
    if ((error as Error)?.message === 'deferred grant expired') throw error;
    throw fail('deferred journal rejected');
  }
  if (!result || !Number.isSafeInteger(result.sequence) || (result.sequence as number) < 1)
    throw fail('deferred journal unconfirmed');
  return result as { sequence: number };
}

function take(grant: unknown): GrantEntry {
  const entry =
    grant !== null && (typeof grant === 'object' || typeof grant === 'function')
      ? registry.get(grant as object)
      : undefined;
  if (!entry) {
    const error = fail('deferred grant unknown');
    error.grantUnknown = true;
    throw error;
  }
  registry.delete(grant as object); // consumed before any recheck: never succeeds later
  return entry;
}

function recheck(entry: GrantEntry, owner: unknown, currentPolicy: unknown): string {
  if (entry.owner !== owner) throw fail('deferred grant owner');
  if (
    deferredOwnerStore(owner) !== entry.authority.store ||
    journalOf(owner as GraphologyStorage) !== entry.journal
  )
    throw fail('deferred grant owner');
  if (entry.signal.aborted) throw fail('deferred grant cancelled');
  if (typeof currentPolicy !== 'string' || sha(currentPolicy) !== entry.policyDigest)
    throw fail('deferred grant policy');
  return currentPolicy;
}

export interface ConsumedDeferredGrant {
  readonly authority: DeferredAuthority;
  readonly sequence: number;
  readonly deadline: number;
}

/** One-use consume + recheck (order: delete, owner, store+journal, cancel, policy, gate, sequence). */
export function consumeDeferredReadGrantV1(
  owner: unknown,
  grant: unknown,
  currentPolicy: unknown,
): ConsumedDeferredGrant {
  const entry = take(grant);
  const policy = recheck(entry, owner, currentPolicy);
  if (gate(entry, policy).sequence !== entry.sequence) throw fail('deferred grant sequence');
  return Object.freeze({
    authority: entry.authority,
    sequence: entry.sequence,
    deadline: entry.deadline,
  });
}

export function consumeDeferredReadGrantSessionV1(
  owner: unknown,
  grant: unknown,
  currentPolicy: unknown,
  session: unknown,
): ConsumedDeferredGrant {
  const entry = take(grant);
  const policy = recheck(entry, owner, currentPolicy);
  if (gateSession(entry, policy, session).sequence !== entry.sequence)
    throw fail('deferred grant sequence');
  return Object.freeze({
    authority: entry.authority,
    sequence: entry.sequence,
    deadline: entry.deadline,
  });
}
