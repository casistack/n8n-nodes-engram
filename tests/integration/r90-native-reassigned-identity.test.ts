/**
 * R90 O1/O2: accepted governed claims and ordinary (non-deferred) Autonomous Personal history after a
 * same-actor binding reassignment, read through the actual native Engram Memory node.
 * Synthetic data only; the provider is a mock that returns the supported interpreter schema.
 */
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { IExecuteFunctions } from 'n8n-workflow';
import type { BaseMessage } from '@langchain/core/messages';
import { EngramMemory } from '../../src/nodes/EngramMemory/EngramMemory.node';
import type { EngramChatMemory } from '../../src/memory/EngramChatMemory';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import type { GraphData } from '../../src/schemas/GraphData.schema';
import { extractionMetadataFromAttributes } from '../../src/schemas/ExtractionMetadata.schema';
import { completeNativeAutonomousPersonalCaptureV4 } from '../../src/storage/AutonomousPersonalNativeCompletionV4';
import { publishAutonomousPersonalMemoryHandoffV4 } from '../../src/storage/AutonomousPersonalNativeMemoryHandoffV4';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../helpers/autonomousPersonalCaptureBackend';
import { autonomousPersonalMemoryContextV4 } from '../helpers/autonomousPersonalMemoryBackend';

jest.setTimeout(60_000);

const OLD_PREF =
  'I prefer explanations in plain British English, with one practical example before any technical terminology.';
const NEW_PREF =
  'I prefer explanations in plain Australian English, with one worked example before technical terms.';
const OTHER_PREF = 'I prefer quiet evenings.';
const OLD_FINAL = 'Synthetic final answer for the previous person.';
const OTHER_FINAL = 'Synthetic final answer for the other actor.';
const NEW_FINAL = 'Synthetic final answer for the new person.';
const OLD_NAME = 'Synthetic reviewed human';
const NEW_NAME = 'Synthetic reassigned person';
const OTHER_NAME = 'Synthetic other actor person';
const ROUTE = 'route:r90';
const MODEL = 'model:r90';

const directories: string[] = [];

function mockProvider(): jest.SpyInstance {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
    const prompt = JSON.parse(body.messages[1]!.content) as { units: Array<{ unitId: string }> };
    return new Response(
      JSON.stringify({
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
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
}

async function addPerson(storage: GraphologyStorage, namespace: string, name: string) {
  const time = new Date().toISOString();
  return storage.addEntity({
    group_id: namespace,
    name,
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
}

type World = {
  file: string;
  workflow: string;
  instance: string;
  seed: AutonomousPersonalCaptureSeed;
  namespace: string;
};

async function createWorld(): Promise<World> {
  const directory = fs.mkdtempSync(join(tmpdir(), 'engram-r90-'));
  directories.push(directory);
  const workflow = `r90-workflow-${randomUUID()}`;
  const file = join(directory, `${workflow}-engram.json`);
  const store = new GraphologyStorage(file);
  await store.initialize();
  const seed = await seedAutonomousPersonalCaptureSubject(store);
  await store.close();
  return {
    file,
    workflow,
    instance: `r90-instance-${randomUUID()}`,
    seed,
    namespace: seed.request.namespace,
  };
}

async function withStore<T>(world: World, fn: (s: GraphologyStorage) => Promise<T>): Promise<T> {
  const store = new GraphologyStorage(world.file);
  await store.initialize();
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}

type TurnResult = {
  messages: BaseMessage[];
  sourceId: string;
  execution: string;
};

/** Supported native capture → handoff → actual Engram Memory node read → final save, one execution. */
async function nativeTurn(
  world: World,
  actor: string,
  content: string,
  finalAnswer: string,
  profile: 'conservative' | 'explicit' = 'conservative',
): Promise<TurnResult> {
  const execution = `r90-exec-${randomUUID()}`;
  const turn = `r90-turn-${randomUUID()}`;
  const native = { instance: world.instance, workflow: world.workflow, execution };
  const producerContext = nativeAutonomousPersonalCaptureContext(world.seed, {
    content,
    executionId: execution,
    workflowId: world.workflow,
    instanceId: world.instance,
    routeId: ROUTE,
    model: MODEL,
    extraParameters: {
      automaticActor: actor,
      automaticMemoryProfile: profile,
      automaticTurn: turn,
      automaticInput: content,
    },
  });
  const sourceId = await withStore(world, async (producer) => {
    const completed = await completeNativeAutonomousPersonalCaptureV4(producerContext, producer);
    if (completed.kind !== 'original_turn') throw new Error(`capture ${completed.kind}`);
    const publication = publishAutonomousPersonalMemoryHandoffV4(
      producerContext,
      producer,
      completed.origin,
    );
    if (publication.kind !== 'published') throw new Error(`handoff ${publication.kind}`);
    return publication.sourceId;
  });

  const base = autonomousPersonalMemoryContextV4({
    persistPath: world.file,
    storageWorkflowId: world.workflow,
    native,
    namespace: world.namespace,
    issuer: world.seed.request.issuer,
    actorReference: actor,
    turn,
    sourceId,
    profileId: profile,
    explicitIntent: false,
    currentHumanQuery: content,
    sourceMapping: { mode: 'full_body' },
    routeId: ROUTE,
    model: MODEL,
    requestLimit: 2,
    deadlineMs: 30_000,
    temperatureMode: 'providerDefault',
  });
  const parameters: Record<string, unknown> = {
    messageWritePolicy: 'finalTurns',
    historyFilter: 'provenance',
    graphContextPolicy: 'current',
    graphContextAt: '',
    extractionExecution: 'synchronous',
    contextWindowLength: 10,
    enableExtraction: 'disabled',
    enableEmbeddings: 'disabled',
    retentionType: 'forever',
  };
  const node = {
    ...base.getNode(),
    id: `r90-memory-${turn}`,
    type: 'n8n-nodes-engram.engramMemory',
    typeVersion: 3,
    parameters: {
      ...base.getNode().parameters,
      automaticPreferenceInterpreter: 'autonomousPersonalV1',
      automaticCaptureLifecycle: 'replaySafeV2',
    },
    continueOnFail: false,
    onError: 'stopWorkflow',
  };
  const controller = new AbortController();
  const context = {
    ...base,
    parentNode: {
      id: `r90-agent-${world.workflow}`,
      name: 'Synthetic AI Agent',
      type: '@n8n/n8n-nodes-langchain.agent',
      typeVersion: 3.1,
    },
    getNode: () => node,
    getNodeParameter: (name: string, itemIndex: number, fallback: unknown) =>
      Object.prototype.hasOwnProperty.call(parameters, name)
        ? parameters[name]
        : base.getNodeParameter(name, itemIndex, fallback),
    getInputData: () => [{ json: { sessionId: world.namespace } }],
    getExecutionCancelSignal: () => controller.signal,
    getWorkflowStaticData: () => ({}),
    addInputData: () => ({ index: 0 }),
    addOutputData: () => undefined,
    getCredentials: async () => base.getCredentials('engramExtractionApi'),
    logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
  } as unknown as IExecuteFunctions;
  const supplied = await new EngramMemory().supplyData.call(context as never, 0);
  const memory = supplied.response as unknown as EngramChatMemory;
  try {
    const loaded = await memory.loadMemoryVariables({ input: content });
    const messages = loaded.chat_history as BaseMessage[];
    await memory.saveContext({ input: content }, { output: finalAnswer });
    return { messages, sourceId, execution };
  } finally {
    await supplied.closeFunction?.();
  }
}

async function createOtherActor(world: World, actor: string) {
  return withStore(world, async (store) => {
    const person = await addPerson(store, world.namespace, OTHER_NAME);
    await store.automaticBindingCommand!({
      action: 'create',
      namespace: world.namespace,
      issuer: world.seed.request.issuer,
      actorReference: actor,
      subjectId: person.uuid,
      authorizedBy: 'synthetic-reviewer',
      reason: 'Synthetic other actor',
    } as never);
    return person.uuid;
  });
}

async function reassign(world: World) {
  return withStore(world, async (store) => {
    const person = await addPerson(store, world.namespace, NEW_NAME);
    const record = (await store.automaticBindingCommand!({
      action: 'reassign',
      namespace: world.namespace,
      bindingId: world.seed.binding.bindingId,
      expectedRevision: 1,
      subjectId: person.uuid,
      authorizedBy: 'synthetic-reviewer',
      reason: 'Synthetic reassignment',
    } as never)) as unknown as { revision: number; subjectId: string };
    expect(record).toMatchObject({ revision: 2, subjectId: person.uuid });
    return person.uuid;
  });
}

const exportGraph = (world: World): Promise<GraphData> =>
  withStore(world, (store) => store.exportGraph(world.namespace));

function acceptedClaimsFrom(graph: GraphData, sourceId: string) {
  return graph.edges.filter((edge) => {
    const meta = extractionMetadataFromAttributes(edge.attributes);
    return meta?.review_status === 'accepted' && (meta.episode_uuids ?? []).includes(sourceId);
  });
}

const text = (messages: BaseMessage[]) =>
  messages.map((m) => `${m._getType()}:${String(m.content)}`);

afterEach(() => {
  jest.restoreAllMocks();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

describe('R90 native Autonomous Personal identity after binding reassignment', () => {
  it('O1/O2: accepted claims stay attributed; old subject history is not shown to the new subject', async () => {
    const world = await createWorld();
    const provider = mockProvider();
    const oldSubject = world.seed.binding.subjectId as string;

    // Rev 1: the previous person states a preference through the supported capture.
    const t1 = await nativeTurn(world, world.seed.request.actorReference, OLD_PREF, OLD_FINAL);
    const g1 = await exportGraph(world);
    const oldClaims = acceptedClaimsFrom(g1, t1.sourceId);
    expect(oldClaims.length).toBeGreaterThan(0); // positive producer evidence, never zero edges
    for (const edge of oldClaims) expect(edge.source_node_uuid).toBe(oldSubject);
    expect(JSON.stringify(oldClaims)).toContain('British');
    const oldSource = g1.episodes.find((e) => e.uuid === t1.sourceId)!;
    expect(oldSource.content).toBe(OLD_PREF);

    // Other actor in the shared namespace (legitimate, attributed to its own subject).
    const otherActor = 'synthetic-other-actor';
    const otherSubject = await createOtherActor(world, otherActor);
    const t2 = await nativeTurn(world, otherActor, OTHER_PREF, OTHER_FINAL);
    const g2 = await exportGraph(world);
    const otherClaims = acceptedClaimsFrom(g2, t2.sourceId);
    expect(otherClaims.length).toBeGreaterThan(0);
    for (const edge of otherClaims) expect(edge.source_node_uuid).toBe(otherSubject);

    // Positive control BEFORE reassignment: the original actor sees its own claim and history.
    const control = await nativeTurn(
      world,
      world.seed.request.actorReference,
      'What do I prefer?',
      'Synthetic control answer.',
      'explicit',
    );
    const c = text(control.messages);
    const cSystem = c.filter((m) => m.startsWith('system:')).join('\n');
    // Own accepted claim is rendered for its own subject (positive control).
    expect(cSystem).toContain('British');
    expect(cSystem).toContain(`${OLD_NAME} preference`);
    expect(cSystem).toContain(oldSubject);
    // The other actor's accepted claim is NOT rendered as this actor's fact.
    expect(cSystem).not.toContain('evenings');
    expect(cSystem).not.toContain(OTHER_NAME);
    expect(cSystem).not.toContain(otherSubject);
    // Default (no reassignment): shared namespace history unchanged.
    expect(c.filter((m) => m === `human:${OLD_PREF}`)).toHaveLength(1);
    expect(c.filter((m) => m === `ai:${OLD_FINAL}`)).toHaveLength(1);
    expect(c.filter((m) => m === `human:${OTHER_PREF}`)).toHaveLength(1);
    expect(c.filter((m) => m === `ai:${OTHER_FINAL}`)).toHaveLength(1);

    // Reassign the same actor/binding to a different person.
    const newSubject = await reassign(world);
    const t3 = await nativeTurn(world, world.seed.request.actorReference, NEW_PREF, NEW_FINAL);
    const g3 = await exportGraph(world);
    const newClaims = acceptedClaimsFrom(g3, t3.sourceId);
    expect(newClaims.length).toBeGreaterThan(0);
    for (const edge of newClaims) expect(edge.source_node_uuid).toBe(newSubject);
    // Old claims are never re-attributed.
    for (const edge of oldClaims)
      expect(g3.edges.find((row) => row.uuid === edge.uuid)?.source_node_uuid).toBe(oldSubject);

    const after = await nativeTurn(
      world,
      world.seed.request.actorReference,
      'What do I prefer?',
      'Synthetic later answer.',
      'explicit',
    );
    const rendered = text(after.messages);
    if (process.env.R90_DUMP_DIR)
      fs.writeFileSync(
        join(process.env.R90_DUMP_DIR, 'r90-after-messages.json'),
        JSON.stringify(rendered, null, 2),
      );
    const all = rendered.join('\n');
    const system = rendered.filter((m) => m.startsWith('system:')).join('\n');
    // O1: governed claims — only the current subject's own accepted claim, attributed to the current subject.
    expect(system).toContain('Australian');
    expect(system).toContain(`${NEW_NAME} preference`);
    expect(system).toContain(newSubject);
    expect(system).not.toContain('British');
    expect(system).not.toContain(OLD_NAME);
    expect(system).not.toContain(oldSubject);
    expect(system).not.toContain('evenings');
    expect(system).not.toContain(otherSubject);
    // O2: the previous subject's own turns (source, final, control) are absent from every surface.
    expect(all).not.toContain('British');
    expect(all).not.toContain(OLD_FINAL);
    expect(all).not.toContain('Synthetic control answer.');
    expect(rendered.filter((m) => m === 'human:What do I prefer?')).toHaveLength(0);
    // Current subject's own committed turn and native final are kept exactly once.
    expect(rendered.filter((m) => m === `human:${NEW_PREF}`)).toHaveLength(1);
    expect(rendered.filter((m) => m === `ai:${NEW_FINAL}`)).toHaveLength(1);
    // Legitimate other actor in the shared namespace is kept exactly once.
    expect(rendered.filter((m) => m === `human:${OTHER_PREF}`)).toHaveLength(1);
    expect(rendered.filter((m) => m === `ai:${OTHER_FINAL}`)).toHaveLength(1);
    // Nothing was rewritten: old claims/ops keep their historical subject and binding.
    const g4 = await exportGraph(world);
    for (const edge of oldClaims)
      expect(g4.edges.find((row) => row.uuid === edge.uuid)).toEqual(
        g1.edges.find((row) => row.uuid === edge.uuid),
      );
    expect(g4.episodes.find((e) => e.uuid === t1.sourceId)).toEqual(oldSource);

    // An unreassigned other actor keeps the existing shared-namespace contract (sees A's old turns).
    const otherRead = text(
      (await nativeTurn(world, otherActor, 'What do I like?', 'Synthetic other later.', 'explicit'))
        .messages,
    );
    expect(otherRead.filter((m) => m === `human:${OLD_PREF}`)).toHaveLength(1);
    expect(otherRead.filter((m) => m === `human:${NEW_PREF}`)).toHaveLength(1);
    expect(otherRead.filter((m) => m.startsWith('system:')).join('\n')).not.toContain('British');
    expect(provider).toHaveBeenCalled();
  });
});
