import { AsyncLocalStorage } from 'node:async_hooks';
import type { GraphData } from '../schemas';

/**
 * Deferred-memory storage hooks. Nothing here runs unless the opt-in deferred mode uses it; the default path only
 * performs one AsyncLocalStorage lookup before each graph replacement.
 *
 * Snapshot tokens are branded: a token is valid only if this module issued it (module-private WeakMap; equal-shaped or
 * copied objects are not registered), to the same storage instance (an opaque identity per instance, never exposed),
 * for the instance's current persist path, and only once (the record is deleted when presented). The record keeps its
 * own copies of the exact checked bytes' length, sha256 and the file signature under which those bytes were verified;
 * the visible token fields must equal the record.
 */
export interface DeferredSnapshotTokenV1 {
  readonly persistPath: string;
  readonly byteLength: number;
  readonly digest: string;
}

export type DeferredSnapshotHookV1 = (graph: GraphData, token: DeferredSnapshotTokenV1) => void;

interface TokenRecord {
  readonly owner: object;
  readonly persistPath: string;
  readonly byteLength: number;
  readonly digest: Buffer;
  readonly digestHex: string;
  readonly signature: string;
}

const tokens = new WeakMap<object, TokenRecord>();
const identities = new WeakMap<object, object>();

function storageIdentity(storage: object): object {
  let identity = identities.get(storage);
  if (identity === undefined) {
    identity = Object.freeze(Object.create(null) as object);
    identities.set(storage, identity);
  }
  return identity;
}

export function issueDeferredSnapshotTokenV1(
  storage: object,
  verified: {
    readonly persistPath: string;
    readonly byteLength: number;
    readonly digest: Buffer;
    readonly verifiedSignature?: string;
  },
): DeferredSnapshotTokenV1 {
  if (typeof verified.verifiedSignature !== 'string')
    throw new Error('Engram storage: deferred snapshot token unavailable');
  const digestHex = verified.digest.toString('hex');
  const token: DeferredSnapshotTokenV1 = Object.freeze({
    persistPath: verified.persistPath,
    byteLength: verified.byteLength,
    digest: digestHex,
  });
  tokens.set(
    token,
    Object.freeze({
      owner: storageIdentity(storage),
      persistPath: verified.persistPath,
      byteLength: verified.byteLength,
      digest: Buffer.from(verified.digest),
      digestHex,
      signature: verified.verifiedSignature,
    }),
  );
  return token;
}

/** Single use whatever the outcome. Returns undefined for anything not issued to this storage for its current path. */
export function consumeDeferredSnapshotTokenV1(
  storage: object,
  currentPath: string | undefined,
  token: unknown,
): TokenRecord | undefined {
  const record =
    token !== null && typeof token === 'object' ? tokens.get(token as object) : undefined;
  if (record === undefined) return undefined;
  tokens.delete(token as object);
  const visible = token as DeferredSnapshotTokenV1;
  if (
    !Object.isFrozen(token) ||
    record.owner !== storageIdentity(storage) ||
    typeof currentPath !== 'string' ||
    record.persistPath !== currentPath ||
    visible.persistPath !== record.persistPath ||
    visible.byteLength !== record.byteLength ||
    visible.digest !== record.digestHex ||
    !Number.isSafeInteger(visible.byteLength) ||
    visible.byteLength < 0 ||
    typeof visible.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(visible.digest)
  )
    return undefined;
  return record;
}

/**
 * Persist assertion for a deferred worker scope. The deferred worker runs its storage effect inside
 * runWithDeferredWorkerPersistScope; every committed graph replacement of that storage is then checked against the
 * worker's admitted request and confirmed with the journal before the rename. Outside a scope this is a no-op.
 */
export type DeferredWorkerPersistAssertion = (
  owner: object,
  persistPath: string | undefined,
  payload: string,
  target: string,
) => void;

const workerScopes = new AsyncLocalStorage<DeferredWorkerPersistAssertion>();

export function runWithDeferredWorkerPersistScope<T>(
  assertion: DeferredWorkerPersistAssertion,
  fn: () => T,
): T {
  if (typeof assertion !== 'function') throw new Error('Engram storage: invalid deferred scope');
  return workerScopes.run(assertion, fn);
}

export function assertDeferredWorkerPersist(
  owner: object,
  persistPath: string | undefined,
  payload: string,
  target: string,
): void {
  const assertion = workerScopes.getStore();
  if (assertion === undefined) return;
  assertion(owner, persistPath, payload, target);
}
