/**
 * Admin -> Deferred Store -> Inspect Failed Turns / Resolve Failed Turn (plan087 R87). Embedded deferred stores only.
 *
 * A turn whose FINAL worker attempt was interrupted (crash, kill, execution timeout) leaves its journal job `failed`
 * and its V4 graph operation leased at the maximum generation with an expired lease. Such a job is never processed
 * again but counts toward the per-actor backpressure limit. Resolution is an explicit operator cancellation:
 *
 *   1. under the graph lock: the CURRENT active binding of namespace/issuer/actor, the journal job (failed, expected
 *      sequence, authority equal to the current binding) and the graph operation (expected operationId, descriptor
 *      hash equal to the admitted job policy) are checked; nothing is written;
 *   2. graph: the backend writes the existing V4 `cancelled` terminal (acceptedCoverage `none`) in one transaction,
 *      re-checking everything on the fresh graph; or returns the same immutable receipt when it is already written;
 *   3. under the graph lock: the cancelled receipt is re-read and the journal moves failed -> cancelled, storing the
 *      graph receipt and the operator audit (`authorizedBy`, `reason`, time = graph terminal time).
 *
 * A crash between 2 and 3 (lost acknowledgement) is recovered by running the same resolution again: step 2 replays
 * the stored receipt and step 3 completes; a further repeat returns the same result without writing. Nothing is
 * extracted, requeued or deleted: the admitted source text, request and provenance stay in the journal and the
 * source episode stays in the graph. After resolution the turn is no longer pending or failed work (journal pending
 * sources, failedSequences, backpressure) and the journal's history rows skip cancelled jobs (existing contract), so
 * its journal copy leaves recent conversation history. The graph source episode written when the turn was first
 * claimed is an ordinary recent human episode and REMAINS visible in recent conversation history. It never becomes
 * knowledge: no claim, fact or accepted coverage is created (acceptedCoverage `none`).
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { GraphData } from '../schemas';
import { hashAutonomousPersonalDescriptorV4 } from '../schemas/AutonomousPersonalDescriptorV4.schema';
import { AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4 } from '../schemas/AutonomousPersonalCaptureAdmissionV4.schema';
import {
  assertAutomaticBindingIdentity,
  assertAutomaticBindingRegistryIntegrity,
  deriveAutomaticBindingHistoricalReference,
  findAutomaticBinding,
} from '../storage/AutomaticIdentity';
import { AutonomousPersonalCancelledReceiptV4OwnedDataSchema } from '../schemas/AutonomousPersonalOperationV4.schema';
import type { AutonomousPersonalExhaustedResolveV4Result } from '../storage/AutonomousPersonalExhaustedResolveV4';
import { DEFERRED_SIDECAR_SUFFIX } from '../storage/DeferredSidecarGuard';
import type { GraphologyStorage } from '../storage/GraphologyStorage';
import {
  assertDeferredPythonUnchanged,
  DEFERRED_CHILD_ENV,
  DEFERRED_PYTHON_DIR,
  type VerifiedDeferredPython,
} from './DeferredPython';

const WORKER_COMMAND = path.join(DEFERRED_PYTHON_DIR, 'worker-command.py');
/** Same per-actor limit as journal admission (`queued`, `failed`, `leased`). */
export const DEFERRED_BACKPRESSURE_LIMIT = 4;

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0);
const HASH = z.string().regex(/^[a-f0-9]{64}$/u);
const BindingSchema = z
  .object({
    bindingId: z.string().uuid(),
    revision: z.number().int().min(1).max(2147483647),
    subjectId: z.string().uuid(),
    fingerprint: HASH,
  })
  .strict();

export const DeferredFailedTurnActorSchema = z
  .object({ namespace: text(128), issuer: text(256), actorReference: text(512) })
  .strict();
export type DeferredFailedTurnActor = z.infer<typeof DeferredFailedTurnActorSchema>;

export const DeferredResolveFailedTurnInputSchema = DeferredFailedTurnActorSchema.extend({
  turn: text(512),
  expectedSequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  expectedOperationId: z.string().uuid(),
  expectedRevision: z.number().int().min(1).max(2147483647),
  authorizedBy: text(512),
  reason: text(512),
}).strict();
export type DeferredResolveFailedTurnInput = z.infer<typeof DeferredResolveFailedTurnInputSchema>;

/** Operator audit stored with the journal resolution. `at` is the immutable graph terminal time. */
export const DeferredOperatorAuditSchema = z
  .object({
    version: z.literal(1),
    action: z.literal('resolve_failed_turn'),
    authorizedBy: text(512),
    reason: text(512),
    namespace: text(128),
    issuer: text(256),
    actorReference: text(512),
    turn: text(512),
    sequence: z.number().int().min(1),
    operationId: z.string().uuid(),
    binding: BindingSchema,
    at: z.string().datetime(),
  })
  .strict();
export type DeferredOperatorAudit = z.infer<typeof DeferredOperatorAuditSchema>;

export const DeferredResolutionReceiptSchema = z
  .object({
    sourceId: z.string().uuid(),
    operationId: z.string().uuid(),
    cancelledReceipt: AutonomousPersonalCancelledReceiptV4OwnedDataSchema,
    policy: HASH,
    operatorAudit: DeferredOperatorAuditSchema,
  })
  .strict();

export type DeferredResolveFailedTurnResult =
  | {
      readonly ok: true;
      readonly resolved: 'cancelled';
      /** true only when neither the graph nor the journal was written by this call. */
      readonly replay: boolean;
      readonly sequence: number;
      readonly turn: string;
      readonly operationId: string;
      readonly sourceId: string;
      readonly generation: number;
      /** The cancellation is durable in the graph and in the journal. It is not knowledge. */
      readonly durable: true;
      readonly acceptedCoverage: 'none';
      readonly terminalReceipt: z.infer<typeof AutonomousPersonalCancelledReceiptV4OwnedDataSchema>;
      readonly operatorAudit: DeferredOperatorAudit;
      readonly sourcePreserved: true;
      /** No longer listed as pending/failed work and no longer counted toward the admission limit. */
      readonly pending: 'excluded';
      /** Journal copy leaves recent conversation history; the graph source episode copy remains visible there. */
      readonly recentHistory: 'graph_source_remains';
    }
  | { readonly ok: false; readonly reason: string; readonly stage: 'check' | 'graph' | 'journal' };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function journalCommand(
  python: VerifiedDeferredPython,
  filename: string,
  request: Record<string, unknown>,
): unknown {
  const executable = assertDeferredPythonUnchanged(python);
  const result = spawnSync(executable, ['-B', WORKER_COMMAND], {
    input: JSON.stringify({ filename, now: Date.now(), ...request }),
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 1048576,
    env: DEFERRED_CHILD_ENV,
  });
  if (result.error || result.status !== 0) throw new Error('deferred journal refused');
  const parsed = JSON.parse(result.stdout) as { ok?: unknown; result?: unknown };
  if (parsed.ok !== true) throw new Error('deferred journal unconfirmed');
  return parsed.result;
}

interface JournalJob {
  sequence: number;
  turn: string;
  sourceDigest: string;
  authority: Record<string, unknown>;
  policy: string;
  state: 'failed' | 'cancelled';
  receipt: string | null;
}

const persistPathOf = (owner: GraphologyStorage): string => {
  const value = (owner as unknown as { persistPath?: unknown }).persistPath;
  if (typeof value !== 'string' || !path.isAbsolute(value))
    throw new Error('deferred backend unsupported');
  return value;
};

/** No implicit creation: both the graph file and the journal must already exist. */
function existingSidecar(owner: GraphologyStorage): string | null {
  const persistPath = persistPathOf(owner);
  const sidecar = persistPath + DEFERRED_SIDECAR_SUFFIX;
  return fs.existsSync(persistPath) && fs.existsSync(sidecar) ? sidecar : null;
}

function storeOf(owner: GraphologyStorage): string {
  const store = owner.getNativeAutomaticCaptureStoreIdentityV4();
  if (typeof store !== 'string' || !/^[a-f0-9]{64}$/u.test(store))
    throw new Error('deferred store identity unavailable');
  return store;
}

function currentBinding(graph: GraphData, actor: DeferredFailedTurnActor) {
  assertAutomaticBindingRegistryIntegrity(graph);
  const binding = findAutomaticBinding(graph, actor.namespace, actor.issuer, actor.actorReference);
  if (!binding || binding.state !== 'active') return null;
  const ref = {
    bindingId: binding.bindingId,
    revision: binding.revision,
    subjectId: binding.subjectId,
    fingerprint: binding.fingerprint,
  };
  assertAutomaticBindingIdentity(graph, actor.namespace, actor.issuer, actor.actorReference, ref);
  return ref;
}

type GraphOp = {
  version: number;
  operationId: string;
  state: string;
  generation: number;
  descriptor: unknown;
  lease?: { expiresAt: string };
  terminalReceipt?: unknown;
  identity: Record<string, unknown> & { sourceId: string; binding: unknown };
};

function opsFor(graph: GraphData, store: string, actor: DeferredFailedTurnActor, turn: string) {
  return ((graph.automatic_operations_v1?.operations ?? []) as unknown as GraphOp[]).filter(
    (op) =>
      op.version === 4 &&
      op.identity.storeHash === store &&
      op.identity.namespace === actor.namespace &&
      op.identity.issuer === actor.issuer &&
      op.identity.actorReference === actor.actorReference &&
      op.identity.turn === turn &&
      op.identity.role === 'human',
  );
}

function inspectJournal(
  python: VerifiedDeferredPython,
  sidecar: string,
  store: string,
  actor: DeferredFailedTurnActor,
): { jobs: JournalJob[]; blocking: number } {
  return journalCommand(python, sidecar, {
    operation: 'inspectFailed',
    authority: { store },
    actor: {
      store,
      namespace: actor.namespace,
      issuer: actor.issuer,
      actor: actor.actorReference,
    },
  }) as { jobs: JournalJob[]; blocking: number };
}

/**
 * Read-only. Lists failed and cancelled journal jobs of one actor with the graph operation state, and whether each
 * failed job is eligible for Resolve Failed Turn now (and why not).
 */
export async function inspectDeferredFailedTurns(
  owner: GraphologyStorage,
  python: VerifiedDeferredPython,
  actorValue: unknown,
  now: () => number = Date.now,
): Promise<Record<string, unknown>> {
  const actor = DeferredFailedTurnActorSchema.parse(actorValue);
  const sidecar = existingSidecar(owner);
  if (!sidecar) return { ok: false, reason: 'deferred_store_absent' };
  return owner.readDeferredOwnedSnapshotV1(
    (graph) => {
      const store = storeOf(owner);
      const binding = currentBinding(graph, actor);
      const found = findAutomaticBinding(
        graph,
        actor.namespace,
        actor.issuer,
        actor.actorReference,
      );
      const record = found && found.state === 'active' ? found : null;
      const journal = inspectJournal(python, sidecar, store, actor);
      const turns = journal.jobs.map((job) => {
        const ops = opsFor(graph, store, actor, job.turn);
        const op = ops.length === 1 ? ops[0]! : null;
        const bindingCurrent =
          binding !== null &&
          canonical(job.authority) === canonical({ store, ...actorAuthority(actor), ...binding });
        const policyMatches =
          op !== null && hashAutonomousPersonalDescriptorV4(op.descriptor) === job.policy;
        const leaseExpired =
          op?.state === 'leased' &&
          op.lease !== undefined &&
          now() >= Date.parse(op.lease.expiresAt);
        let blockedBy: string | null = null;
        if (job.state !== 'failed') blockedBy = 'not_failed';
        else if (!op) blockedBy = ops.length === 0 ? 'operation_not_found' : 'operation_ambiguous';
        else if (!bindingCurrent) blockedBy = binding ? 'binding_mismatch' : 'binding_inactive';
        else if (!policyMatches) blockedBy = 'policy_mismatch';
        else if (op.state === 'cancelled') blockedBy = 'graph_resolved_journal_pending';
        else if (op.state !== 'leased') blockedBy = 'operation_not_leased';
        else if (op.generation !== AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4)
          blockedBy = 'not_exhausted';
        else if (!leaseExpired) blockedBy = 'lease_live';
        let resolvedByOperator = false;
        if (job.state === 'cancelled' && job.receipt) {
          try {
            const stored = JSON.parse(job.receipt) as unknown;
            resolvedByOperator =
              DeferredResolutionReceiptSchema.safeParse(stored).success ||
              DeferredRetiredResolutionReceiptSchema.safeParse(stored).success;
          } catch {
            resolvedByOperator = false;
          }
        }
        // R88: metadata for Resolve Retired Binding Failed Turn (references only; never bodies).
        const historical = historicalOf(job.authority);
        const proven =
          historical !== null && record !== null
            ? deriveAutomaticBindingHistoricalReference(record, historical.revision)
            : null;
        const historicalProven = proven !== null && canonical(proven) === canonical(historical);
        let retiredBlockedBy: string | null = null;
        if (job.state !== 'failed') retiredBlockedBy = 'not_failed';
        else if (!op)
          retiredBlockedBy = ops.length === 0 ? 'operation_not_found' : 'operation_ambiguous';
        else if (bindingCurrent) retiredBlockedBy = 'binding_current_use_resolve_failed_turn';
        else if (!binding) retiredBlockedBy = 'binding_inactive';
        else if (!historicalProven) retiredBlockedBy = 'historical_binding_unproven';
        else if (canonical(op.identity.binding) !== canonical(historical))
          retiredBlockedBy = 'binding_mismatch';
        else if (!policyMatches) retiredBlockedBy = 'policy_mismatch';
        else if (op.state === 'cancelled') retiredBlockedBy = 'graph_resolved_journal_pending';
        else if (op.state !== 'leased') retiredBlockedBy = 'operation_not_leased';
        else if (op.generation !== AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4)
          retiredBlockedBy = 'not_exhausted';
        else if (!leaseExpired) retiredBlockedBy = 'lease_live';
        return {
          sequence: job.sequence,
          turn: job.turn,
          jobState: job.state,
          sourceDigest: job.sourceDigest,
          operationId: op?.operationId ?? null,
          sourceId: op?.identity.sourceId ?? null,
          operationState: op?.state ?? null,
          generation: op?.generation ?? null,
          leaseExpired,
          bindingRevision: (job.authority.revision as number | undefined) ?? null,
          bindingCurrent,
          policyHash: job.policy,
          policyMatchesOperation: policyMatches,
          resolvedByOperator,
          eligible: blockedBy === null,
          blockedBy,
          historicalBinding: historical,
          historicalBindingProven: historicalProven,
          retiredBindingEligible: retiredBlockedBy === null,
          retiredBindingBlockedBy: retiredBlockedBy,
        };
      });
      return {
        ok: true,
        writes: 'none',
        currentBindingRevision: binding?.revision ?? null,
        currentBinding: binding,
        countedTowardLimit: journal.blocking,
        limit: DEFERRED_BACKPRESSURE_LIMIT,
        turns,
      };
    },
    { operation: 'deferred_failed_inspect' },
  );
}

const actorAuthority = (actor: DeferredFailedTurnActor) => ({
  namespace: actor.namespace,
  issuer: actor.issuer,
  actor: actor.actorReference,
});

const refusal = (
  stage: 'check' | 'graph' | 'journal',
  reason: string,
): DeferredResolveFailedTurnResult => Object.freeze({ ok: false, stage, reason });

/** Explicit operator cancellation of one failed (exhausted) turn. See the module comment for the protocol. */
export async function resolveDeferredFailedTurn(
  owner: GraphologyStorage,
  python: VerifiedDeferredPython,
  inputValue: unknown,
): Promise<DeferredResolveFailedTurnResult> {
  const parsedInput = DeferredResolveFailedTurnInputSchema.safeParse(inputValue);
  if (!parsedInput.success) return refusal('check', 'invalid_input');
  const input = parsedInput.data;
  const sidecar = existingSidecar(owner);
  if (!sidecar) return refusal('check', 'deferred_store_absent');
  if (typeof owner.resolveExhaustedAutonomousPersonalCaptureV4 !== 'function')
    return refusal('check', 'unsupported_backend');

  // 1. Checks under the graph lock; no write.
  const checked = await owner.readDeferredOwnedSnapshotV1(
    (graph) => {
      const store = storeOf(owner);
      const binding = currentBinding(graph, input);
      if (!binding) return { refused: 'binding_inactive' } as const;
      if (binding.revision !== input.expectedRevision)
        return { refused: 'binding_revision' } as const;
      const authority = { store, ...actorAuthority(input), ...binding };
      const job = inspectJournal(python, sidecar, store, input).jobs.find(
        (j) => j.turn === input.turn,
      );
      if (!job) return { refused: 'job_not_failed' } as const;
      if (job.sequence !== input.expectedSequence) return { refused: 'sequence_mismatch' } as const;
      if (canonical(job.authority) !== canonical(authority))
        return { refused: 'binding_mismatch' } as const;
      const ops = opsFor(graph, store, input, input.turn);
      if (ops.length !== 1)
        return { refused: ops.length ? 'operation_ambiguous' : 'operation_not_found' } as const;
      if (ops[0]!.operationId !== input.expectedOperationId)
        return { refused: 'operation_mismatch' } as const;
      if (hashAutonomousPersonalDescriptorV4(ops[0]!.descriptor) !== job.policy)
        return { refused: 'policy_mismatch' } as const;
      if (job.state === 'cancelled') {
        // Only this resolution's own completed receipt may be replayed; any other cancellation is refused.
        let own = false;
        try {
          own =
            job.receipt !== null &&
            DeferredResolutionReceiptSchema.safeParse(JSON.parse(job.receipt)).success;
        } catch {
          own = false;
        }
        if (!own) return { refused: 'already_cancelled' } as const;
      }
      return { authority, binding, job } as const;
    },
    { operation: 'deferred_failed_resolve_check' },
  );
  if ('refused' in checked) return refusal('check', checked.refused as string);
  const { authority, binding, job } = checked;

  const auditCore = {
    version: 1 as const,
    action: 'resolve_failed_turn' as const,
    authorizedBy: input.authorizedBy,
    reason: input.reason,
    namespace: input.namespace,
    issuer: input.issuer,
    actorReference: input.actorReference,
    turn: input.turn,
    sequence: input.expectedSequence,
    operationId: input.expectedOperationId,
    binding,
  };
  const attemptHash = createHash('sha256').update(canonical(auditCore)).digest('hex');

  // 2. Graph first: one fenced write (or the same stored receipt).
  const graph: AutonomousPersonalExhaustedResolveV4Result =
    await owner.resolveExhaustedAutonomousPersonalCaptureV4({
      namespace: input.namespace,
      issuer: input.issuer,
      actorReference: input.actorReference,
      turn: input.turn,
      operationId: input.expectedOperationId,
      binding,
      attemptHash,
    });
  if (graph.kind !== 'cancelled')
    // A cancelled operation whose journal job is still failed is an interrupted earlier resolution: it completes only
    // with the identical Authorized By and Reason (the audit is bound to the graph attempt hash).
    return refusal(
      'graph',
      graph.reason === 'already_terminal' && job.state === 'failed'
        ? 'graph_resolved_with_different_audit'
        : graph.reason,
    );

  // 3. Journal: re-read the graph receipt under the graph lock, then failed -> cancelled.
  const confirmed = await owner.readDeferredOwnedSnapshotV1(
    (fresh) => {
      const store = storeOf(owner);
      const now = currentBinding(fresh, input);
      if (!now || canonical({ store, ...actorAuthority(input), ...now }) !== canonical(authority))
        return { refused: 'binding_changed' } as const;
      const ops = opsFor(fresh, store, input, input.turn);
      if (
        ops.length !== 1 ||
        ops[0]!.operationId !== graph.operationId ||
        ops[0]!.state !== 'cancelled' ||
        canonical(ops[0]!.terminalReceipt) !== canonical(graph.terminalReceipt)
      )
        return { refused: 'graph_receipt_changed' } as const;
      const operatorAudit = DeferredOperatorAuditSchema.parse({
        ...auditCore,
        at: graph.terminalReceipt.terminalAt,
      });
      const receipt = DeferredResolutionReceiptSchema.parse({
        sourceId: graph.sourceId,
        operationId: graph.operationId,
        cancelledReceipt: graph.terminalReceipt,
        policy: job.policy,
        operatorAudit,
      });
      const written = journalCommand(python, sidecar, {
        operation: 'resolveFailed',
        authority,
        event: input.turn,
        policy: job.policy,
        expectedSequence: input.expectedSequence,
        receipt: canonical(receipt),
      }) as { resolved?: unknown; replay?: unknown };
      if (written.resolved !== true) throw new Error('deferred journal unconfirmed');
      return { operatorAudit, replay: written.replay === true } as const;
    },
    { operation: 'deferred_failed_resolve_confirm' },
  );
  if ('refused' in confirmed) return refusal('journal', confirmed.refused as string);
  return Object.freeze({
    ok: true,
    resolved: 'cancelled',
    replay: graph.replay && confirmed.replay,
    sequence: input.expectedSequence,
    turn: input.turn,
    operationId: graph.operationId,
    sourceId: graph.sourceId,
    generation: graph.generation,
    durable: true,
    acceptedCoverage: 'none',
    terminalReceipt: graph.terminalReceipt,
    operatorAudit: confirmed.operatorAudit,
    sourcePreserved: true,
    pending: 'excluded',
    recentHistory: 'graph_source_remains',
  });
}

// ---------------------------------------------------------------------------------------------------------------
// plan087 R88: Resolve Retired Binding Failed Turn (strict, privileged, distinct mode).
//
// A failed job admitted under an EARLIER revision of the actor's binding (since reassigned) cannot use Resolve Failed
// Turn, which requires the job authority to equal the current binding (unchanged). This mode needs, from a fresh
// authorized Admin execution: Authorized By + Reason, the exact historical binding reference of the job, the expected
// CURRENT binding reference of the same namespace/issuer/actor, and the exact sequence + operation ID. Under the graph
// lock the current reference must equal the fresh active binding and the historical reference must be PROVEN from the
// current binding record (same bindingId, recomputed fingerprint, strictly earlier revision). The graph write is the
// same fenced cancelled terminal (expired generation-4 lease only) and the journal is closed failed -> cancelled under
// the job's own admitted authority, in the same graph-then-journal order. The operation identity, its historical
// binding, the source episode and its provenance are never rewritten to the current binding; nothing is extracted,
// requeued or shown to the current subject (the journal history of the current binding only lists its own rows).
// ---------------------------------------------------------------------------------------------------------------

export const DeferredResolveRetiredBindingInputSchema = DeferredFailedTurnActorSchema.extend({
  turn: text(512),
  expectedSequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  expectedOperationId: z.string().uuid(),
  historicalBinding: BindingSchema,
  expectedCurrentBinding: BindingSchema,
  authorizedBy: text(512),
  reason: text(512),
}).strict();

export const DeferredRetiredOperatorAuditSchema = z
  .object({
    version: z.literal(1),
    action: z.literal('resolve_retired_binding_failed_turn'),
    authorizedBy: text(512),
    reason: text(512),
    namespace: text(128),
    issuer: text(256),
    actorReference: text(512),
    turn: text(512),
    sequence: z.number().int().min(1),
    operationId: z.string().uuid(),
    historicalBinding: BindingSchema,
    currentBinding: BindingSchema,
    at: z.string().datetime(),
  })
  .strict();

export const DeferredRetiredResolutionReceiptSchema = z
  .object({
    sourceId: z.string().uuid(),
    operationId: z.string().uuid(),
    cancelledReceipt: AutonomousPersonalCancelledReceiptV4OwnedDataSchema,
    policy: HASH,
    operatorAudit: DeferredRetiredOperatorAuditSchema,
  })
  .strict();

function historicalOf(authority: Record<string, unknown>) {
  const parsed = BindingSchema.safeParse({
    bindingId: authority.bindingId,
    revision: authority.revision,
    subjectId: authority.subjectId,
    fingerprint: authority.fingerprint,
  });
  return parsed.success ? parsed.data : null;
}

export type DeferredResolveRetiredBindingResult =
  | (Omit<Extract<DeferredResolveFailedTurnResult, { ok: true }>, 'operatorAudit'> & {
      readonly operatorAudit: z.infer<typeof DeferredRetiredOperatorAuditSchema>;
      readonly historicalSourceProvenance: 'unchanged';
    })
  | { readonly ok: false; readonly reason: string; readonly stage: 'check' | 'graph' | 'journal' };

const retiredRefusal = (
  stage: 'check' | 'graph' | 'journal',
  reason: string,
): DeferredResolveRetiredBindingResult => Object.freeze({ ok: false, stage, reason });

export async function resolveDeferredRetiredBindingFailedTurn(
  owner: GraphologyStorage,
  python: VerifiedDeferredPython,
  inputValue: unknown,
): Promise<DeferredResolveRetiredBindingResult> {
  const parsedInput = DeferredResolveRetiredBindingInputSchema.safeParse(inputValue);
  if (!parsedInput.success) return retiredRefusal('check', 'invalid_input');
  const input = parsedInput.data;
  const sidecar = existingSidecar(owner);
  if (!sidecar) return retiredRefusal('check', 'deferred_store_absent');
  if (typeof owner.resolveRetiredBindingAutonomousPersonalCaptureV4 !== 'function')
    return retiredRefusal('check', 'unsupported_backend');

  /** Fresh proof of current + historical references; null reason = proven. */
  const prove = (graph: GraphData): string | null => {
    const current = currentBinding(graph, input);
    if (!current) return 'binding_inactive';
    if (canonical(current) !== canonical(input.expectedCurrentBinding))
      return 'current_binding_changed';
    const record = findAutomaticBinding(graph, input.namespace, input.issuer, input.actorReference);
    const proven = record
      ? deriveAutomaticBindingHistoricalReference(record, input.historicalBinding.revision)
      : null;
    if (!proven || canonical(proven) !== canonical(input.historicalBinding))
      return 'historical_binding_unproven';
    return null;
  };

  // 1. Checks under the graph lock; no write.
  const checked = await owner.readDeferredOwnedSnapshotV1(
    (graph) => {
      const store = storeOf(owner);
      const unproven = prove(graph);
      if (unproven) return { refused: unproven } as const;
      const authority = { store, ...actorAuthority(input), ...input.historicalBinding };
      const job = inspectJournal(python, sidecar, store, input).jobs.find(
        (j) => j.turn === input.turn,
      );
      if (!job) return { refused: 'job_not_failed' } as const;
      if (job.sequence !== input.expectedSequence) return { refused: 'sequence_mismatch' } as const;
      if (canonical(job.authority) !== canonical(authority))
        return { refused: 'binding_mismatch' } as const;
      const ops = opsFor(graph, store, input, input.turn);
      if (ops.length !== 1)
        return { refused: ops.length ? 'operation_ambiguous' : 'operation_not_found' } as const;
      if (ops[0]!.operationId !== input.expectedOperationId)
        return { refused: 'operation_mismatch' } as const;
      if (canonical(ops[0]!.identity.binding) !== canonical(input.historicalBinding))
        return { refused: 'binding_mismatch' } as const;
      if (hashAutonomousPersonalDescriptorV4(ops[0]!.descriptor) !== job.policy)
        return { refused: 'policy_mismatch' } as const;
      if (job.state === 'cancelled') {
        let own = false;
        try {
          own =
            job.receipt !== null &&
            DeferredRetiredResolutionReceiptSchema.safeParse(JSON.parse(job.receipt)).success;
        } catch {
          own = false;
        }
        if (!own) return { refused: 'already_cancelled' } as const;
      }
      return { authority, job } as const;
    },
    { operation: 'deferred_retired_resolve_check' },
  );
  if ('refused' in checked) return retiredRefusal('check', checked.refused as string);
  const { authority, job } = checked;

  // The attempt hash binds the operator audit WITHOUT the current reference (re-proven freshly in every hold), so an
  // interrupted resolution can be completed after a later binding revision with the same Authorized By and Reason.
  const auditCore = {
    version: 1 as const,
    action: 'resolve_retired_binding_failed_turn' as const,
    authorizedBy: input.authorizedBy,
    reason: input.reason,
    namespace: input.namespace,
    issuer: input.issuer,
    actorReference: input.actorReference,
    turn: input.turn,
    sequence: input.expectedSequence,
    operationId: input.expectedOperationId,
    historicalBinding: input.historicalBinding,
  };
  const attemptHash = createHash('sha256').update(canonical(auditCore)).digest('hex');

  // 2. Graph first.
  const graph = await owner.resolveRetiredBindingAutonomousPersonalCaptureV4({
    namespace: input.namespace,
    issuer: input.issuer,
    actorReference: input.actorReference,
    turn: input.turn,
    operationId: input.expectedOperationId,
    historicalBinding: input.historicalBinding,
    currentBinding: input.expectedCurrentBinding,
    attemptHash,
  });
  if (graph.kind !== 'cancelled')
    return retiredRefusal(
      'graph',
      graph.reason === 'already_terminal' && job.state === 'failed'
        ? 'graph_resolved_with_different_audit'
        : graph.reason,
    );

  // 3. Journal under the graph lock: re-prove both references, re-read the receipt, then failed -> cancelled.
  const confirmed = await owner.readDeferredOwnedSnapshotV1(
    (fresh) => {
      const store = storeOf(owner);
      const unproven = prove(fresh);
      if (unproven) return { refused: unproven } as const;
      const ops = opsFor(fresh, store, input, input.turn);
      if (
        ops.length !== 1 ||
        ops[0]!.operationId !== graph.operationId ||
        ops[0]!.state !== 'cancelled' ||
        canonical(ops[0]!.identity.binding) !== canonical(input.historicalBinding) ||
        canonical(ops[0]!.terminalReceipt) !== canonical(graph.terminalReceipt)
      )
        return { refused: 'graph_receipt_changed' } as const;
      const operatorAudit = DeferredRetiredOperatorAuditSchema.parse({
        ...auditCore,
        currentBinding: input.expectedCurrentBinding,
        at: graph.terminalReceipt.terminalAt,
      });
      const receipt = DeferredRetiredResolutionReceiptSchema.parse({
        sourceId: graph.sourceId,
        operationId: graph.operationId,
        cancelledReceipt: graph.terminalReceipt,
        policy: job.policy,
        operatorAudit,
      });
      const written = journalCommand(python, sidecar, {
        operation: 'resolveFailedRetired',
        authority,
        event: input.turn,
        policy: job.policy,
        expectedSequence: input.expectedSequence,
        receipt: canonical(receipt),
      }) as { resolved?: unknown; replay?: unknown };
      if (written.resolved !== true) throw new Error('deferred journal unconfirmed');
      return { operatorAudit, replay: written.replay === true } as const;
    },
    { operation: 'deferred_retired_resolve_confirm' },
  );
  if ('refused' in confirmed) return retiredRefusal('journal', confirmed.refused as string);
  return Object.freeze({
    ok: true,
    resolved: 'cancelled',
    replay: graph.replay && confirmed.replay,
    sequence: input.expectedSequence,
    turn: input.turn,
    operationId: graph.operationId,
    sourceId: graph.sourceId,
    generation: graph.generation,
    durable: true,
    acceptedCoverage: 'none',
    terminalReceipt: graph.terminalReceipt,
    operatorAudit: confirmed.operatorAudit,
    sourcePreserved: true,
    historicalSourceProvenance: 'unchanged',
    pending: 'excluded',
    recentHistory: 'graph_source_remains',
  });
}

import { retiredQueuedReference } from '../storage/AutomaticIdentity';
const queuedInput = DeferredFailedTurnActorSchema.extend({
  turn: text(512),
  expectedSequence: z.number().int().positive().safe(),
  historicalBinding: BindingSchema,
  currentFingerprint: HASH,
  expectedSourceHash: HASH,
  expectedPolicy: HASH,
  authorizedBy: text(128),
  reason: text(512),
}).strict();
// Offline operator only. One graph lock spans the historical proof and atomic journal decision.
export async function retireQueuedTurn(
  owner: GraphologyStorage,
  python: VerifiedDeferredPython,
  value: unknown,
) {
  const input = queuedInput.parse(value);
  const filename = existingSidecar(owner);
  if (!filename) throw Error('journal required');
  return owner.readDeferredOwnedSnapshotV1(
    (graph) => {
      assertAutomaticBindingRegistryIntegrity(graph);
      const current = findAutomaticBinding(
        graph,
        input.namespace,
        input.issuer,
        input.actorReference,
      );
      if (
        !current ||
        current.fingerprint !== input.currentFingerprint ||
        canonical(retiredQueuedReference(current, input.historicalBinding.revision)) !==
          canonical(input.historicalBinding)
      )
        throw Error('retirement unproven');
      const store = storeOf(owner);
      if (opsFor(graph, store, input, input.turn).length)
        throw Error('existing graph operation requires reconciliation');
      const authority = {
        store,
        namespace: input.namespace,
        issuer: input.issuer,
        actor: input.actorReference,
        ...input.historicalBinding,
      };
      return journalCommand(python, filename, { operation: 'retireQueued', authority, input });
    },
    { operation: 'retire_queued_turn' },
  );
}
