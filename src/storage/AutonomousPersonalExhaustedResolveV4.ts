/**
 * Explicit operator resolution of an EXHAUSTED V4 human operation (plan087 R87).
 *
 * Only an operation that the deferred worker can never process again is eligible: version 4, role human, state
 * `leased`, generation = AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4 (a verified resume lease), no terminal, and a
 * lease that has EXPIRED on the backend clock. The operation must match the operator's expected operationId and the
 * CURRENT active binding of its namespace/issuer/actor (bindingId, revision, subjectId, fingerprint). Everything else
 * (queued/live/committed/cancelled/foreign/revoked/older generation) is refused with no write.
 *
 * The write is the EXISTING V4 cancelled terminal (`kind: 'cancelled'`, acceptedCoverage `none`) plus one `cancelled`
 * attempt whose hash is derived from the operator audit. The stored source episode, operationId, sourceId, descriptor,
 * binding and every earlier attempt are unchanged. No extraction, no requeue, no new generation and no permission is
 * granted. A repeat on the already-cancelled operation returns the SAME immutable terminal receipt (no write), so a
 * lost acknowledgement is recoverable idempotently. Pure DATA function shared by both IGraphStorage backends.
 */
import { z } from 'zod';
import type { GraphData } from '../schemas';
import { AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4 } from '../schemas/AutonomousPersonalCaptureAdmissionV4.schema';
import { AUTOMATIC_LEDGER_LIMITS } from '../schemas/AutomaticLedgerPrimitives.schema';
import {
  AutonomousPersonalCancelledReceiptV4OwnedDataSchema,
  AutonomousPersonalOperationV4OwnedDataSchema,
  type AutonomousPersonalOperationV4,
} from '../schemas/AutonomousPersonalOperationV4.schema';
import { isVerifiedLeasedResumeV4 } from '../schemas/AutonomousPersonalResumeV4.schema';
import { hashAutonomousPersonalDescriptorV4 } from '../schemas/AutonomousPersonalDescriptorV4.schema';
import { validateAutomaticCaptureCandidate } from './AutomaticCaptureCapacity';
import {
  assertAutomaticBindingIdentity,
  assertAutomaticBindingRegistryIntegrity,
  assertAutomaticLedgerSourceIntegrity,
  deriveAutomaticBindingHistoricalReference,
  findAutomaticBinding,
} from './AutomaticIdentity';
import { cloneBoundedAutomaticCaptureJson } from './BoundedAutomaticCaptureJson';
import { parseLosslessAutomaticCaptureGraph } from './LosslessAutomaticCaptureGraph';

const HASH = z.string().regex(/^[a-f0-9]{64}$/u);
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0);

export const AutonomousPersonalExhaustedResolveV4RequestSchema = z
  .object({
    namespace: text(128),
    issuer: text(256),
    actorReference: text(512),
    turn: text(512),
    operationId: z.string().uuid(),
    binding: z
      .object({
        bindingId: z.string().uuid(),
        revision: z.number().int().min(1).max(2147483647),
        subjectId: z.string().uuid(),
        fingerprint: HASH,
      })
      .strict(),
    /** sha256 of the canonical operator audit; becomes the `cancelled` attempt hash. */
    attemptHash: HASH,
  })
  .strict();
export type AutonomousPersonalExhaustedResolveV4Request = z.infer<
  typeof AutonomousPersonalExhaustedResolveV4RequestSchema
>;

export type AutonomousPersonalExhaustedResolveV4RefusalReason =
  | 'invalid_input'
  | 'unsupported_mode'
  | 'store_integrity'
  | 'binding_inactive'
  | 'binding_mismatch'
  | 'operation_not_found'
  | 'operation_ambiguous'
  | 'operation_mismatch'
  | 'not_exhausted'
  | 'lease_live'
  | 'already_terminal'
  | 'conflict'
  | 'clock_regression'
  | 'capacity'
  | 'current_binding_changed'
  | 'historical_binding_unproven';

export type AutonomousPersonalCancelledReceiptV4 = z.infer<
  typeof AutonomousPersonalCancelledReceiptV4OwnedDataSchema
>;

export type AutonomousPersonalExhaustedResolveV4Result =
  | {
      readonly kind: 'cancelled';
      /** true: this call did not write; the operation already carried this exact receipt. */
      readonly replay: boolean;
      readonly operationId: string;
      readonly sourceId: string;
      readonly generation: number;
      readonly terminalReceipt: AutonomousPersonalCancelledReceiptV4;
    }
  | {
      readonly kind: 'refused';
      readonly reason: AutonomousPersonalExhaustedResolveV4RefusalReason;
    };

export type AutonomousPersonalExhaustedResolveV4Preparation =
  | {
      readonly kind: 'prepared';
      readonly graph: GraphData;
      readonly result: AutonomousPersonalExhaustedResolveV4Result;
    }
  | { readonly kind: 'no_write'; readonly result: AutonomousPersonalExhaustedResolveV4Result };

const refused = (
  reason: AutonomousPersonalExhaustedResolveV4RefusalReason,
): AutonomousPersonalExhaustedResolveV4Preparation => ({
  kind: 'no_write',
  result: Object.freeze({ kind: 'refused', reason }),
});

export function parseAutonomousPersonalExhaustedResolveV4Request(
  value: unknown,
): AutonomousPersonalExhaustedResolveV4Request | null {
  try {
    const parsed = AutonomousPersonalExhaustedResolveV4RequestSchema.safeParse(
      cloneBoundedAutomaticCaptureJson(value, 'beginRequest'),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Fresh graph (read inside the backend's write transaction/lock) + backend clock -> exactly one write or none.
 */
export function prepareAutonomousPersonalExhaustedResolveV4(
  graphValue: GraphData,
  requestValue: unknown,
  context: { readonly storeHash: string; readonly backendNow: string },
  check: () => void = () => {},
): AutonomousPersonalExhaustedResolveV4Preparation {
  check();
  const request = parseAutonomousPersonalExhaustedResolveV4Request(requestValue);
  if (!request) return refused('invalid_input');
  const now = Date.parse(context.backendNow);
  if (!/^[a-f0-9]{64}$/u.test(context.storeHash) || !Number.isFinite(now))
    return refused('invalid_input');
  let graph: GraphData;
  try {
    graph = parseLosslessAutomaticCaptureGraph(graphValue);
    assertAutomaticLedgerSourceIntegrity(graph);
    assertAutomaticBindingRegistryIntegrity(graph, check);
  } catch {
    return refused('store_integrity');
  }
  check();

  // Current binding (never a caller-supplied one): active, identical to the request.
  const binding = findAutomaticBinding(
    graph,
    request.namespace,
    request.issuer,
    request.actorReference,
    check,
  );
  if (!binding || binding.state !== 'active') return refused('binding_inactive');
  const current = {
    bindingId: binding.bindingId,
    revision: binding.revision,
    subjectId: binding.subjectId,
    fingerprint: binding.fingerprint,
  };
  if (JSON.stringify(current) !== JSON.stringify(request.binding))
    return refused('binding_mismatch');
  try {
    assertAutomaticBindingIdentity(
      graph,
      request.namespace,
      request.issuer,
      request.actorReference,
      current,
      check,
    );
  } catch {
    return refused('binding_mismatch');
  }

  const all = (graph.automatic_operations_v1?.operations ?? []) as unknown[];
  const matches = all.filter((value) => {
    const op = value as { version?: unknown; identity?: Record<string, unknown> };
    return (
      op.version === 4 &&
      op.identity?.storeHash === context.storeHash &&
      op.identity.namespace === request.namespace &&
      op.identity.issuer === request.issuer &&
      op.identity.actorReference === request.actorReference &&
      op.identity.turn === request.turn &&
      op.identity.role === 'human'
    );
  });
  if (matches.length === 0) return refused('operation_not_found');
  if (matches.length !== 1) return refused('operation_ambiguous');
  const parsed = AutonomousPersonalOperationV4OwnedDataSchema.safeParse(matches[0]);
  if (!parsed.success) return refused('store_integrity');
  const operation: AutonomousPersonalOperationV4 = parsed.data;
  if (operation.operationId !== request.operationId) return refused('operation_mismatch');
  if (JSON.stringify(operation.identity.binding) !== JSON.stringify(current))
    return refused('binding_mismatch');
  return prepareExhaustedCancel(
    graph,
    operation,
    request.attemptHash,
    now,
    context.backendNow,
    check,
  );
}

/** Shared fenced cancel of one identified operation (state/generation/lease/replay rules unchanged from R87). */
function prepareExhaustedCancel(
  graph: GraphData,
  operation: AutonomousPersonalOperationV4,
  attemptHash: string,
  now: number,
  backendNow: string,
  check: () => void,
): AutonomousPersonalExhaustedResolveV4Preparation {
  const source = graph.episodes.filter((episode) => episode.uuid === operation.identity.sourceId);
  if (source.length !== 1) return refused('store_integrity');

  if (operation.state === 'cancelled') {
    // Lost-ACK replay: only the receipt this resolution writes (cancelled attempt with the same audit hash).
    const receipt = AutonomousPersonalCancelledReceiptV4OwnedDataSchema.safeParse(
      operation.terminalReceipt,
    );
    const last = operation.attempts[operation.attempts.length - 1];
    if (
      !receipt.success ||
      operation.generation !== AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4 ||
      !last ||
      last.disposition !== 'cancelled' ||
      last.attemptHash !== attemptHash ||
      last.at !== receipt.data.terminalAt
    )
      return refused('already_terminal');
    return {
      kind: 'no_write',
      result: Object.freeze({
        kind: 'cancelled',
        replay: true,
        operationId: operation.operationId,
        sourceId: operation.identity.sourceId,
        generation: operation.generation,
        terminalReceipt: receipt.data,
      }),
    };
  }
  if (operation.state !== 'leased') return refused('already_terminal');
  if (operation.generation !== AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4)
    return refused('not_exhausted');
  if (!isVerifiedLeasedResumeV4(operation)) return refused('conflict');
  if (now < Date.parse(operation.lastObservedAt)) return refused('clock_regression');
  if (now < Date.parse(operation.lease.expiresAt)) return refused('lease_live');
  if (
    operation.auditTruncated === true ||
    operation.attempts.length + 1 > AUTOMATIC_LEDGER_LIMITS.attemptsPerOperation ||
    operation.attempts.some((attempt) => attempt.attemptHash === attemptHash)
  )
    return refused('capacity');

  const terminal = AutonomousPersonalCancelledReceiptV4OwnedDataSchema.safeParse({
    version: 4,
    kind: 'cancelled',
    operationId: operation.operationId,
    sourceId: operation.identity.sourceId,
    sourceHash: operation.identity.sourceHash,
    descriptorHash: hashAutonomousPersonalDescriptorV4(operation.descriptor),
    policyFingerprint: operation.descriptor.policy.fingerprint,
    terminalAt: backendNow,
    acceptedCoverage: 'none',
  });
  if (!terminal.success) return refused('capacity');
  const base = { ...operation } as Record<string, unknown>;
  delete base.lease;
  const cancelled = AutonomousPersonalOperationV4OwnedDataSchema.safeParse({
    ...base,
    state: 'cancelled',
    lastObservedAt: backendNow,
    attempts: [
      ...operation.attempts,
      { attemptHash: attemptHash, at: backendNow, disposition: 'cancelled' },
    ],
    terminalReceipt: terminal.data,
  });
  if (!cancelled.success) return refused('capacity');
  check();
  const candidate = validateAutomaticCaptureCandidate(
    {
      ...graph,
      automatic_operations_v1: {
        version: 1,
        operations: graph.automatic_operations_v1!.operations.map((item) =>
          (item as { operationId?: unknown }).operationId === operation.operationId
            ? (cancelled.data as unknown as typeof item)
            : item,
        ),
      },
    },
    check,
  );
  if (!candidate) return refused('capacity');
  return {
    kind: 'prepared',
    graph: candidate,
    result: Object.freeze({
      kind: 'cancelled',
      replay: false,
      operationId: operation.operationId,
      sourceId: operation.identity.sourceId,
      generation: operation.generation,
      terminalReceipt: terminal.data,
    }),
  };
}

const BindingReferenceSchema = z
  .object({
    bindingId: z.string().uuid(),
    revision: z.number().int().min(1).max(2147483647),
    subjectId: z.string().uuid(),
    fingerprint: HASH,
  })
  .strict();

/**
 * plan087 R88 strict variant: an exhausted operation admitted under an EARLIER revision of the same binding that was
 * since reassigned. The existing variant above is unchanged (it still requires the operation binding to equal the
 * current active binding). This variant requires, on the fresh graph:
 *   - the current binding is active and equal to `currentBinding` (any later change refuses);
 *   - `historicalBinding` is PROVEN from the current record's audit chain (deriveAutomaticBindingHistoricalReference),
 *     has the same bindingId and a strictly earlier revision;
 *   - the operation (expected operationId) carries exactly `historicalBinding`.
 * The write is the same cancelled terminal as above. The operation identity, binding, source and provenance are not
 * rewritten to the new binding; nothing is extracted, requeued or exposed to the current subject. `attemptHash` binds
 * the operator audit WITHOUT the current reference, so a lost acknowledgement can be completed after a later revision
 * (the current reference is re-proven freshly every time).
 */
export const AutonomousPersonalRetiredBindingResolveV4RequestSchema = z
  .object({
    namespace: text(128),
    issuer: text(256),
    actorReference: text(512),
    turn: text(512),
    operationId: z.string().uuid(),
    historicalBinding: BindingReferenceSchema,
    currentBinding: BindingReferenceSchema,
    attemptHash: HASH,
  })
  .strict();

export function prepareAutonomousPersonalRetiredBindingResolveV4(
  graphValue: GraphData,
  requestValue: unknown,
  context: { readonly storeHash: string; readonly backendNow: string },
  check: () => void = () => {},
): AutonomousPersonalExhaustedResolveV4Preparation {
  check();
  let request: z.infer<typeof AutonomousPersonalRetiredBindingResolveV4RequestSchema>;
  try {
    const parsedRequest = AutonomousPersonalRetiredBindingResolveV4RequestSchema.safeParse(
      cloneBoundedAutomaticCaptureJson(requestValue, 'beginRequest'),
    );
    if (!parsedRequest.success) return refused('invalid_input');
    request = parsedRequest.data;
  } catch {
    return refused('invalid_input');
  }
  const now = Date.parse(context.backendNow);
  if (!/^[a-f0-9]{64}$/u.test(context.storeHash) || !Number.isFinite(now))
    return refused('invalid_input');
  let graph: GraphData;
  try {
    graph = parseLosslessAutomaticCaptureGraph(graphValue);
    assertAutomaticLedgerSourceIntegrity(graph);
    assertAutomaticBindingRegistryIntegrity(graph, check);
  } catch {
    return refused('store_integrity');
  }
  check();
  const record = findAutomaticBinding(
    graph,
    request.namespace,
    request.issuer,
    request.actorReference,
    check,
  );
  if (!record || record.state !== 'active') return refused('binding_inactive');
  const current = {
    bindingId: record.bindingId,
    revision: record.revision,
    subjectId: record.subjectId,
    fingerprint: record.fingerprint,
  };
  if (JSON.stringify(current) !== JSON.stringify(request.currentBinding))
    return refused('current_binding_changed');
  try {
    assertAutomaticBindingIdentity(
      graph,
      request.namespace,
      request.issuer,
      request.actorReference,
      current,
      check,
    );
  } catch {
    return refused('current_binding_changed');
  }
  const historical = deriveAutomaticBindingHistoricalReference(
    record,
    request.historicalBinding.revision,
  );
  if (!historical || JSON.stringify(historical) !== JSON.stringify(request.historicalBinding))
    return refused('historical_binding_unproven');

  const matches = ((graph.automatic_operations_v1?.operations ?? []) as unknown[]).filter(
    (value) => {
      const op = value as { version?: unknown; identity?: Record<string, unknown> };
      return (
        op.version === 4 &&
        op.identity?.storeHash === context.storeHash &&
        op.identity.namespace === request.namespace &&
        op.identity.issuer === request.issuer &&
        op.identity.actorReference === request.actorReference &&
        op.identity.turn === request.turn &&
        op.identity.role === 'human'
      );
    },
  );
  if (matches.length === 0) return refused('operation_not_found');
  if (matches.length !== 1) return refused('operation_ambiguous');
  const parsed = AutonomousPersonalOperationV4OwnedDataSchema.safeParse(matches[0]);
  if (!parsed.success) return refused('store_integrity');
  const operation: AutonomousPersonalOperationV4 = parsed.data;
  if (operation.operationId !== request.operationId) return refused('operation_mismatch');
  if (JSON.stringify(operation.identity.binding) !== JSON.stringify(historical))
    return refused('binding_mismatch');
  return prepareExhaustedCancel(
    graph,
    operation,
    request.attemptHash,
    now,
    context.backendNow,
    check,
  );
}
