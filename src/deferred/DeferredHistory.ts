import type { EpisodicNode, GraphData, MemoryPolicy } from '../schemas';
import { hashAutonomousPersonalDescriptorV4 } from '../schemas/AutonomousPersonalDescriptorV4.schema';
import { AutonomousPersonalOperationV4OwnedDataSchema } from '../schemas/AutonomousPersonalOperationV4.schema';
import { reconstructAutonomousPersonalStoredSourceIdentityV4 } from '../schemas/AutonomousPersonalSourceV4.schema';
import { hashAutonomousPersonalStableRequestV4 } from '../storage/AutonomousPersonalCaptureBeginV4';
import { retiredBindingHistoryEpisodeIds } from '../storage/AutomaticBindingHistoryBoundary';

/**
 * Deferred conversation history (TS port of the qualified candidate23 deferred-history.js) = native graph history
 * (eligible episodes and materialised sources, selected with the unchanged native selectHistory/policy) merged with
 * deferred journal turns.
 *
 * Receipt join: a journal human whose job is COMMITTED is joined to its graph source ONLY when the raw worker receipt
 * matches, field by field, the trusted journal state (current bound authority, stored row authority, body digest,
 * request turn/namespace/issuer/actor/policy/event time, producer policy) AND the authentic graph operation + source
 * episode from the integrity-checked reader snapshot. No body/text matching. Any mismatch or malformed row throws
 * (fail closed); nothing is excluded on a claimed receipt alone. Another actor's source is never excluded.
 * Order: one clock. Journal turns use admission time. A graph episode uses its reference_time (= admission time) ONLY
 * when it is a deferred-worker source proven by the integrity-checked ledger under the CURRENT trusted authority
 * (see deferredSourceTimes); every other episode keeps created_at. Candidates are ordered on that clock before
 * selection/window truncation. Ties: graph first, then journal sequence, human before final. Window: the last
 * `window` messages.
 */
const AUTH = [
  'store',
  'namespace',
  'issuer',
  'actor',
  'bindingId',
  'revision',
  'subjectId',
  'fingerprint',
];
const BIND = ['bindingId', 'revision', 'subjectId', 'fingerprint'];
const RECEIPT = ['operationId', 'policy', 'sourceId', 'terminalReceipt'];
const OWNER_SHARED = [
  'storeHash',
  'namespace',
  'issuer',
  'actorReference',
  'turn',
  'role',
  'sourceId',
  'contentHash',
  'eventTimeMode',
  'policyFingerprint',
  'descriptorHash',
];

type Json = Record<string, unknown>;

export interface DeferredJournalTurn {
  readonly sequence: number;
  readonly authority: string;
  readonly human: string;
  readonly bodyDigest: string;
  readonly wire: string;
  readonly event: string;
  readonly producerPolicy: string;
  readonly admittedAt: string;
  readonly jobState: string;
  readonly receiptRaw?: string | null;
  readonly final?: string | null;
}

export interface DeferredTrustedState {
  readonly authority: Readonly<Record<string, unknown>>;
  readonly current?: { readonly sequence: number } | null;
}

const bad = (): never => {
  throw new Error('deferred receipt join invalid');
};
const isObj = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: unknown, keys: readonly string[]): value is Json =>
  isObj(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));

/** Canonical deep equality over JSON data. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (isObj(a)) {
    const keys = Object.keys(a);
    return (
      isObj(b) &&
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameJson(a[key], b[key]))
    );
  }
  return false;
}
const parse = (value: unknown): Json => {
  if (typeof value !== 'string') return bad();
  try {
    return JSON.parse(value) as Json;
  } catch {
    return bad();
  }
};
const ms = (value: unknown): number => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) bad();
  return parsed;
};

export function verifyReceipts(
  journalTurns: readonly DeferredJournalTurn[],
  namespaceGraph: GraphData,
  trusted: DeferredTrustedState,
  contentHash: (value: string) => string,
): Set<string> {
  if (typeof contentHash !== 'function' || !trusted || !exactKeys(trusted.authority, AUTH)) bad();
  const A = trusted.authority as Json;
  const binding = Object.fromEntries(BIND.map((key) => [key, A[key]]));
  const ops = (namespaceGraph?.automatic_operations_v1?.operations ?? []) as unknown as Json[];
  const episodes = (namespaceGraph?.episodes ?? []) as unknown as Json[];
  const excluded = new Set<string>();
  const usedOps = new Set<string>();
  for (const t of journalTurns) {
    if (
      !sameJson(parse(t.authority), {
        store: A.store,
        namespace: A.namespace,
        issuer: A.issuer,
        actor: A.actor,
        ...binding,
      })
    )
      bad();
    if (
      trusted.current &&
      !(Number.isSafeInteger(t.sequence) && t.sequence < trusted.current.sequence)
    )
      bad();
    if (contentHash(t.human) !== t.bodyDigest) bad();
    const wire = parse(t.wire);
    const rq = wire?.request as Json | undefined;
    if (
      !isObj(rq) ||
      rq.turn !== t.event ||
      rq.namespace !== A.namespace ||
      rq.issuer !== A.issuer ||
      rq.actorReference !== A.actor ||
      wire.policyHash !== t.producerPolicy ||
      wire.admittedAt !== t.admittedAt
    )
      bad();
    if (t.jobState !== 'committed') {
      if (t.receiptRaw !== null && t.receiptRaw !== undefined) bad();
      continue;
    }
    const r = parse(t.receiptRaw);
    if (
      !exactKeys(r, RECEIPT) ||
      typeof r.sourceId !== 'string' ||
      typeof r.operationId !== 'string' ||
      !isObj(r.terminalReceipt) ||
      r.policy !== wire.policyHash
    )
      bad();
    const receipt = r.terminalReceipt as Json;
    const opRows = ops.filter((op) => op.operationId === r.operationId);
    if (opRows.length !== 1) bad();
    const op = opRows[0];
    const I = op.identity as Json;
    if (
      op.version !== 4 ||
      op.state !== 'committed' ||
      !isObj(I) ||
      !sameJson(op.terminalReceipt, receipt)
    )
      bad();
    if (
      receipt.operationId !== op.operationId ||
      receipt.sourceId !== r.sourceId ||
      receipt.sourceHash !== I.sourceHash ||
      receipt.descriptorHash !== I.descriptorHash ||
      receipt.policyFingerprint !== I.policyFingerprint
    )
      bad();
    if (
      I.storeHash !== A.store ||
      I.namespace !== A.namespace ||
      I.issuer !== A.issuer ||
      I.actorReference !== A.actor ||
      I.turn !== t.event ||
      I.role !== 'human' ||
      I.sourceId !== r.sourceId ||
      I.contentHash !== t.bodyDigest ||
      !sameJson(I.binding, binding)
    )
      bad();
    const et = (rq!.source as Json | undefined)?.eventTime as Json | undefined;
    if (!isObj(et) || I.eventTimeMode !== et.mode) bad();
    const epRows = episodes.filter((episode) => episode.uuid === r.sourceId);
    if (epRows.length !== 1) bad();
    const ep = epRows[0];
    const owner = (ep.attributes as Json | undefined)?.engram_write_owner_v4 as Json | undefined;
    if (
      ep.group_id !== A.namespace ||
      ep.role !== 'human' ||
      ep.episode_kind !== 'active_human' ||
      ep.content !== t.human ||
      contentHash(ep.content as string) !== I.contentHash
    )
      bad();
    if (et!.mode === 'explicit' && ms(ep.reference_time) !== ms(et!.value)) bad();
    if (
      !isObj(owner) ||
      !OWNER_SHARED.every((key) => sameJson(owner[key], I[key])) ||
      !sameJson(owner.binding, I.binding)
    )
      bad();
    if (excluded.has(r.sourceId as string) || usedOps.has(r.operationId as string)) bad();
    excluded.add(r.sourceId as string);
    usedOps.add(r.operationId as string);
  }
  return excluded;
}

/**
 * Admission-clock ordering keys for deferred-worker sources that are NOT joined to a journal turn in this read (e.g.
 * they fell outside the journal history limit). A worker commits such a source with created_at = commit time and
 * reference_time = explicit admitted event time; journal turns are ordered by admission time, so mixing the two clocks
 * lets a late-committed older turn sort after newer ones.
 *
 * Authority: the episode annotation alone is never trusted. A key is issued only when the integrity-checked reader
 * ledger (namespaceGraph) holds exactly one committed v4 operation for this source whose identity is bound to the
 * current trusted store/namespace/issuer/actor/binding, is a human source in explicit event-time mode with the
 * episode's content hash, whose terminal receipt names this source, and whose shared owner fields equal the episode's
 * owner annotation. The reference_time value itself is the stored, ledger-attested source time; it cannot be
 * cross-checked against the (un-fetched) journal row here. Anything else (legacy/default episodes, foreign
 * actor/binding/namespace, duplicate or uncommitted operations, malformed annotation or time) keeps created_at.
 * Ordering only: nothing is admitted, excluded or rewritten.
 */
function deferredSourceTimes(
  episodes: readonly EpisodicNode[],
  namespaceGraph: GraphData,
  trusted: DeferredTrustedState,
  contentHash: (value: string) => string,
): Map<string, number> {
  const out = new Map<string, number>();
  const A = trusted.authority as Json;
  const binding = Object.fromEntries(BIND.map((key) => [key, A[key]]));
  const bySource = new Map<string, Json[]>();
  for (const op of (namespaceGraph?.automatic_operations_v1?.operations ??
    []) as unknown as Json[]) {
    const I = isObj(op) ? op.identity : undefined;
    if (!isObj(I) || typeof I.sourceId !== 'string') continue;
    bySource.set(I.sourceId, [...(bySource.get(I.sourceId) ?? []), op]);
  }
  for (const ep of episodes) {
    const owner = (ep.attributes as Json | undefined)?.engram_write_owner_v4 as Json | undefined;
    if (!isObj(owner) || owner.eventTimeMode !== 'explicit') continue;
    const ops = bySource.get(ep.uuid);
    if (!ops || ops.length !== 1) continue;
    const op = ops[0];
    const I = op.identity as Json;
    const receipt = op.terminalReceipt;
    if (
      op.version !== 4 ||
      op.state !== 'committed' ||
      !isObj(receipt) ||
      receipt.operationId !== op.operationId ||
      receipt.sourceId !== ep.uuid ||
      I.storeHash !== A.store ||
      I.namespace !== A.namespace ||
      I.issuer !== A.issuer ||
      I.actorReference !== A.actor ||
      !sameJson(I.binding, binding) ||
      I.role !== 'human' ||
      I.eventTimeMode !== 'explicit' ||
      ep.group_id !== A.namespace ||
      ep.role !== 'human' ||
      ep.episode_kind !== 'active_human' ||
      typeof ep.content !== 'string' ||
      contentHash(ep.content) !== I.contentHash ||
      !OWNER_SHARED.every((key) => sameJson(owner[key], I[key])) ||
      !sameJson(owner.binding, I.binding)
    )
      continue;
    const t = typeof ep.reference_time === 'string' ? Date.parse(ep.reference_time) : NaN;
    if (Number.isFinite(t)) out.set(ep.uuid, t);
  }
  return out;
}

/**
 * Worker confirmation gap (R73 O2): the worker commits the graph (ledger op committed + source episode) in one graph-lock
 * hold and writes the journal receipt in a LATER hold (verifyAndComplete). A reader snapshot between the two holds (or
 * after a crash / lost ACK before the receipt) sees a committed ledger op while its journal turn is still
 * queued/leased/failed without a receipt, so the same human would be shown from both graph and journal.
 *
 * For a NON-committed journal turn (already authority/digest/wire-validated by verifyReceipts), the graph source is
 * identified as that turn's materialisation only by ledger identity, never by text: exactly one committed v4 op for the
 * current store/namespace/issuer/actor/binding with identity.turn === turn.event (the key the worker itself uses), role
 * human, contentHash === bodyDigest, matching event-time mode, a terminal receipt naming that op and source, and exactly
 * one episode of that source with matching group/role/kind/content/hash, explicit reference_time and owner annotation.
 * Only the duplicate GRAPH history copy is omitted for this read; the journal copy stays (still listed as pending), the
 * store, ledger, receipt state and graph retrieval are untouched, and nothing becomes "committed". Any mismatch or
 * ambiguity keeps both copies (previous behaviour); this never throws.
 */
function pendingMaterialised(
  journalTurns: readonly DeferredJournalTurn[],
  namespaceGraph: GraphData,
  trusted: DeferredTrustedState,
  contentHash: (value: string) => string,
  excluded: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  const A = trusted.authority as Json;
  const binding = Object.fromEntries(BIND.map((key) => [key, A[key]]));
  const ops = (namespaceGraph?.automatic_operations_v1?.operations ?? []) as unknown as Json[];
  const episodes = (namespaceGraph?.episodes ?? []) as unknown as Json[];
  const usedOps = new Set<string>();
  for (const t of journalTurns) {
    if (t.jobState === 'committed') continue;
    const wire = parse(t.wire);
    const et = ((wire?.request as Json | undefined)?.source as Json | undefined)?.eventTime as
      | Json
      | undefined;
    if (!isObj(et)) continue;
    const rows = ops.filter((op) => {
      const I = isObj(op) ? op.identity : undefined;
      return (
        isObj(I) &&
        I.storeHash === A.store &&
        I.namespace === A.namespace &&
        I.issuer === A.issuer &&
        I.actorReference === A.actor &&
        I.turn === t.event &&
        I.role === 'human'
      );
    });
    if (rows.length !== 1) continue;
    const op = rows[0];
    const I = op.identity as Json;
    const receipt = op.terminalReceipt;
    if (
      op.version !== 4 ||
      op.state !== 'committed' ||
      typeof op.operationId !== 'string' ||
      typeof I.sourceId !== 'string' ||
      !isObj(receipt) ||
      receipt.operationId !== op.operationId ||
      receipt.sourceId !== I.sourceId ||
      I.contentHash !== t.bodyDigest ||
      I.eventTimeMode !== et.mode ||
      !sameJson(I.binding, binding) ||
      excluded.has(I.sourceId) ||
      out.has(I.sourceId) ||
      usedOps.has(op.operationId)
    )
      continue;
    const epRows = episodes.filter((episode) => episode.uuid === I.sourceId);
    if (epRows.length !== 1) continue;
    const ep = epRows[0];
    const owner = (ep.attributes as Json | undefined)?.engram_write_owner_v4 as Json | undefined;
    if (
      ep.group_id !== A.namespace ||
      ep.role !== 'human' ||
      ep.episode_kind !== 'active_human' ||
      ep.content !== t.human ||
      typeof ep.content !== 'string' ||
      contentHash(ep.content) !== I.contentHash ||
      !isObj(owner) ||
      !OWNER_SHARED.every((key) => sameJson(owner[key], I[key])) ||
      !sameJson(owner.binding, I.binding)
    )
      continue;
    if (et.mode === 'explicit') {
      const a = typeof ep.reference_time === 'string' ? Date.parse(ep.reference_time) : NaN;
      const b = typeof et.value === 'string' ? Date.parse(et.value) : NaN;
      if (!Number.isFinite(a) || a !== b) continue;
    }
    out.add(I.sourceId);
    usedOps.add(op.operationId);
  }
  return out;
}

/** Graph operation states in which a worker has written the source episode but no terminal exists (R88 D1). */
const IN_FLIGHT = new Set(['leased', 'failed', 'interrupted']);

/**
 * plan087 R88 D1. A turn that is in progress, backing off, crashed or FAILED (non-terminal V4 operation; journal job
 * queued/leased/failed) has its source episode in the graph from its first claim AND its journal row, so it was shown
 * twice. The graph copy is identified as this turn's own source ONLY by strong ledger + admitted-request identity,
 * never by text:
 *   - exactly one v4 human op for the current store/namespace/issuer/actor and identity.turn === turn.event, in a
 *     non-terminal state, that passes the full V4 operation schema (identity/descriptor/attempt/lease integrity);
 *   - its binding is exactly the current trusted binding (the journal turn was already validated against it);
 *   - its descriptor hash equals the admitted policy (wire.policyHash = producer policy);
 *   - its beginCallHash equals the stable request hash RECOMPUTED from the journal's admitted wire request (body hash,
 *     source ids, event time, mapping/quote regions, descriptor and binding) in this exact scope;
 *   - identity.contentHash equals the journal body digest, and the admitted request body is the journal body;
 *   - exactly one episode of identity.sourceId, with group/role/kind/content equal, whose op identity RECOMPUTED from
 *     the stored episode (owner annotation, provenance, geometry, time) and descriptor equals the stored identity, and
 *     whose explicit reference_time equals the admitted event time.
 * Only the duplicate GRAPH copy is omitted from this read. The journal copy (and its final) stays exactly once and the
 * turn stays listed as pending/failed; nothing becomes accepted, committed or knowledge, and nothing is written. Any
 * mismatch, ambiguity or exception keeps both copies (previous behaviour). Committed receipts and the committed
 * confirmation-gap join are unchanged.
 */
function pendingInFlight(
  journalTurns: readonly DeferredJournalTurn[],
  namespaceGraph: GraphData,
  trusted: DeferredTrustedState,
  contentHash: (value: string) => string,
  taken: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  const A = trusted.authority as Json;
  const binding = Object.fromEntries(BIND.map((key) => [key, A[key]]));
  const ops = (namespaceGraph?.automatic_operations_v1?.operations ?? []) as unknown as Json[];
  const episodes = (namespaceGraph?.episodes ?? []) as unknown as Json[];
  const usedOps = new Set<string>();
  for (const t of journalTurns) {
    if (t.jobState === 'committed') continue;
    try {
      const wire = parse(t.wire);
      const request = wire.request as Json;
      const source = (isObj(request) ? request.source : undefined) as Json | undefined;
      const et = (isObj(source) ? source.eventTime : undefined) as Json | undefined;
      if (!isObj(source) || !isObj(et) || source.content !== t.human) continue;
      const rows = ops.filter((op) => {
        const I = isObj(op) ? op.identity : undefined;
        return (
          isObj(op) &&
          op.version === 4 &&
          isObj(I) &&
          I.storeHash === A.store &&
          I.namespace === A.namespace &&
          I.issuer === A.issuer &&
          I.actorReference === A.actor &&
          I.turn === t.event &&
          I.role === 'human'
        );
      });
      if (rows.length !== 1 || !IN_FLIGHT.has(rows[0]!.state as string)) continue;
      const parsed = AutonomousPersonalOperationV4OwnedDataSchema.safeParse(rows[0]);
      if (!parsed.success) continue;
      const op = parsed.data;
      const I = op.identity;
      if (
        !IN_FLIGHT.has(op.state) ||
        !sameJson(I.binding, binding) ||
        I.contentHash !== t.bodyDigest ||
        contentHash(t.human) !== t.bodyDigest ||
        I.eventTimeMode !== et.mode ||
        hashAutonomousPersonalDescriptorV4(op.descriptor) !== wire.policyHash ||
        wire.policyHash !== t.producerPolicy ||
        taken.has(I.sourceId) ||
        out.has(I.sourceId) ||
        usedOps.has(op.operationId)
      )
        continue;
      const stable = hashAutonomousPersonalStableRequestV4({
        request,
        context: {
          storeHash: A.store,
          namespace: A.namespace,
          issuer: A.issuer,
          actorReference: A.actor,
          turn: t.event,
          binding,
          // Not part of the stable recipe (processing context only); required by the input shape.
          instance: 'history-join',
          workflow: null,
          execution: 'history-join',
        },
      });
      if (stable !== op.beginCallHash) continue;
      const epRows = episodes.filter((episode) => episode.uuid === I.sourceId);
      if (epRows.length !== 1) continue;
      const ep = epRows[0]!;
      if (
        ep.group_id !== A.namespace ||
        ep.role !== 'human' ||
        ep.episode_kind !== 'active_human' ||
        ep.content !== t.human ||
        typeof ep.content !== 'string' ||
        contentHash(ep.content) !== I.contentHash
      )
        continue;
      const rebuilt = reconstructAutonomousPersonalStoredSourceIdentityV4({
        source: ep,
        descriptor: op.descriptor,
      });
      if (
        !sameJson(JSON.parse(JSON.stringify(rebuilt.tuple.identity)), JSON.parse(JSON.stringify(I)))
      )
        continue;
      if (et.mode === 'explicit') {
        const a = typeof ep.reference_time === 'string' ? Date.parse(ep.reference_time) : NaN;
        const b = typeof et.value === 'string' ? Date.parse(et.value) : NaN;
        if (!Number.isFinite(a) || a !== b) continue;
      }
      out.add(I.sourceId);
      usedOps.add(op.operationId);
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * plan087 R89 identity boundary. The journal half of this read never exposes another binding's source after a
 * reassignment, even within the same actor stream (worker_journal.py `read`). The graph half reads namespace episodes,
 * so the same actor's own turns recorded under an EARLIER binding (previous subject) must be withheld from the current
 * subject as well. Withholding only (never grants a read, never writes):
 *   - an episode whose owner annotation (v4, or replay-safe v2) names the current store/namespace/issuer/actor but
 *     whose recorded binding is not exactly the current trusted binding;
 *   - an episode that the ledger attributes (op identity.sourceId) to the current actor stream under another binding,
 *     whatever its annotation says;
 *   - after a reassignment (current revision > 1) only: a same-actor owned episode whose annotation carries no binding
 *     (e.g. a non-deferred native assistant final), because which subject it belongs to cannot be proven.
 * Other actors' episodes and legacy/unattributed namespace history keep the existing shared-namespace contract. With
 * no reassignment every same-actor binding equals the current one, so the default path is unchanged.
 */
function retiredBindingEpisodes(
  episodes: readonly EpisodicNode[],
  namespaceGraph: GraphData,
  trusted: DeferredTrustedState,
): Set<string> {
  const A = trusted.authority as Json;
  // Shared binding-qualified boundary (also used by the ordinary native personal read). Authority shape is validated
  // by verifyReceipts before this runs.
  return retiredBindingHistoryEpisodeIds(
    episodes,
    namespaceGraph?.automatic_operations_v1?.operations ?? [],
    {
      storeHash: A.store as string,
      namespace: A.namespace as string,
      issuer: A.issuer as string,
      actorReference: A.actor as string,
      binding: {
        bindingId: A.bindingId as string,
        revision: A.revision as number,
        subjectId: A.subjectId as string,
        fingerprint: A.fingerprint as string,
      },
    },
    { unboundLedgerOpWithholds: true },
  );
}

const roleOf = (episode: EpisodicNode): 'ai' | 'system' | 'human' =>
  episode.role === 'ai' ? 'ai' : episode.role === 'system' ? 'system' : 'human';

export interface MergedHistory {
  readonly messages: ReadonlyArray<{
    role: 'ai' | 'system' | 'human';
    content: string;
    origin: 'graph' | 'journal';
  }>;
  readonly excludedMaterialised: number;
}

export function mergeHistory(input: {
  graphEpisodes: EpisodicNode[];
  journalTurns: readonly DeferredJournalTurn[];
  chats?: readonly { after: number; human: string; answer: string }[];
  window: number;
  policy: MemoryPolicy;
  filtering: boolean;
  namespaceGraph: GraphData;
  selectHistory: (
    snapshot: EpisodicNode[],
    window: number,
    policy: MemoryPolicy,
  ) => { episodes: EpisodicNode[] };
  trusted: DeferredTrustedState;
  contentHash: (value: string) => string;
}): MergedHistory {
  const { graphEpisodes, journalTurns, window, policy, filtering, namespaceGraph } = input;
  if (!Number.isInteger(window) || window < 1) throw new Error('deferred history window');
  const excluded = verifyReceipts(journalTurns, namespaceGraph, input.trusted, input.contentHash);
  const time = (value: string): number => {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) throw new Error('deferred history time');
    return parsed;
  };
  const pending = pendingMaterialised(
    journalTurns,
    namespaceGraph,
    input.trusted,
    input.contentHash,
    excluded,
  );
  const inFlight = pendingInFlight(
    journalTurns,
    namespaceGraph,
    input.trusted,
    input.contentHash,
    new Set([...excluded, ...pending]),
  );
  const retired = retiredBindingEpisodes(graphEpisodes, namespaceGraph, input.trusted);
  const unjoined = graphEpisodes.filter(
    (episode) =>
      !excluded.has(episode.uuid) &&
      !pending.has(episode.uuid) &&
      !inFlight.has(episode.uuid) &&
      !retired.has(episode.uuid),
  );
  const sourceTimes = deferredSourceTimes(
    unjoined,
    namespaceGraph,
    input.trusted,
    input.contentHash,
  );
  const graphTime = (episode: EpisodicNode): number =>
    sourceTimes.get(episode.uuid) ?? time(episode.created_at);
  // Default/legacy path (no ledger-proven deferred source): storage order, unchanged. Otherwise a stable sort on the
  // single clock, so selection and window truncation see the same order as the merge.
  const candidates =
    sourceTimes.size === 0
      ? unjoined
      : unjoined
          .map((episode, index) => ({ episode, index, t: graphTime(episode) }))
          .sort((x, y) => x.t - y.t || x.index - y.index)
          .map(({ episode }) => episode);
  const selected = filtering
    ? input.selectHistory(candidates, window, policy).episodes
    : candidates.slice(Math.max(0, candidates.length - window));
  const items: Array<{
    t: number;
    rank: number;
    a: number;
    b: number;
    role: 'ai' | 'system' | 'human';
    content: string;
    origin: 'graph' | 'journal';
  }> = [];
  selected.forEach((episode, index) =>
    items.push({
      t: graphTime(episode),
      rank: 0,
      a: index,
      b: 0,
      role: roleOf(episode),
      content: episode.content,
      origin: 'graph',
    }),
  );
  for (const turn of journalTurns) {
    items.push({
      t: time(turn.admittedAt),
      rank: 1,
      a: turn.sequence,
      b: 0,
      role: 'human',
      content: turn.human,
      origin: 'journal',
    });
    if (typeof turn.final === 'string')
      items.push({
        t: time(turn.admittedAt),
        rank: 1,
        a: turn.sequence,
        b: 1,
        role: 'ai',
        content: turn.final,
        origin: 'journal',
      });
  }
  items.sort((x, y) => x.t - y.t || x.rank - y.rank || x.a - y.a || x.b - y.b);
  // Chat anchors count personal admissions, never worker completions. Keep the
  // existing graph/receipt merge intact. Insert before the next personal turn.
  for (const chat of input.chats ?? []) {
    const next = items.findIndex((item) => item.rank === 1 && item.a > chat.after);
    const at = next < 0 ? items.length : next;
    const meta = { t: 0, rank: 2, a: chat.after, origin: 'journal' as const };
    items.splice(
      at,
      0,
      { ...meta, b: 0, role: 'human', content: chat.human },
      { ...meta, b: 1, role: 'ai', content: chat.answer },
    );
  }
  const out = items.slice(Math.max(0, items.length - window));
  return {
    messages: out.map(({ role, content, origin }) => ({ role, content, origin })),
    excludedMaterialised: excluded.size,
  };
}
