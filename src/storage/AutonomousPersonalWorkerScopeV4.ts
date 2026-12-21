import { AsyncLocalStorage } from 'node:async_hooks';
import type { AutonomousPersonalRetryableProviderReasonV4 } from '../schemas/AutonomousPersonalResumeV4.schema';

/**
 * Deferred-worker scope for the V4 human capture (private, in-process, owner-bound).
 *
 * Outside a scope every V4 path is unchanged (synchronous default, no resume, no retryable data).
 * Inside a scope opened by the fixed deferred worker:
 *  - a one-use RESUME GRANT names the exact stored operation the worker verified under the graph
 *    lock and journal fence. It is only a request to try: the begin transaction independently
 *    re-verifies binding/policy/source/hashes/expired lease and mints a new generation and token;
 *  - a retryable provider outcome on a non-final attempt is recorded here as DATA instead of being
 *    sealed as a terminal receipt, and the operation stays leased until its lease expires.
 */
export interface AutonomousPersonalResumeGrantV4 {
  readonly storeHash: string;
  readonly namespace: string;
  readonly issuer: string;
  readonly actorReference: string;
  readonly turn: string;
  readonly operationId: string;
  readonly sourceId: string;
  readonly beginCallHash: string;
  readonly sourceHash: string;
  readonly descriptorHash: string;
  /** Generation of the stored expired lease the worker observed (the resume writes +1). */
  readonly observedGeneration: number;
}

export interface AutonomousPersonalWorkerScopeOutcomeV4 {
  readonly claim: {
    readonly claimKind: 'initial' | 'resume';
    readonly generation: number;
    readonly operationId: string;
    readonly sourceId: string;
  } | null;
  readonly retryable: {
    readonly reason: AutonomousPersonalRetryableProviderReasonV4;
    readonly generation: number;
    readonly operationId: string;
  } | null;
}

interface ScopeRecord {
  readonly owner: object;
  readonly grant: AutonomousPersonalResumeGrantV4 | null;
  grantUsed: boolean;
  claim: AutonomousPersonalWorkerScopeOutcomeV4['claim'];
  retryable: AutonomousPersonalWorkerScopeOutcomeV4['retryable'];
}

declare const workerScopeBrand: unique symbol;
export type PrivateAutonomousPersonalWorkerScopeV4 = object & {
  readonly [workerScopeBrand]: 'worker_scope';
};

const records = new WeakMap<object, ScopeRecord>();
const active = new AsyncLocalStorage<object>();

const STRING_KEYS = [
  'storeHash',
  'namespace',
  'issuer',
  'actorReference',
  'turn',
  'operationId',
  'sourceId',
  'beginCallHash',
  'sourceHash',
  'descriptorHash',
] as const;

function ownedGrant(grant: AutonomousPersonalResumeGrantV4): AutonomousPersonalResumeGrantV4 {
  const copy: Record<string, unknown> = {};
  for (const key of STRING_KEYS) {
    const value = (grant as unknown as Record<string, unknown>)[key];
    if (typeof value !== 'string' || value.length === 0 || value.length > 512)
      throw new Error('worker resume grant invalid');
    copy[key] = value;
  }
  if (
    !Number.isInteger(grant.observedGeneration) ||
    grant.observedGeneration < 1 ||
    grant.observedGeneration > 2_147_483_647
  )
    throw new Error('worker resume grant invalid');
  copy.observedGeneration = grant.observedGeneration;
  return Object.freeze(copy) as unknown as AutonomousPersonalResumeGrantV4;
}

/** Opens one worker scope for `owner`; `grant` is null for an initial attempt. */
export function createAutonomousPersonalWorkerScopeV4(
  owner: object,
  grant: AutonomousPersonalResumeGrantV4 | null,
): PrivateAutonomousPersonalWorkerScopeV4 {
  if (owner === null || typeof owner !== 'object') throw new Error('worker scope owner invalid');
  const key = Object.freeze(Object.create(null)) as PrivateAutonomousPersonalWorkerScopeV4;
  records.set(key, {
    owner,
    grant: grant === null ? null : ownedGrant(grant),
    grantUsed: false,
    claim: null,
    retryable: null,
  });
  return key;
}

export function runInAutonomousPersonalWorkerScopeV4<T>(
  scope: PrivateAutonomousPersonalWorkerScopeV4,
  fn: () => T,
): T {
  if (!records.has(scope)) throw new Error('worker scope invalid');
  return active.run(scope, fn);
}

function current(owner: object): ScopeRecord | undefined {
  const key = active.getStore();
  if (!key) return undefined;
  const record = records.get(key);
  return record && record.owner === owner ? record : undefined;
}

/** True only inside the fixed worker scope for this exact storage owner. */
export function isAutonomousPersonalWorkerScopeV4(owner: object): boolean {
  return current(owner) !== undefined;
}

/** One-use: the grant is burned on first read whether or not the identity matches. */
export function takeAutonomousPersonalResumeGrantV4(
  owner: object,
  identity: { namespace: string; issuer: string; actorReference: string; turn: string },
): AutonomousPersonalResumeGrantV4 | null {
  const record = current(owner);
  if (!record || !record.grant || record.grantUsed) return null;
  record.grantUsed = true;
  const grant = record.grant;
  if (
    grant.namespace !== identity.namespace ||
    grant.issuer !== identity.issuer ||
    grant.actorReference !== identity.actorReference ||
    grant.turn !== identity.turn
  )
    return null;
  return grant;
}

export function recordAutonomousPersonalWorkerClaimV4(
  owner: object,
  claim: NonNullable<AutonomousPersonalWorkerScopeOutcomeV4['claim']>,
): void {
  const record = current(owner);
  if (record) record.claim = Object.freeze({ ...claim });
}

export function recordAutonomousPersonalWorkerRetryableV4(
  owner: object,
  retryable: NonNullable<AutonomousPersonalWorkerScopeOutcomeV4['retryable']>,
): boolean {
  const record = current(owner);
  if (!record || record.retryable) return false;
  record.retryable = Object.freeze({ ...retryable });
  return true;
}

export function readAutonomousPersonalWorkerScopeOutcomeV4(
  scope: PrivateAutonomousPersonalWorkerScopeV4,
): AutonomousPersonalWorkerScopeOutcomeV4 {
  const record = records.get(scope);
  if (!record) throw new Error('worker scope invalid');
  return Object.freeze({ claim: record.claim, retryable: record.retryable });
}
