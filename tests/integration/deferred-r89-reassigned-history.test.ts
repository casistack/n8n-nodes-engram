/**
 * plan087 R89 permanent regression: identity boundary of the deferred personal read across a binding reassignment.
 *
 * Contract (journal `read`, worker_journal.py): "Never expose another binding's source after reassignment, even within
 * the same actor stream." The journal history/pending block already filter by the exact current authority. The graph
 * half of the same read (namespace recent episodes) must not re-expose the actor's own turns recorded under an EARLIER
 * binding revision (previous subject) to the new subject. Legitimately shared namespace history (other actors, legacy /
 * unattributed episodes) and the unchanged default path (no reassignment) stay visible.
 *
 * Actual admission, worker, shipped journal, Memory node on the embedded backend; mocked provider; synthetic data only.
 */
import * as fs from 'node:fs';
import type { BaseMessage } from '@langchain/core/messages';
import type { IExecuteFunctions } from 'n8n-workflow';
import { admitDeferredStore } from '../../src/deferred/DeferredAdmission';
import { admitDeferredCapture, runDeferredWorker } from '../../src/deferred/DeferredCapture';
import type { DeferredMemory } from '../../src/deferred/DeferredMemory';
import { EngramMemory } from '../../src/nodes/EngramMemory/EngramMemory.node';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import { resolveStoragePath } from '../../src/utils/helpers';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../helpers/autonomousPersonalCaptureBackend';
import { installProvider, type V4Op } from '../helpers/autonomousPersonalResumeContract';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../helpers/deferredFixtures';

const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;
const WORKFLOW = 'wfr89';
const INSTANCE = 'instance-r89';
const MODEL = 'model:synthetic-memory';
const ROUTE = 'route:synthetic';
const OLD = (n: number) => `Synthetic previous person turn ${n} says I prefer tea.`;
const NEW = (n: number) => `Synthetic current person turn ${n} asks: do I prefer tea?`;
const OTHER = 'Synthetic other actor in the shared namespace says hello.';
const LEGACY = 'Synthetic legacy unattributed namespace message.';
const FINAL = (n: number) => `Synthetic final answer for previous person ${n}.`;

const texts = (messages: BaseMessage[]) =>
  messages.map((message) => `${message._getType()}:${String(message.content)}`);

describeWithPython('R89 deferred personal read across a binding reassignment (embedded)', () => {
  let root: string;
  let file: string;
  let store: GraphologyStorage;
  let seed: AutonomousPersonalCaptureSeed;
  let executions = 0;

  beforeEach(async () => {
    root = tempRoot('engram-r89-');
    file = resolveStoragePath({ customStoragePath: root, workflowId: WORKFLOW });
    store = new GraphologyStorage(file);
    await store.initialize();
    seed = await seedAutonomousPersonalCaptureSubject(store);
    jest.useFakeTimers({
      advanceTimers: true,
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'setInterval',
        'clearTimeout',
        'clearInterval',
        'queueMicrotask',
        'performance',
        'hrtime',
      ],
    });
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const minutes = (n: number) => jest.setSystemTime(Date.now() + n * 60_000);
  const withActor = (actor: string): AutonomousPersonalCaptureSeed =>
    ({ ...seed, request: { ...seed.request, actorReference: actor } }) as never;
  const captureCtx = (
    role: 'capture' | 'worker',
    turn: string,
    content: string,
    execution?: string,
    who: AutonomousPersonalCaptureSeed = seed,
  ) => {
    executions += 1;
    const c = nativeAutonomousPersonalCaptureContext(who, {
      executionId: execution ?? `execution:${role}:${executions}`,
      workflowId: WORKFLOW,
      instanceId: INSTANCE,
      deadlineMs: 30_000,
      content,
      model: MODEL,
      routeId: ROUTE,
      extraParameters: {
        automaticMemoryProfile: 'explicit',
        automaticIntent: 'enabled',
        automaticTurn: turn,
      },
    });
    const node = c.getNode();
    Object.assign(c, {
      getNode: () => ({
        ...node,
        parameters: {
          ...node.parameters,
          operation: 'captureHuman',
          automaticExecutionBudgetMode: 'configuredV1',
          automaticDeferredMode: role === 'worker' ? 'worker' : 'deferred',
          deferredPythonPath: TEST_PYTHON,
        },
      }),
    });
    return c;
  };
  const admitted = async () =>
    (await admitDeferredStore({
      config: { mode: 'deferred', pythonPath: TEST_PYTHON! },
      backend: 'embedded',
      persistPath: file,
    }))!;
  const admit = async (
    turn: string,
    content: string,
    execution?: string,
    who: AutonomousPersonalCaptureSeed = seed,
  ) =>
    admitDeferredCapture(
      captureCtx('capture', turn, content, execution, who),
      store,
      await admitted(),
    );
  const work = async (who: AutonomousPersonalCaptureSeed = seed) =>
    runDeferredWorker(
      captureCtx('worker', 'worker-turn', OLD(1), undefined, who),
      store,
      await admitted(),
    );
  const freshGraph = () =>
    store.readDeferredOwnedSnapshotV1((graph) => structuredClone(graph), {
      operation: 'r89_test_read',
    });
  const ops = async (turn: string) =>
    (((await freshGraph()).automatic_operations_v1?.operations ?? []) as unknown as V4Op[]).filter(
      (o) => o.version === 4 && o.identity.turn === turn,
    );

  const exhaustHead = async () => {
    const crash = jest
      .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
      .mockRejectedValue(new Error('synthetic crash'));
    for (let generation = 1; generation <= 4; generation += 1) {
      expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
      minutes(30);
    }
    expect(await work()).toMatchObject({ jobStatus: 'exhausted', generation: 4, durable: false });
    crash.mockRestore();
  };

  const memoryFor = async (
    turn: string,
    content: string,
    execution: string,
    actor = seed.request.actorReference,
  ) => {
    const parameters: Record<string, unknown> = {
      backend: 'embedded',
      customStoragePath: root,
      sessionIdType: 'customKey',
      sessionKey: seed.request.namespace,
      automaticIssuer: seed.request.issuer,
      automaticActor: actor,
      automaticTurn: turn,
      automaticRawHuman: content,
      currentHumanQuery: content,
      automaticMemoryProfile: 'explicit',
      automaticIntent: 'enabled',
      extractionRouteId: ROUTE,
      extractionModel: MODEL,
      extractionTemperatureMode: 'providerDefault',
      extractionRequestLimit: 2,
      extractionDeadlineMs: 30_000,
      contextWindowLength: 20,
    };
    const ctx = {
      getNode: () => ({
        id: 'synthetic-memory-node',
        name: 'Engram Memory',
        type: 'n8n-nodes-engram.engramMemory',
        typeVersion: 3,
        parameters: {
          deferredMemoryMode: 'deferred',
          deferredPythonPath: TEST_PYTHON,
          automaticPreferenceInterpreter: 'autonomousPersonalV1',
          automaticExecutionBudgetMode: 'configuredV1',
        },
      }),
      getNodeParameter: (name: string, _index: number, fallback: unknown) =>
        Object.prototype.hasOwnProperty.call(parameters, name) ? parameters[name] : fallback,
      getWorkflow: () => ({ id: WORKFLOW }),
      getExecutionId: () => execution,
      getInstanceId: () => INSTANCE,
      getExecutionCancelSignal: () => undefined,
      getCredentials: async () => ({
        apiKey: 'synthetic-only-key',
        baseUrl: 'https://memory.invalid/v1',
      }),
      getWorkflowStaticData: () => ({}),
      logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
    } as unknown as IExecuteFunctions;
    const supplied = await new EngramMemory().supplyData.call(ctx, 0);
    return supplied.response as DeferredMemory;
  };
  const memoryRead = async (turn: string, content: string, execution: string, actor?: string) =>
    texts(
      ((await (await memoryFor(turn, content, execution, actor)).loadMemoryVariables({}))
        .chat_history ?? []) as BaseMessage[],
    );
  const split = (lines: string[]) => {
    const block = lines.find((line) => line.includes('"pendingUnverified"'))!;
    return {
      pending: block,
      conversation: lines.filter((line) => line !== block && !line.startsWith('system:')),
      system: lines.filter((line) => line.startsWith('system:')),
    };
  };
  const count = (lines: string[], text: string) => lines.filter((l) => l.includes(text)).length;

  /** Turn with a recorded final under the CURRENT binding (memory read + saveContext in its execution). */
  const turnWithFinal = async (turn: string, content: string, execution: string, final: string) => {
    expect(await admit(turn, content, execution)).toMatchObject({ status: 'queued' });
    const memory = await memoryFor(turn, content, execution);
    await memory.loadMemoryVariables({});
    await memory.saveContext({ input: content }, { output: final });
  };
  const reassign = async (expectedRevision: number) => {
    const time = new Date().toISOString();
    const subject = await store.addEntity({
      group_id: seed.binding.namespace,
      name: `Different synthetic person ${expectedRevision}`,
      entity_type: 'person',
      attributes: {
        engram_extraction: {
          version: 2,
          source: 'manual',
          confidence: null,
          review_status: 'accepted',
          threshold_decision: 'manually_reviewed',
          extracted_at: time,
          episode_uuids: [],
          reviewed_at: time,
          reviewed_by: 'synthetic-reviewer',
        },
      },
    } as never);
    return store.automaticBindingCommand!({
      action: 'reassign',
      namespace: seed.binding.namespace,
      bindingId: seed.binding.bindingId,
      expectedRevision,
      subjectId: subject.uuid,
      authorizedBy: 'synthetic-reviewer',
      reason: 'Synthetic reassignment to a different person',
    } as never);
  };
  /** A second, independently bound actor in the same namespace (legitimate shared-namespace history). */
  const otherActor = async () => {
    const time = new Date().toISOString();
    const subject = await store.addEntity({
      group_id: seed.binding.namespace,
      name: 'Synthetic other actor person',
      entity_type: 'person',
      attributes: {
        engram_extraction: {
          version: 2,
          source: 'manual',
          confidence: null,
          review_status: 'accepted',
          threshold_decision: 'manually_reviewed',
          extracted_at: time,
          episode_uuids: [],
          reviewed_at: time,
          reviewed_by: 'synthetic-reviewer',
        },
      },
    } as never);
    const binding = await store.automaticBindingCommand!({
      action: 'create',
      namespace: seed.binding.namespace,
      issuer: seed.request.issuer,
      actorReference: 'synthetic-actor-b',
      subjectId: subject.uuid,
      authorizedBy: 'synthetic-reviewer',
      reason: 'Synthetic second actor',
    });
    return { ...withActor('synthetic-actor-b'), binding } as AutonomousPersonalCaptureSeed;
  };
  const legacyEpisode = () =>
    store.appendEpisodes([
      {
        group_id: seed.binding.namespace,
        content: LEGACY,
        role: 'human',
        episode_kind: 'active_human',
        trust_level: 'standard',
        review_status: 'accepted',
        reference_time: new Date().toISOString(),
      } as never,
    ]);

  /**
   * Committed (with final), failed/exhausted (with final) and committed-then-cancelled-by-nothing old turns under
   * revision 1; plus another actor's committed turn and a legacy unattributed episode. Returns after reassignment.
   */
  const recordOldAndReassign = async () => {
    const http = installProvider('ok');
    await turnWithFinal('old-1', OLD(1), 'exec-old-1', FINAL(1));
    expect(await work()).toMatchObject({ jobStatus: 'committed' });
    await turnWithFinal('old-2', OLD(2), 'exec-old-2', FINAL(2));
    await exhaustHead();
    expect((await ops('old-2'))[0]).toMatchObject({ state: 'leased', generation: 4 });
    const b = await otherActor();
    expect(await admit('b-1', OTHER, 'exec-b-1', b)).toMatchObject({ status: 'queued' });
    expect(await work(b)).toMatchObject({ jobStatus: 'committed' });
    await legacyEpisode();
    minutes(1);
    return { http, b };
  };

  it('default path (no reassignment): own committed/failed turns, other actor and legacy history unchanged', async () => {
    await recordOldAndReassign();
    expect(await admit('cur-1', NEW(1), 'exec-cur-1')).toMatchObject({ status: 'queued' });
    const read = split(await memoryRead('cur-1', NEW(1), 'exec-cur-1'));
    expect(count(read.conversation, OLD(1))).toBe(1);
    expect(count(read.conversation, OLD(2))).toBe(1);
    expect(count(read.conversation, FINAL(1))).toBe(1);
    expect(count(read.conversation, FINAL(2))).toBe(1);
    expect(count(read.conversation, OTHER)).toBe(1);
    expect(count(read.conversation, LEGACY)).toBe(1);
  }, 600_000);

  it('after same-actor reassignment to a different person: previous subject turns/finals/pending never shown to the new subject; shared namespace history kept', async () => {
    await recordOldAndReassign();
    const before = await freshGraph();
    const record = await reassign(1);
    expect(record).toMatchObject({ revision: 2 });
    expect(record.subjectId).not.toBe(seed.subject.uuid);
    expect(await admit('cur-1', NEW(1), 'exec-cur-1')).toMatchObject({ status: 'queued' });
    const lines = await memoryRead('cur-1', NEW(1), 'exec-cur-1');
    const read = split(lines);
    for (const n of [1, 2]) {
      // Every surface of the read: conversation, pending/failed block and system (governed) context.
      expect(lines.filter((l) => l.includes(OLD(n)))).toEqual([]);
      expect(lines.filter((l) => l.includes(FINAL(n)))).toEqual([]);
    }
    expect(read.pending.includes('old-')).toBe(false);
    // Legitimate shared-namespace history (other actor, legacy unattributed) is kept exactly once.
    expect(count(read.conversation, OTHER)).toBe(1);
    expect(count(read.conversation, LEGACY)).toBe(1);
    // Nothing was rewritten: old ops keep their historical binding, source episodes and edges unchanged.
    const after = await freshGraph();
    for (const turn of ['old-1', 'old-2'])
      expect((await ops(turn))[0]!.identity.binding).toMatchObject({ revision: 1 });
    expect(after.episodes.filter((e) => before.episodes.some((x) => x.uuid === e.uuid))).toEqual(
      before.episodes,
    );
    expect(after.edges).toEqual(before.edges);
  }, 600_000);

  it('after reassignment the current subject still sees its own committed turn once (current-binding join unchanged)', async () => {
    const { http } = await recordOldAndReassign();
    await reassign(1);
    await turnWithFinal('cur-1', NEW(1), 'exec-cur-1', 'Synthetic current final one.');
    // old-2 is failed (counts toward the limit); the queue head is cur-1.
    expect(await work()).toMatchObject({ jobStatus: 'committed' });
    const [op] = await ops('cur-1');
    expect(op!.identity.binding).toMatchObject({ revision: 2 });
    expect(await admit('cur-2', NEW(2), 'exec-cur-2')).toMatchObject({ status: 'queued' });
    const read = split(await memoryRead('cur-2', NEW(2), 'exec-cur-2'));
    expect(count(read.conversation, NEW(1))).toBe(1);
    expect(count(read.conversation, 'Synthetic current final one.')).toBe(1);
    expect(count(read.conversation, OLD(1))).toBe(0);
    expect(count(read.conversation, OTHER)).toBe(1);
    expect(http.calls).toBeGreaterThan(0);
  }, 600_000);

  it('the other actor (never reassigned) is unaffected by actor A reassignment and still sees shared history', async () => {
    const { b } = await recordOldAndReassign();
    await reassign(1);
    expect(await admit('b-2', 'Synthetic other actor second turn.', 'exec-b-2', b)).toMatchObject({
      status: 'queued',
    });
    const read = split(
      await memoryRead(
        'b-2',
        'Synthetic other actor second turn.',
        'exec-b-2',
        'synthetic-actor-b',
      ),
    );
    // Actor B reads the namespace under its OWN unchanged binding: the shared-namespace contract (other speakers,
    // including actor A's earlier turns) is not narrowed by this fix.
    expect(count(read.conversation, OTHER)).toBe(1);
    expect(count(read.conversation, LEGACY)).toBe(1);
    expect(count(read.conversation, OLD(1))).toBe(1);
  }, 600_000);
});
