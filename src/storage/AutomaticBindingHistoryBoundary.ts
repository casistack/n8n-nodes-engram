import type { EpisodicNode } from '../schemas';

/**
 * Binding-qualified history boundary shared by the personal Memory reads (plan087 R89/R90).
 *
 * A binding maps (store, namespace, issuer, actor) to one subject. A reassignment keeps the bindingId, bumps the
 * revision and points the same actor at a different person. Namespace history stays shared (other actors, legacy
 * rows), but the actor's OWN turns recorded under an earlier binding belong to the previous subject and must not be
 * shown to the current one. This helper only WITHHOLDS (it never grants a read and never writes):
 *   - an episode the ledger (op identity.sourceId) attributes to the current actor stream under another binding;
 *   - an episode whose v4 / replay-safe v2 owner annotation names the current stream with a different binding;
 *   - an unbound same-stream episode (e.g. a native assistant final) whose parent human source is proven by the
 *     ledger (parent op id + source id + same turn, and the final's own same-turn ledger op) to have another binding;
 *   - after a reassignment (current revision > 1) only: an unbound same-stream episode whose binding cannot be
 *     proven that way (fail closed).
 * Other actors' episodes and legacy/unattributed namespace history keep the existing shared-namespace contract.
 * Without a reassignment every same-stream binding equals the current one, so the default path is unchanged.
 */
export interface BindingHistoryAuthority {
  readonly storeHash: string;
  readonly namespace: string;
  readonly issuer: string;
  readonly actorReference: string;
  readonly binding: {
    readonly bindingId: string;
    readonly revision: number;
    readonly subjectId: string;
    readonly fingerprint: string;
  };
}

type Json = Record<string, unknown>;
const isObj = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const KEYS = ['bindingId', 'revision', 'subjectId', 'fingerprint'] as const;

function sameBinding(value: unknown, current: BindingHistoryAuthority['binding']): boolean {
  return (
    isObj(value) &&
    Object.keys(value).length === KEYS.length &&
    KEYS.every((key) => value[key] === current[key])
  );
}

export function retiredBindingHistoryEpisodeIds(
  episodes: readonly EpisodicNode[],
  operations: readonly unknown[],
  current: BindingHistoryAuthority,
  options: {
    /**
     * Deferred read (R89 semantics, unchanged): a same-stream ledger op without a binding also withholds its source.
     * The ordinary native read leaves it false so a current subject's own native finals stay visible.
     */
    readonly unboundLedgerOpWithholds?: boolean;
  } = {},
): Set<string> {
  const out = new Set<string>();
  const reassigned = current.binding.revision > 1;
  const sameStream = (x: Json): boolean =>
    x.storeHash === current.storeHash &&
    x.namespace === current.namespace &&
    x.issuer === current.issuer &&
    x.actorReference === current.actorReference;
  const ledgerRetired = new Set<string>();
  const boundOps = new Map<string, Json>();
  const unboundOpTurns = new Map<string, unknown>();
  for (const op of operations) {
    const identity = isObj(op) ? op.identity : undefined;
    if (!isObj(identity) || typeof identity.sourceId !== 'string') continue;
    if (!sameStream(identity)) continue;
    if (identity.binding === null || identity.binding === undefined) {
      if (options.unboundLedgerOpWithholds) ledgerRetired.add(identity.sourceId);
      else unboundOpTurns.set(identity.sourceId, identity.turn);
      continue;
    }
    if (!sameBinding(identity.binding, current.binding)) ledgerRetired.add(identity.sourceId);
    if (typeof (op as Json).operationId === 'string')
      boundOps.set((op as Json).operationId as string, identity);
  }
  const parentBinding = (episode: EpisodicNode, owner: Json): unknown => {
    const parent = owner.assistantWriteAuthority;
    if (!isObj(parent) || typeof parent.parentOperationId !== 'string') return undefined;
    const identity = boundOps.get(parent.parentOperationId);
    if (
      !identity ||
      identity.sourceId !== parent.sourceId ||
      identity.turn !== owner.turn ||
      unboundOpTurns.get(episode.uuid) !== owner.turn
    )
      return undefined;
    return identity.binding;
  };
  for (const episode of episodes) {
    if (ledgerRetired.has(episode.uuid)) {
      out.add(episode.uuid);
      continue;
    }
    const attributes = (episode.attributes ?? {}) as Json;
    for (const key of ['engram_write_owner_v4', 'engram_write_owner_v2']) {
      const owner = attributes[key];
      if (!isObj(owner) || !sameStream(owner)) continue;
      if (owner.binding === null || owner.binding === undefined) {
        const proven = parentBinding(episode, owner);
        if (proven === undefined) {
          if (reassigned) out.add(episode.uuid);
        } else if (!sameBinding(proven, current.binding)) out.add(episode.uuid);
      } else if (!sameBinding(owner.binding, current.binding)) out.add(episode.uuid);
    }
  }
  return out;
}
