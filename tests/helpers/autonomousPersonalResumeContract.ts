/**
 * R85 storage-level contract for the distinct verified V4 resume variant. The SAME observable
 * assertions run against embedded Graphology and actual Neo4j (skip is never a pass). Synthetic
 * data and a mocked provider only; deadlines/budgets are the unchanged production values.
 */
import { performance } from 'node:perf_hooks';
import { assertAutonomousPersonalMemoryCurrentParentGraphV4 } from '../../src/storage/AutonomousPersonalMemoryParentIntegrityV4';
import { readAutonomousPersonalNativeMemoryConfigV4 } from '../../src/utils/AutonomousPersonalNativeMemoryConfigV4';
import { autonomousPersonalMemoryContextV4 } from './autonomousPersonalMemoryBackend';
import type { IExecuteFunctions } from 'n8n-workflow';
import type { GraphData } from '../../src/schemas';
import type { IGraphStorage } from '../../src/storage/IGraphStorage';
import {
  completeNativeAutonomousPersonalCaptureV4,
  consumeAutonomousPersonalOriginalTurnV4,
} from '../../src/storage/AutonomousPersonalNativeCompletionV4';
import {
  createAutonomousPersonalWorkerScopeV4,
  readAutonomousPersonalWorkerScopeOutcomeV4,
  runInAutonomousPersonalWorkerScopeV4,
  type AutonomousPersonalResumeGrantV4,
} from '../../src/storage/AutonomousPersonalWorkerScopeV4';
import {
  createIntegrityCheckedAutonomousPersonalClaimIndexV4,
  inspectAutonomousPersonalClaimCreatorV4,
} from '../../src/extraction/AutonomousPersonalQualifiedClaimV4';
import {
  nativeAutonomousPersonalCaptureContext,
  type AutonomousPersonalCaptureSeed,
} from './autonomousPersonalCaptureBackend';

export const RESUME_CONTENT = 'I prefer concise explanations.';

export type ProviderMode = 'ok' | '503' | '401' | 'garbage';

export function okProviderBody(init?: RequestInit): string {
  const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
  const prompt = JSON.parse(body.messages[1]!.content) as { units: Array<{ unitId: string }> };
  return JSON.stringify({
    choices: [
      {
        message: {
          content: JSON.stringify({
            version: 1,
            units: prompt.units.map(({ unitId }) => ({
              unitId,
              category: 'preference',
              risk: 'ordinary',
              usefulness: 'personal_memory',
              downgrade: [],
            })),
          }),
        },
      },
    ],
  });
}

/** Mocked fetch whose behaviour is switched per phase; counts every HTTP call. */
export function installProvider(initial: ProviderMode = 'ok') {
  const state = { mode: initial };
  const spy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const json = { 'content-type': 'application/json' };
    switch (state.mode) {
      case '503':
        return new Response('{"error":"unavailable"}', { status: 503, headers: json });
      case '401':
        return new Response('{"error":"unauthorized"}', { status: 401, headers: json });
      case 'garbage':
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"version":1,"units":"x"}' } }] }),
          { status: 200, headers: json },
        );
      default:
        return new Response(okProviderBody(init), { status: 200, headers: json });
    }
  });
  return {
    spy,
    set(mode: ProviderMode) {
      state.mode = mode;
    },
    get calls() {
      return spy.mock.calls.length;
    },
  };
}

export type V4Op = {
  version: number;
  operationId: string;
  state: string;
  generation: number;
  createdAt: string;
  lastObservedAt: string;
  beginCallHash: string;
  retryCount: number;
  lastResumeCause?: string;
  attempts: Array<{ attemptHash: string; at: string; disposition: string }>;
  descriptor: unknown;
  lease?: { token: string; expiresAt: string; claimKind: string; acquiredAt: string };
  terminalReceipt?: {
    kind: string;
    acceptedCoverage: string;
    selection: { kind: string; reason?: string };
    terminalAt: string;
  };
  identity: {
    sourceId: string;
    storeHash: string;
    namespace: string;
    issuer: string;
    actorReference: string;
    turn: string;
    sourceHash: string;
    descriptorHash: string;
    binding: unknown;
  };
};

export interface ResumeHarness {
  readonly store: IGraphStorage;
  readonly seed: AutonomousPersonalCaptureSeed;
  readonly workflowId: string;
  /** Moves past `epochMs` on the backend clock (fake system time embedded; real wait on Neo4j). */
  advancePast(epochMs: number): Promise<void>;
}

export function captureContext(
  h: ResumeHarness,
  turn: string,
  execution: string,
  overrides: Record<string, unknown> = {},
): IExecuteFunctions {
  return nativeAutonomousPersonalCaptureContext(h.seed, {
    content: RESUME_CONTENT,
    executionId: execution,
    workflowId: h.workflowId,
    instanceId: 'instance:r85',
    routeId: 'route:parent-reader',
    model: 'model:parent-reader',
    requestLimit: 2,
    deadlineMs: 30_000,
    extraParameters: {
      automaticTurn: turn,
      automaticInput: RESUME_CONTENT,
      queueTemperatureMode: 'providerDefault',
      ...overrides,
    },
  });
}

export async function graphOf(h: ResumeHarness): Promise<GraphData> {
  return h.store.exportGraph(h.seed.request.namespace);
}

export async function opsFor(h: ResumeHarness, turn: string): Promise<V4Op[]> {
  const graph = await graphOf(h);
  return ((graph.automatic_operations_v1?.operations ?? []) as unknown as V4Op[]).filter(
    (op) => op.version === 4 && op.identity.turn === turn,
  );
}

export async function sourcesFor(h: ResumeHarness, turn: string) {
  const graph = await graphOf(h);
  const ids = new Set((await opsFor(h, turn)).map((op) => op.identity.sourceId));
  return graph.episodes.filter((episode) => ids.has(episode.uuid));
}

export function grantFor(
  op: V4Op,
  override: Partial<AutonomousPersonalResumeGrantV4> = {},
): AutonomousPersonalResumeGrantV4 {
  return {
    storeHash: op.identity.storeHash,
    namespace: op.identity.namespace,
    issuer: op.identity.issuer,
    actorReference: op.identity.actorReference,
    turn: op.identity.turn,
    operationId: op.operationId,
    sourceId: op.identity.sourceId,
    beginCallHash: op.beginCallHash,
    sourceHash: op.identity.sourceHash,
    descriptorHash: op.identity.descriptorHash,
    observedGeneration: op.generation,
    ...override,
  };
}

/** One worker-scoped native attempt (the fixed worker path minus the journal). */
export async function workerAttempt(
  h: ResumeHarness,
  turn: string,
  execution: string,
  grant: AutonomousPersonalResumeGrantV4 | null,
  overrides: Record<string, unknown> = {},
) {
  const scope = createAutonomousPersonalWorkerScopeV4(h.store, grant);
  const completed = await runInAutonomousPersonalWorkerScopeV4(scope, () =>
    completeNativeAutonomousPersonalCaptureV4(
      captureContext(h, turn, execution, overrides),
      h.store,
    ),
  );
  const origin =
    completed.kind === 'original_turn'
      ? consumeAutonomousPersonalOriginalTurnV4(h.store, completed.origin)
      : null;
  return { completed, origin, outcome: readAutonomousPersonalWorkerScopeOutcomeV4(scope) };
}

export function decisionKind(completed: { kind: string }): string {
  const c = completed as { kind: string; result?: { kind: string } };
  return c.kind === 'decision' ? c.result!.kind : c.kind;
}

/** Graph-only recall: integrity-checked claim index + structural creator inspection per edge. */
export async function recallClaimsFor(h: ResumeHarness, op: V4Op) {
  const graph = await graphOf(h);
  const index = createIntegrityCheckedAutonomousPersonalClaimIndexV4(
    graph,
    Object.freeze({
      absoluteMonotonicDeadlineMs: performance.now() + 20_000,
      signal: new AbortController().signal,
    }),
    () => undefined,
  );
  const edges = graph.edges.filter((edge) => edge.episodes?.includes(op.identity.sourceId));
  return edges.map((edge) => ({
    edge,
    result: inspectAutonomousPersonalClaimCreatorV4(index, edge.uuid) as {
      status: string;
      proof?: { operationId: string; sourceId: string; createdAt: string };
    },
  }));
}

export async function waitForExpiry(h: ResumeHarness, op: V4Op): Promise<void> {
  if (!op.lease) throw new Error('expected a leased operation');
  await h.advancePast(Date.parse(op.lease.expiresAt));
}

const canon = (value: unknown) => JSON.stringify(value);

export interface ResumeContractOptions {
  /** Embedded only: actual Memory config for the assistant-final parent check. */
  readonly parentConfig?: (h: ResumeHarness, op: V4Op, turn: string) => Promise<unknown>;
}

export async function embeddedParentConfig(
  h: ResumeHarness & { readonly persistPath: string },
  op: V4Op,
  turn: string,
) {
  const context = autonomousPersonalMemoryContextV4({
    persistPath: h.persistPath,
    storageWorkflowId: h.workflowId,
    native: { instance: 'instance:r85', workflow: h.workflowId, execution: 'exec:memory' },
    namespace: op.identity.namespace,
    issuer: op.identity.issuer,
    actorReference: op.identity.actorReference,
    turn,
    sourceId: op.identity.sourceId,
    currentHumanQuery: RESUME_CONTENT,
  });
  return readAutonomousPersonalNativeMemoryConfigV4(context, 0, op.identity.storeHash);
}

/** Defines the identical observable contract for one backend. */
export function defineResumeContract(
  backend: string,
  harness: () => ResumeHarness,
  options: ResumeContractOptions = {},
): void {
  describe(`R85 verified V4 resume contract (${backend})`, () => {
    it('A: retryable outcome stays leased as data; verified resume commits the SAME op/source once; recall + parent + replay', async () => {
      const h = harness();
      const provider = installProvider('503');
      const turn = 'r85-A';

      // R1: non-final retryable outcome => data, no terminal, op leased gen 1, 2 HTTP calls.
      const first = await workerAttempt(h, turn, 'exec:A1', null);
      expect(decisionKind(first.completed)).toBe('in_progress');
      expect(first.outcome.claim).toMatchObject({ claimKind: 'initial', generation: 1 });
      expect(first.outcome.retryable).toMatchObject({
        reason: 'provider_unavailable',
        generation: 1,
      });
      expect(provider.calls).toBe(2);
      const [leased] = await opsFor(h, turn);
      expect(leased).toMatchObject({ state: 'leased', generation: 1, retryCount: 0 });
      expect(leased!.terminalReceipt).toBeUndefined();
      expect(leased!.lastResumeCause).toBeUndefined();
      const sourceBefore = (await sourcesFor(h, turn))[0];
      expect(sourceBefore?.content).toBe(RESUME_CONTENT);

      // Live lease: a resume grant is refused before expiry (no provider call, no write).
      const early = await workerAttempt(h, turn, 'exec:A2', grantFor(leased!));
      expect(decisionKind(early.completed)).toBe('in_progress');
      expect(early.outcome.claim).toBeNull();
      expect(provider.calls).toBe(2);
      expect(canon((await opsFor(h, turn))[0])).toBe(canon(leased));

      await waitForExpiry(h, leased!);

      // Negative capabilities: every forged/foreign grant refuses with no provider call and no write.
      const forged: Array<[string, Partial<Parameters<typeof grantFor>[1]>]> = [
        ['foreign store', { storeHash: 'f'.repeat(64) }],
        ['begin hash', { beginCallHash: 'e'.repeat(64) }],
        ['descriptor', { descriptorHash: 'd'.repeat(64) }],
        ['source hash', { sourceHash: 'c'.repeat(64) }],
        ['stale generation', { observedGeneration: 2 }],
      ];
      for (const [label, override] of forged) {
        const refused = await workerAttempt(
          h,
          turn,
          `exec:A-neg-${label}`,
          grantFor(leased!, override),
        );
        expect([label, refused.completed.kind]).toEqual([label, 'decision']);
        expect([label, refused.outcome.claim]).toEqual([label, null]);
        expect(provider.calls).toBe(2);
        expect([label, canon((await opsFor(h, turn))[0])]).toEqual([label, canon(leased)]);
      }

      // R2: verified resume with a healthy provider: same ids/source/time/hashes/binding, gen 2.
      provider.set('ok');
      const resumed = await workerAttempt(h, turn, 'exec:A3', grantFor(leased!));
      expect(resumed.completed.kind).toBe('original_turn');
      expect(resumed.outcome.claim).toMatchObject({ claimKind: 'resume', generation: 2 });
      expect(resumed.outcome.retryable).toBeNull();
      expect(provider.calls).toBe(3);
      const ops = await opsFor(h, turn);
      expect(ops).toHaveLength(1);
      const committed = ops[0]!;
      expect(committed).toMatchObject({
        operationId: leased!.operationId,
        state: 'committed',
        generation: 2,
        retryCount: 0,
        lastResumeCause: 'lease_expired',
        createdAt: leased!.createdAt,
        beginCallHash: leased!.beginCallHash,
      });
      expect(canon(committed.identity)).toBe(canon(leased!.identity));
      expect(canon(committed.descriptor)).toBe(canon(leased!.descriptor));
      expect(committed.terminalReceipt).toMatchObject({
        kind: 'human_autonomous_capture_committed',
        acceptedCoverage: 'all',
      });
      const sources = await sourcesFor(h, turn);
      expect(sources).toHaveLength(1);
      expect(canon(sources[0])).toBe(canon(sourceBefore));
      expect(committed.attempts.filter((a) => a.disposition === 'resumed')).toHaveLength(1);

      // Graph-only recall returns the accepted fact under the resumed operation.
      const recalled = await recallClaimsFor(h, committed);
      expect(recalled.length).toBeGreaterThan(0);
      for (const { result } of recalled) {
        expect(result.status).toBe('structural');
        expect(result.proof).toMatchObject({
          operationId: committed.operationId,
          sourceId: committed.identity.sourceId,
          createdAt: committed.createdAt,
        });
      }

      // Assistant-final parent: the resumed origin is accepted; a stale (initial) origin is not.
      if (options.parentConfig) {
        const config = await options.parentConfig(h, committed, turn);
        const graph = await graphOf(h);
        const now = new Date().toISOString();
        expect(resumed.origin).not.toBeNull();
        expect(() =>
          assertAutonomousPersonalMemoryCurrentParentGraphV4(
            graph,
            resumed.origin as never,
            config as never,
            now,
            () => undefined,
          ),
        ).not.toThrow();
        const stale = {
          ...(resumed.origin as object),
          attemptHash: committed.attempts[0]!.attemptHash,
        };
        expect(() =>
          assertAutonomousPersonalMemoryCurrentParentGraphV4(
            graph,
            stale as never,
            config as never,
            now,
            () => undefined,
          ),
        ).toThrow(expect.objectContaining({ reason: 'parent_mismatch' }));
      }

      // Replay after commit: no extra extraction, terminal immutable, stale grant cannot reopen it.
      const edgesBefore = (await graphOf(h)).edges.length;
      const replay = await workerAttempt(h, turn, 'exec:A4', null);
      expect(decisionKind(replay.completed)).toBe('committed_observed');
      const reopen = await workerAttempt(h, turn, 'exec:A5', grantFor(leased!));
      expect(reopen.completed.kind).toBe('decision');
      expect(provider.calls).toBe(3);
      const after = (await opsFor(h, turn))[0]!;
      expect(after.state).toBe('committed');
      expect(after.generation).toBe(2);
      expect(canon(after.terminalReceipt)).toBe(canon(committed.terminalReceipt));
      expect((await graphOf(h)).edges.length).toBe(edgesBefore);
    }, 600_000);

    it('B: crash after provider and before provider both resume; generation max refuses without a call', async () => {
      const h = harness();
      const provider = installProvider('ok');
      const turn = 'r85-B';
      // Crash after the provider, before the graph commit.
      const crashCommit = jest
        .spyOn(h.store, 'completeAutonomousPersonalCaptureForNativeV4')
        .mockRejectedValueOnce(new Error('synthetic crash before commit'));
      const first = await workerAttempt(h, turn, 'exec:B1', null);
      expect(first.completed.kind).not.toBe('original_turn');
      crashCommit.mockRestore();
      expect(provider.calls).toBe(1);
      let op = (await opsFor(h, turn))[0]!;
      expect(op).toMatchObject({ state: 'leased', generation: 1 });

      // Generations 2, 3 and 4 each crash after begin, before any provider call.
      for (const generation of [2, 3, 4]) {
        await waitForExpiry(h, op);
        const crashProvider = jest
          .spyOn(h.store, 'prepareAutonomousPersonalCaptureProviderV4')
          .mockRejectedValueOnce(new Error('synthetic crash before provider'));
        const attempt = await workerAttempt(h, turn, `exec:B${generation}`, grantFor(op));
        crashProvider.mockRestore();
        expect(attempt.outcome.claim).toMatchObject({ claimKind: 'resume', generation });
        op = (await opsFor(h, turn))[0]!;
        expect(op).toMatchObject({
          state: 'leased',
          generation,
          lastResumeCause: 'lease_expired',
          lease: { claimKind: 'resume' },
        });
        expect(provider.calls).toBe(1); // generation was persisted before (absent) provider work
      }
      expect(await sourcesFor(h, turn)).toHaveLength(1);

      // Generation max: an expired generation-4 lease is never resumed again.
      await waitForExpiry(h, op);
      const refused = await workerAttempt(h, turn, 'exec:B5', grantFor(op));
      expect(decisionKind(refused.completed)).toBe('capacity');
      expect(refused.outcome.claim).toBeNull();
      expect(provider.calls).toBe(1);
      expect(canon((await opsFor(h, turn))[0])).toBe(canon(op));
    }, 900_000);

    it('C: retryable on attempts 1-3 is data; the final attempt seals the unchanged source-only terminal', async () => {
      const h = harness();
      const provider = installProvider('503');
      const turn = 'r85-C';
      let op: V4Op | undefined;
      for (const generation of [1, 2, 3]) {
        if (op) await waitForExpiry(h, op);
        const attempt = await workerAttempt(
          h,
          turn,
          `exec:C${generation}`,
          op ? grantFor(op) : null,
        );
        expect(attempt.outcome.retryable).toMatchObject({
          generation,
          reason: 'provider_unavailable',
        });
        op = (await opsFor(h, turn))[0]!;
        expect(op).toMatchObject({ state: 'leased', generation });
        expect(provider.calls).toBe(generation * 2);
      }
      await waitForExpiry(h, op!);
      const last = await workerAttempt(h, turn, 'exec:C4', grantFor(op!));
      expect(last.outcome.retryable).toBeNull();
      expect(provider.calls).toBe(8); // 4 attempts x 2 requests, never more
      const sealed = (await opsFor(h, turn))[0]!;
      expect(sealed).toMatchObject({
        state: 'committed',
        generation: 4,
        terminalReceipt: {
          kind: 'human_autonomous_source_deferred_committed',
          acceptedCoverage: 'none',
          selection: { kind: 'source_only_deferred', reason: 'provider_unavailable' },
        },
      });
      expect(await sourcesFor(h, turn)).toHaveLength(1);
    }, 900_000);

    it('D: policy change and binding revocation during backoff refuse the resume with no provider call', async () => {
      const h = harness();
      const provider = installProvider('503');
      const turn = 'r85-D';
      await workerAttempt(h, turn, 'exec:D1', null);
      const op = (await opsFor(h, turn))[0]!;
      expect(provider.calls).toBe(2);
      await waitForExpiry(h, op);
      provider.set('ok');
      // Policy changed (different provider budget => different descriptor/begin hash).
      const policy = await workerAttempt(h, turn, 'exec:D2', grantFor(op), {
        extractionRequestLimit: 1,
      });
      expect(policy.completed.kind).toBe('decision');
      expect(policy.outcome.claim).toBeNull();
      // Binding revoked.
      await h.store.automaticBindingCommand!({
        action: 'revoke',
        namespace: h.seed.binding.namespace,
        bindingId: h.seed.binding.bindingId,
        expectedRevision: h.seed.binding.revision,
        authorizedBy: 'synthetic-reviewer',
        reason: 'Synthetic revocation during backoff',
      } as never);
      const revoked = await workerAttempt(h, turn, 'exec:D3', grantFor(op));
      expect(decisionKind(revoked.completed)).toBe('authority_changed');
      expect(revoked.outcome.claim).toBeNull();
      expect(provider.calls).toBe(2);
      const after = (await opsFor(h, turn))[0]!;
      expect(after).toMatchObject({ state: 'leased', generation: 1 });
      expect(after.terminalReceipt).toBeUndefined();
    }, 600_000);
  });
}
