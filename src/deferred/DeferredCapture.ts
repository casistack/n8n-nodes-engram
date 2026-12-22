import { nativeEnabled, verifyPersonal } from './NativeAuthorisation';
import { createHash as sourceHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';
import type { IExecuteFunctions } from 'n8n-workflow';
import { z } from 'zod';
import { hashAutomaticCaptureV2 } from '../schemas/AutomaticCapture.schema';
import { AutomaticBindingReferenceSchema } from '../schemas/AutomaticMemory.schema';
import { AutonomousPersonalBeginV4RequestOwnedDataSchema } from '../schemas/AutonomousPersonalBeginV4.schema';
import {
  AutonomousPersonalDescriptorV4InputOwnedDataSchema,
  compileAutonomousPersonalDescriptorV4,
  hashAutonomousPersonalDescriptorV4,
} from '../schemas/AutonomousPersonalDescriptorV4.schema';
import type { GraphData } from '../schemas';
import {
  assertAutomaticBindingIdentity,
  assertAutomaticBindingRegistryIntegrity,
  findAutomaticBinding,
} from '../storage/AutomaticIdentity';
import { AUTOMATIC_LEDGER_LIMITS } from '../schemas/AutomaticLedgerPrimitives.schema';
import { hashAutonomousPersonalStableRequestV4 } from '../storage/AutonomousPersonalCaptureBeginV4';
import {
  completeNativeAutonomousPersonalCaptureV4,
  consumeAutonomousPersonalOriginalTurnV4,
} from '../storage/AutonomousPersonalNativeCompletionV4';
import { cloneBoundedAutomaticCaptureJson } from '../storage/BoundedAutomaticCaptureJson';
import { DEFERRED_SIDECAR_SUFFIX } from '../storage/DeferredSidecarGuard';
import { runWithDeferredWorkerPersistScope } from '../storage/DeferredSnapshotToken';
import type { GraphologyStorage } from '../storage/GraphologyStorage';
import { readNativeAutonomousPersonalCaptureConfigV4 } from '../utils/AutonomousPersonalCaptureNativeConfigV4';
import { checkAutonomousPersonalEntryLiveV1 } from '../utils/AutonomousPersonalExecutionEntryV1';
import type { AdmittedDeferredStore } from './DeferredAdmission';
import {
  assertDeferredPythonUnchanged,
  DEFERRED_CHILD_ENV,
  DEFERRED_PYTHON_DIR,
  type VerifiedDeferredPython,
} from './DeferredPython';
import { runWithDeferredWorkerConfig } from './DeferredWorkerConfigHook';
import {
  AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4,
  isAutonomousPersonalRetryableProviderReasonV4,
} from '../schemas/AutonomousPersonalResumeV4.schema';
import {
  createAutonomousPersonalWorkerScopeV4,
  readAutonomousPersonalWorkerScopeOutcomeV4,
  runInAutonomousPersonalWorkerScopeV4,
  type AutonomousPersonalResumeGrantV4,
  type AutonomousPersonalWorkerScopeOutcomeV4,
} from '../storage/AutonomousPersonalWorkerScopeV4';

/**
 * Deferred capture ADMISSION and WORKER (TS port of the qualified candidate23 deferred-admission.js, deferred-grant.js,
 * prepare-worker-request.js, binding-ref.js, worker-scope.js and worker-driver-core.js).
 *
 * Admission output is DATA only: a queued acknowledgement, never a V4 receipt, sourceId, accepted fact or Memory
 * permission. The worker is an explicit Admin operation (no background scheduler): it claims one queued job, re-checks
 * authority and journal lease under the graph lock, runs the unchanged native capture with the admitted request, and
 * confirms every committed graph replacement against the admitted request and the journal before the rename.
 */
export const DEFERRED_CAPTURE_MODE_PARAMETER = 'automaticDeferredMode';
export const DEFERRED_CAPTURE_MODE = 'deferred';
/** The worker is a captureHuman node in worker mode: the native configuration stays the qualified capture config. */
export const DEFERRED_WORKER_MODE = 'worker';
export const DEFERRED_CAPTURE_OPERATION = 'captureHuman';
export const ACTIVATED_REFUSED =
  'Engram refused this operation: the store has deferred memory data. Enable Deferred Capture or use the deferred lifecycle operations.';
const WORKER_COMMAND = path.join(DEFERRED_PYTHON_DIR, 'worker-command.py');

type Ctx = Pick<IExecuteFunctions, 'getNode'>;

function own(ctx: Ctx): ((name: string) => unknown) | null {
  const parameters = ctx.getNode()?.parameters;
  if (parameters === null || typeof parameters !== 'object' || types.isProxy(parameters))
    return null;
  return (name) => {
    const descriptor = Object.getOwnPropertyDescriptor(parameters, name);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  };
}

/** Own-data raw opt-in only; absent/disabled/inherited/accessor/proxy => the existing path untouched. */
export function isDeferredCaptureSelected(ctx: Ctx): boolean {
  try {
    const p = own(ctx);
    return (
      !!p &&
      p(DEFERRED_CAPTURE_MODE_PARAMETER) === DEFERRED_CAPTURE_MODE &&
      p('resource') === 'automaticMemory' &&
      p('operation') === DEFERRED_CAPTURE_OPERATION
    );
  } catch {
    return false;
  }
}

export function isDeferredWorkerSelected(ctx: Ctx): boolean {
  try {
    const p = own(ctx);
    return (
      !!p &&
      p(DEFERRED_CAPTURE_MODE_PARAMETER) === DEFERRED_WORKER_MODE &&
      p('resource') === 'automaticMemory' &&
      p('operation') === DEFERRED_CAPTURE_OPERATION
    );
  } catch {
    return false;
  }
}

/**
 * Fail-closed activation guard for an Admin item. 'deferred' | 'worker' | 'legacy'; throws when refused. An activated
 * store refuses every other Admin operation (graph-only operations would omit or orphan queued data); lifecycle
 * operations route before this guard.
 */
export function activationRoute(
  ctx: Ctx,
  persistPath: string,
  exists: (file: string) => boolean = fs.existsSync,
): 'deferred' | 'worker' | 'legacy' {
  if (isDeferredWorkerSelected(ctx)) return 'worker';
  if (isDeferredCaptureSelected(ctx)) return 'deferred';
  if (exists(persistPath + DEFERRED_SIDECAR_SUFFIX)) throw new Error(ACTIVATED_REFUSED);
  return 'legacy';
}

// ---------------------------------------------------------------------------------------------------------------
// One-use native admission grant (bound to the exact ctx and storage owner; burned before any recheck).

interface BindingRef {
  readonly bindingId: string;
  readonly revision: number;
  readonly subjectId: string;
  readonly fingerprint: string;
}
interface CaptureRequest {
  readonly namespace: string;
  readonly issuer: string;
  readonly actorReference: string;
  readonly turn: string;
  readonly settings: unknown;
  readonly source: { content: string; eventTime: { mode: string; value?: string } };
}
export interface CaptureAuthority extends BindingRef {
  readonly store: string;
  readonly namespace: string;
  readonly issuer: string;
  readonly actor: string;
}

const GRANT_REFUSED = 'deferred admission grant refused';
const grantRecords = new WeakMap<
  object,
  {
    ctx: object;
    owner: object;
    store: string;
    namespace: string;
    issuer: string;
    actor: string;
    ref: BindingRef;
    used: { value: boolean };
  }
>();
const isLiveObject = (value: unknown): value is object =>
  value !== null && typeof value === 'object' && !types.isProxy(value);
const grantFail = (): never => {
  throw new Error(GRANT_REFUSED);
};

class RevokedBindingError extends Error {}
export class DeferredWorkerRevokedError extends Error {}

function freshBinding(graph: GraphData, request: CaptureRequest): BindingRef {
  assertAutomaticBindingRegistryIntegrity(graph);
  const binding = findAutomaticBinding(
    graph,
    request.namespace,
    request.issuer,
    request.actorReference,
  );
  if (binding?.state === 'revoked') throw new RevokedBindingError('deferred binding inactive');
  if (!binding || binding.state !== 'active') throw new Error('deferred binding inactive');
  const ref = {
    bindingId: binding.bindingId,
    revision: binding.revision,
    subjectId: binding.subjectId,
    fingerprint: binding.fingerprint,
  };
  assertAutomaticBindingIdentity(
    graph,
    request.namespace,
    request.issuer,
    request.actorReference,
    ref,
  );
  return ref;
}

function mintGrant(
  ctx: object,
  owner: GraphologyStorage,
  graph: GraphData,
  request: CaptureRequest,
): object {
  if (!isLiveObject(ctx) || !isLiveObject(owner) || !isLiveObject(graph) || !isLiveObject(request))
    grantFail();
  const store = owner.getNativeAutomaticCaptureStoreIdentityV4();
  if (typeof store !== 'string' || !/^[a-f0-9]{64}$/.test(store)) return grantFail();
  const ref = freshBinding(graph, request);
  const token = Object.freeze(Object.create(null) as object);
  grantRecords.set(
    token,
    Object.freeze({
      ctx,
      owner,
      store,
      namespace: request.namespace,
      issuer: request.issuer,
      actor: request.actorReference,
      ref: Object.freeze(ref),
      used: { value: false },
    }),
  );
  return token;
}

function consumeGrant(
  token: unknown,
  ctx: object,
  owner: GraphologyStorage,
  graph: GraphData,
  request: CaptureRequest,
): CaptureAuthority {
  if (!isLiveObject(token) || Object.getPrototypeOf(token) !== null || !Object.isFrozen(token))
    grantFail();
  const record = grantRecords.get(token as object);
  if (!record || record.used.value) return grantFail();
  record.used.value = true; // burned before any further check
  if (record.ctx !== ctx || record.owner !== owner) grantFail();
  if (owner.getNativeAutomaticCaptureStoreIdentityV4() !== record.store) grantFail();
  if (
    request.namespace !== record.namespace ||
    request.issuer !== record.issuer ||
    request.actorReference !== record.actor
  )
    grantFail();
  const now = freshBinding(graph, request);
  if (
    !(['bindingId', 'revision', 'subjectId', 'fingerprint'] as const).every(
      (k) => now[k] === record.ref[k],
    )
  )
    grantFail();
  grantRecords.delete(token as object);
  return Object.freeze({
    store: record.store,
    namespace: record.namespace,
    issuer: record.issuer,
    actor: record.actor,
    ...record.ref,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Pure DATA preparation of the queued request record. No native origin, lease, backend or continuation authority.

const isoTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const DeferredRequestRecordSchema = z
  .object({
    version: z.literal('lab-deferred-request-1'),
    admittedAt: isoTime,
    request: AutonomousPersonalBeginV4RequestOwnedDataSchema,
    requestHash: z.string().regex(/^[a-f0-9]{64}$/),
    policyHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type DeferredRequestRecord = z.infer<typeof DeferredRequestRecordSchema>;
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value as Record<string, unknown>).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};
const policyOf = (settings: unknown): string =>
  hashAutonomousPersonalDescriptorV4(compileAutonomousPersonalDescriptorV4(settings as never));
/** R126: journal claim lease = the graph lease bound for the same validated descriptor, floored at the
 * historical 90000 ms (unchanged for D <= 60000), capped at the graph maximum 180000. The descriptor
 * deadline is bound to the claimed job through the policy hash; it is never read from caller fields. */
export const DEFERRED_CLAIM_LEASE_MIN_MS = 90_000;
export function deferredClaimLeaseMs(settings: unknown): number {
  const deadline = compileAutonomousPersonalDescriptorV4(settings as never).invocationDeadlineMs;
  const lease = Math.min(
    AUTOMATIC_LEDGER_LIMITS.maxLeaseMs,
    Math.max(DEFERRED_CLAIM_LEASE_MIN_MS, deadline + AUTOMATIC_LEDGER_LIMITS.storageGraceMs),
  );
  if (
    !Number.isSafeInteger(lease) ||
    lease < DEFERRED_CLAIM_LEASE_MIN_MS ||
    lease > AUTOMATIC_LEDGER_LIMITS.maxLeaseMs
  )
    throw new Error('deferred claim lease');
  return lease;
}
const requestDigest = (request: unknown): string =>
  hashAutomaticCaptureV2({ domain: 'lab-deferred-request-1', request } as never);

export function prepareAdmissionRecord(
  requestValue: unknown,
  admittedAtValue: string,
): DeferredRequestRecord {
  const request = AutonomousPersonalBeginV4RequestOwnedDataSchema.parse(
    cloneBoundedAutomaticCaptureJson(requestValue, 'beginRequest'),
  ) as unknown as { source: { eventTime: { mode: string; value?: string } } };
  const admittedAt = isoTime.parse(admittedAtValue);
  if (request.source.eventTime.mode === 'first_capture')
    request.source.eventTime = { mode: 'explicit', value: admittedAt };
  const owned = AutonomousPersonalBeginV4RequestOwnedDataSchema.parse(request);
  return deepFreeze(
    DeferredRequestRecordSchema.parse({
      version: 'lab-deferred-request-1',
      admittedAt,
      request: owned,
      requestHash: requestDigest(owned),
      policyHash: policyOf((owned as { settings: unknown }).settings),
    }),
  );
}

export function prepareWorkerRequest(recordValue: unknown, currentSettingsValue: unknown) {
  const record = DeferredRequestRecordSchema.parse(
    cloneBoundedAutomaticCaptureJson(recordValue, 'beginRequest'),
  );
  const current = AutonomousPersonalDescriptorV4InputOwnedDataSchema.parse(
    cloneBoundedAutomaticCaptureJson(currentSettingsValue, 'beginRequest'),
  );
  const request = record.request as unknown as CaptureRequest;
  if (request.source.eventTime.mode !== 'explicit') throw new Error('source time unresolved');
  if (requestDigest(record.request) !== record.requestHash)
    throw new Error('source request changed');
  if (policyOf(request.settings) !== record.policyHash || policyOf(current) !== record.policyHash)
    throw new Error('policy changed');
  return deepFreeze(AutonomousPersonalBeginV4RequestOwnedDataSchema.parse(record.request));
}

// ---------------------------------------------------------------------------------------------------------------
// Worker scope: the fixed journal command path, config substitution and the persist assertion.

interface ClaimTicket {
  readonly stream: unknown;
  readonly event: unknown;
  readonly sequence: unknown;
  readonly token: unknown;
  readonly record: DeferredRequestRecord;
  readonly prepared: unknown;
}
interface Scope {
  readonly ctx: object;
  readonly owner: GraphologyStorage;
  readonly python: VerifiedDeferredPython;
  readonly filename: string;
  readonly policy: string;
  readonly nativeContext?: { instance: unknown; workflow: unknown; execution: unknown };
  ticket: ClaimTicket | null;
  authority: CaptureAuthority | null;
}

function workerCommand(
  scope: Scope,
  operation: string,
  extra: Record<string, unknown> = {},
): unknown {
  if (scope.ctx) checkAutonomousPersonalEntryLiveV1();
  const ticket = scope.ticket
    ? {
        stream: scope.ticket.stream,
        event: scope.ticket.event,
        sequence: scope.ticket.sequence,
        token: scope.ticket.token,
      }
    : null;
  const request = {
    operation,
    filename: scope.filename,
    authority: scope.authority,
    ticket,
    now: Date.now(),
    policy: scope.policy,
    ...extra,
  };
  const executable = assertDeferredPythonUnchanged(scope.python);
  const result = spawnSync(executable, ['-B', WORKER_COMMAND], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 1048576,
    env: DEFERRED_CHILD_ENV,
  });
  if (result.error || result.status !== 0) throw new Error('deferred journal rejected');
  const parsed = JSON.parse(result.stdout) as { ok?: unknown; result?: unknown };
  if (parsed.ok !== true) throw new Error('deferred journal unconfirmed');
  if (scope.ctx) checkAutonomousPersonalEntryLiveV1();
  return parsed.result;
}

function expectedBeginHash(scope: Scope): string {
  const request = scope.ticket!.record.request as unknown as CaptureRequest;
  const a = scope.authority!;
  return hashAutonomousPersonalStableRequestV4({
    request,
    context: {
      storeHash: a.store,
      namespace: a.namespace,
      issuer: a.issuer,
      actorReference: a.actor,
      turn: request.turn,
      binding: {
        bindingId: a.bindingId,
        revision: a.revision,
        subjectId: a.subjectId,
        fingerprint: a.fingerprint,
      },
      instance: scope.nativeContext!.instance,
      workflow: scope.nativeContext!.workflow,
      execution: scope.nativeContext!.execution,
    },
  });
}

function wrapConfigFor(scope: Scope) {
  return (ctx: unknown, config: unknown): unknown => {
    const ready = config as { kind?: unknown; request?: { settings?: unknown } };
    if (scope.ctx !== ctx || ready.kind !== 'ready') throw new Error('deferred foreign config');
    const request = prepareWorkerRequest(
      scope.ticket!.record,
      ready.request!.settings,
    ) as unknown as CaptureRequest;
    if (
      request.namespace !== scope.authority!.namespace ||
      request.issuer !== scope.authority!.issuer ||
      request.actorReference !== scope.authority!.actor
    )
      throw new Error('deferred actor mismatch');
    return Object.freeze({ ...(config as object), request });
  };
}

function assertPersistFor(scope: Scope) {
  return (owner: object, persistPath: string | undefined, payload: string, target: string) => {
    if (owner !== scope.owner) throw new Error('deferred foreign owner');
    if (target !== persistPath) return; // backups are not a committed graph effect
    const request = scope.ticket!.record.request as unknown as CaptureRequest;
    const graph = JSON.parse(payload) as GraphData;
    const ops = (graph.automatic_operations_v1?.operations ?? []).filter((op) => {
      const o = op as unknown as {
        version: number;
        identity: Record<string, unknown>;
      };
      return (
        o.version === 4 &&
        o.identity.namespace === request.namespace &&
        o.identity.issuer === request.issuer &&
        o.identity.actorReference === request.actorReference &&
        o.identity.turn === request.turn &&
        o.identity.role === 'human'
      );
    }) as unknown as Array<{
      identity: Record<string, unknown> & { binding: unknown; sourceId: string };
      beginCallHash: string;
      descriptor: unknown;
    }>;
    assert.equal(ops.length, 1, 'deferred source operation mismatch');
    const op = ops[0];
    assert.equal(op.identity.storeHash, scope.authority!.store, 'deferred store mismatch');
    assert.equal(op.beginCallHash, expectedBeginHash(scope), 'deferred request mismatch');
    const source = graph.episodes.find((episode) => episode.uuid === op.identity.sourceId);
    assert.ok(source);
    assert.equal(source.content, request.source.content);
    assert.equal(source.reference_time, request.source.eventTime.value);
    assert.deepEqual(ownBindingReference(op.identity.binding), {
      bindingId: scope.authority!.bindingId,
      revision: scope.authority!.revision,
      subjectId: scope.authority!.subjectId,
      fingerprint: scope.authority!.fingerprint,
    });
    assert.equal(hashAutonomousPersonalDescriptorV4(op.descriptor as never), scope.policy);
    workerCommand(scope, 'assert');
  };
}

/** Own enumerable data props, exactly 4 keys, null/Object prototype, no proxy, strict existing schema. */
export function ownBindingReference(value: unknown): BindingRef {
  const message = 'deferred binding reference invalid';
  if (value === null || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value))
    throw new Error(message);
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) throw new Error(message);
  const keys = Reflect.ownKeys(value);
  const KEYS = ['bindingId', 'revision', 'subjectId', 'fingerprint'];
  if (keys.length !== KEYS.length || !KEYS.every((key) => keys.includes(key)))
    throw new Error(message);
  const plain: Record<string, unknown> = {};
  for (const key of KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || descriptor.enumerable !== true)
      throw new Error(message);
    plain[key] = descriptor.value;
  }
  const parsed = AutomaticBindingReferenceSchema.safeParse(plain);
  if (!parsed.success) throw new Error(message);
  return {
    bindingId: parsed.data.bindingId,
    revision: parsed.data.revision,
    subjectId: parsed.data.subjectId,
    fingerprint: parsed.data.fingerprint,
  };
}

const persistPathOf = (owner: GraphologyStorage): string => {
  const value = (owner as unknown as { persistPath?: unknown }).persistPath;
  if (typeof value !== 'string' || !path.isAbsolute(value))
    throw new Error('deferred backend unsupported');
  return value;
};

// ---------------------------------------------------------------------------------------------------------------
// Admission: queued acknowledgement only after the journal confirmed the admitted source (graph -> journal).

export interface DeferredAdmissionResult {
  readonly protocol: 'lab-deferred-admission-1';
  readonly status: 'queued';
  readonly enrichment: string;
  readonly replay: boolean;
  readonly sequence: unknown;
  readonly historyPolicyHash?: string;
  readonly admittedAt: string | null;
  readonly should_process: false;
}

export async function admitDeferredCapture(
  ctx: IExecuteFunctions,
  owner: GraphologyStorage,
  admitted: AdmittedDeferredStore,
  now: () => number = Date.now,
): Promise<DeferredAdmissionResult> {
  checkAutonomousPersonalEntryLiveV1();
  if (!isDeferredCaptureSelected(ctx)) throw new Error('deferred mode not selected');
  try {
    const config = await readNativeAutonomousPersonalCaptureConfigV4(ctx);
    if (config.kind !== 'ready') throw new Error('deferred configuration unavailable');
    const nc = config.nativeContext as {
      workflow?: unknown;
      execution?: unknown;
      instance?: unknown;
    };
    const producer = { workflow: nc?.workflow, execution: nc?.execution, instance: nc?.instance };
    if (!Object.values(producer).every((v) => typeof v === 'string' && v.length > 0))
      throw new Error('deferred producer host unavailable');
    const request = config.request as unknown as CaptureRequest;
    const record = prepareAdmissionRecord(config.request, new Date(now()).toISOString());
    const policy = policyOf(request.settings);
    if (record.policyHash !== policy) throw new Error('deferred policy mismatch');
    const scope: Scope = {
      ctx,
      owner,
      python: admitted.python,
      filename: persistPathOf(owner) + DEFERRED_SIDECAR_SUFFIX,
      policy,
      ticket: null,
      authority: null,
    };
    const result = (await owner.readDeferredOwnedSnapshotV1(
      (graph) => {
        const token = mintGrant(ctx, owner, graph, request);
        scope.authority = consumeGrant(token, ctx, owner, graph, request);
        checkAutonomousPersonalEntryLiveV1();
        const permission = nativeEnabled(ctx)
          ? verifyPersonal(
              ctx,
              scope.authority,
              request.turn,
              sourceHash('sha256').update(request.source.content).digest('hex'),
              true,
            )
          : null;
        const admission = workerCommand(scope, 'admit', {
          ...(permission ? { mixed: true } : {}),
          wire: JSON.stringify(record),
          timeOrigin: 'admission',
          producer,
        }) as { replay?: boolean };
        if (permission && admission.replay === false) permission.captured = true;
        return admission;
      },
      { operation: 'deferred_admission' },
    )) as { status?: unknown; enrichment?: unknown; replay?: unknown; seq?: unknown } | null;
    checkAutonomousPersonalEntryLiveV1();
    if (!result || result.status !== 'admitted' || typeof result.enrichment !== 'string')
      throw new Error('deferred journal unconfirmed');
    return Object.freeze({
      protocol: 'lab-deferred-admission-1' as const,
      status: 'queued' as const,
      enrichment: result.enrichment,
      replay: result.replay === true,
      sequence: result.seq,
      ...(nativeEnabled(ctx) && result.replay === false ? { historyPolicyHash: policy } : {}),
      admittedAt: result.replay === true ? null : record.admittedAt,
      should_process: false as const,
    });
  } catch (error) {
    admitted.gate.invalidate();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Worker driver: one explicit claimed job per call. Recovery confirms an already committed effect first.

function workerAuthority(
  owner: GraphologyStorage,
  graph: GraphData,
  request: CaptureRequest,
): CaptureAuthority {
  const ref = freshBinding(graph, request);
  return {
    store: owner.getNativeAutomaticCaptureStoreIdentityV4() as string,
    namespace: request.namespace,
    issuer: request.issuer,
    actor: request.actorReference,
    ...ref,
  };
}

/** Fixed retry schedule (ms) after a retryable provider outcome on attempt 1, 2, 3 (journal clamps to 15 min). */
export const DEFERRED_WORKER_BACKOFF_MS = Object.freeze([60_000, 300_000, 900_000] as const);

/**
 * `committed` is the only DURABLE terminal and is projected from the immutable graph receipt
 * (receiptKind / acceptedCoverage). `retry_scheduled` is non-terminal (the operation stays leased and
 * the journal job keeps its order); `exhausted` means attempts ran out without a durable graph terminal
 * (job failed, successor unblocked, operator may cancel); `cancelled` closes a verified cancelled op.
 */
export type DeferredWorkerResult =
  | { readonly protocol: 'lab-native-worker-1'; readonly jobStatus: 'no_claim' | 'unconfirmed' }
  | {
      readonly protocol: 'lab-native-worker-1';
      readonly jobStatus: 'committed';
      readonly sourceId: string;
      readonly sourceEventTime: string;
      readonly recovered?: true;
      readonly operationId: string;
      readonly generation: number;
      readonly durable: true;
      readonly receiptKind: string;
      readonly acceptedCoverage: string;
      readonly disposition: 'accepted' | 'source_only' | 'retry_exhausted_source_only';
    }
  | {
      readonly protocol: 'lab-native-worker-1';
      readonly jobStatus: 'retry_scheduled';
      readonly durable: false;
      readonly operationId: string;
      readonly sourceId: string;
      readonly generation: number;
      readonly reason: string;
      readonly notBefore: number;
    }
  | {
      readonly protocol: 'lab-native-worker-1';
      readonly jobStatus: 'exhausted' | 'cancelled';
      readonly durable: false;
      readonly operationId: string;
      readonly sourceId: string;
      readonly generation: number;
    };

type WorkerOp = {
  operationId: string;
  state: string;
  generation: number;
  beginCallHash: string;
  descriptor: unknown;
  terminalReceipt?: { kind: string; acceptedCoverage: string; selection?: { reason?: unknown } };
  lease?: { expiresAt: string; claimKind: string };
  identity: Record<string, unknown> & {
    sourceId: string;
    binding: unknown;
    sourceHash: string;
    descriptorHash: string;
  };
};

type Observation =
  | { kind: 'none' }
  | { kind: 'final'; result: DeferredWorkerResult }
  | { kind: 'resumable'; grant: AutonomousPersonalResumeGrantV4 }
  | { kind: 'leased_live' };

function dispositionOf(op: WorkerOp): 'accepted' | 'source_only' | 'retry_exhausted_source_only' {
  const receipt = op.terminalReceipt!;
  if (receipt.kind === 'human_autonomous_capture_committed') return 'accepted';
  if (
    receipt.kind === 'human_autonomous_source_deferred_committed' &&
    isAutonomousPersonalRetryableProviderReasonV4(receipt.selection?.reason) &&
    op.generation >= AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4
  )
    return 'retry_exhausted_source_only';
  return 'source_only';
}

export async function runDeferredWorker(
  ctx: IExecuteFunctions,
  owner: GraphologyStorage,
  admitted: AdmittedDeferredStore,
): Promise<DeferredWorkerResult> {
  try {
    checkAutonomousPersonalEntryLiveV1();
    if (!isDeferredWorkerSelected(ctx)) throw new Error('deferred mode not selected');
    const config = await readNativeAutonomousPersonalCaptureConfigV4(ctx);
    if (config.kind !== 'ready') throw new Error('deferred configuration unavailable');
    const request = config.request as unknown as CaptureRequest;
    const scope: Scope = {
      ctx,
      owner,
      python: admitted.python,
      filename: persistPathOf(owner) + DEFERRED_SIDECAR_SUFFIX,
      policy: policyOf(request.settings),
      nativeContext: config.nativeContext as Scope['nativeContext'],
      ticket: null,
      authority: null,
    };
    const claim = (await owner.readDeferredOwnedSnapshotV1(
      (graph) => {
        try {
          scope.authority = workerAuthority(owner, graph, request);
        } catch (error) {
          // Preserve refusal and gate invalidation. Only classify a verified pre-claim revocation.
          if (error instanceof RevokedBindingError)
            throw new DeferredWorkerRevokedError('deferred binding inactive');
          throw error;
        }
        return workerCommand(scope, 'claim', { leaseMs: deferredClaimLeaseMs(request.settings) });
      },
      { operation: 'deferred_worker_claim' },
    )) as ClaimTicket | null;
    if (!claim) return Object.freeze({ protocol: 'lab-native-worker-1', jobStatus: 'no_claim' });
    scope.ticket = claim;
    prepareWorkerRequest(claim.record, request.settings);
    const claimed = claim.record.request as unknown as CaptureRequest;
    const expectedBinding = () => ({
      bindingId: scope.authority!.bindingId,
      revision: scope.authority!.revision,
      subjectId: scope.authority!.subjectId,
      fingerprint: scope.authority!.fingerprint,
    });
    /**
     * Under the graph lock and the current journal fence: classify the claimed turn's V4 operation
     * and apply exactly one fenced journal disposition. `retry` is the worker-scope retryable data of
     * the attempt that just ran (never read from the graph or the caller).
     */
    const observe = async (retry: AutonomousPersonalWorkerScopeOutcomeV4['retryable']) =>
      owner.readDeferredOwnedSnapshotV1(
        (graph): Observation => {
          checkAutonomousPersonalEntryLiveV1();
          assert.deepEqual(workerAuthority(owner, graph, claimed), scope.authority);
          workerCommand(scope, 'assert');
          const ops = (graph.automatic_operations_v1?.operations ?? []).filter((op) => {
            const o = op as unknown as { version: number; identity: Record<string, unknown> };
            return (
              o.version === 4 &&
              o.identity.namespace === claimed.namespace &&
              o.identity.issuer === claimed.issuer &&
              o.identity.actorReference === claimed.actorReference &&
              o.identity.turn === claimed.turn &&
              o.identity.role === 'human'
            );
          }) as unknown as WorkerOp[];
          if (ops.length === 0) return { kind: 'none' };
          if (ops.length !== 1) throw new Error('deferred ambiguous operation');
          const op = ops[0];
          assert.equal(
            op.identity.storeHash,
            scope.authority!.store,
            'deferred recovery store mismatch',
          );
          assert.equal(
            op.beginCallHash,
            expectedBeginHash(scope),
            'deferred recovery request mismatch',
          );
          const source = graph.episodes.find((episode) => episode.uuid === op.identity.sourceId);
          assert.ok(source);
          assert.equal(source.content, claimed.source.content);
          assert.equal(source.reference_time, claimed.source.eventTime.value);
          assert.equal(hashAutonomousPersonalDescriptorV4(op.descriptor as never), scope.policy);
          assert.deepEqual(ownBindingReference(op.identity.binding), expectedBinding());
          const base = {
            protocol: 'lab-native-worker-1' as const,
            operationId: op.operationId,
            sourceId: source.uuid,
            generation: op.generation,
          };
          if (op.state === 'committed') {
            const receipt = JSON.stringify({
              sourceId: source.uuid,
              operationId: op.operationId,
              terminalReceipt: op.terminalReceipt,
              policy: scope.policy,
            });
            workerCommand(scope, 'complete', { receipt });
            return {
              kind: 'final',
              result: {
                ...base,
                jobStatus: 'committed' as const,
                sourceEventTime: source.reference_time,
                durable: true as const,
                receiptKind: op.terminalReceipt!.kind,
                acceptedCoverage: op.terminalReceipt!.acceptedCoverage,
                disposition: dispositionOf(op),
              },
            };
          }
          if (op.state === 'cancelled') {
            assert.equal(op.terminalReceipt?.kind, 'cancelled', 'deferred cancelled receipt');
            const receipt = JSON.stringify({
              sourceId: source.uuid,
              operationId: op.operationId,
              cancelledReceipt: op.terminalReceipt,
              policy: scope.policy,
            });
            workerCommand(scope, 'cancelObserved', { receipt });
            return { kind: 'final', result: { ...base, jobStatus: 'cancelled', durable: false } };
          }
          if (op.state !== 'leased' || !op.lease)
            throw new Error('deferred unsupported operation state');
          const now = Date.now();
          const expiresAt = Date.parse(op.lease.expiresAt);
          if (retry && retry.operationId === op.operationId && retry.generation === op.generation) {
            const wait = DEFERRED_WORKER_BACKOFF_MS[Math.min(op.generation, 3) - 1]!;
            const notBefore = Math.max(expiresAt, now + wait);
            const released = workerCommand(scope, 'release', { notBefore }) as {
              notBefore: number;
            };
            return {
              kind: 'final',
              result: {
                ...base,
                jobStatus: 'retry_scheduled',
                durable: false,
                reason: retry.reason,
                notBefore: released.notBefore,
              },
            };
          }
          if (now < expiresAt) return { kind: 'leased_live' };
          if (op.generation >= AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4) {
            // Crash/interruption on the final attempt: truthful exhaustion, no fabricated terminal.
            workerCommand(scope, 'exhaust');
            return { kind: 'final', result: { ...base, jobStatus: 'exhausted', durable: false } };
          }
          return {
            kind: 'resumable',
            grant: {
              storeHash: scope.authority!.store,
              namespace: claimed.namespace,
              issuer: claimed.issuer,
              actorReference: claimed.actorReference,
              turn: claimed.turn,
              operationId: op.operationId,
              sourceId: source.uuid,
              beginCallHash: op.beginCallHash,
              sourceHash: op.identity.sourceHash,
              descriptorHash: op.identity.descriptorHash,
              observedGeneration: op.generation,
            },
          };
        },
        { operation: 'deferred_worker_confirm' },
      );
    const freeze = (result: DeferredWorkerResult) => Object.freeze(result);
    const before = await observe(null);
    if (before.kind === 'final') {
      const result = before.result;
      return freeze(
        result.jobStatus === 'committed' ? { ...result, recovered: true as const } : result,
      );
    }
    if (before.kind === 'leased_live')
      return freeze({ protocol: 'lab-native-worker-1', jobStatus: 'unconfirmed' });
    if (claim.prepared !== null) throw new Error('deferred cached-provider resume not implemented');
    const workerScope = createAutonomousPersonalWorkerScopeV4(
      owner,
      before.kind === 'resumable' ? before.grant : null,
    );
    const completed = await runInAutonomousPersonalWorkerScopeV4(workerScope, () =>
      runWithDeferredWorkerConfig(wrapConfigFor(scope), () =>
        runWithDeferredWorkerPersistScope(assertPersistFor(scope), () =>
          completeNativeAutonomousPersonalCaptureV4(ctx, owner),
        ),
      ),
    );
    checkAutonomousPersonalEntryLiveV1();
    if ((completed as { kind?: unknown }).kind === 'original_turn')
      assert.ok(
        consumeAutonomousPersonalOriginalTurnV4(
          owner,
          (completed as unknown as { origin: unknown }).origin,
        ),
        'original turn proof unavailable',
      );
    const outcome = readAutonomousPersonalWorkerScopeOutcomeV4(workerScope);
    const after = await observe(outcome.retryable);
    return freeze(
      after.kind === 'final'
        ? after.result
        : { protocol: 'lab-native-worker-1', jobStatus: 'unconfirmed' },
    );
  } catch (error) {
    admitted.gate.invalidate();
    throw error;
  }
}
