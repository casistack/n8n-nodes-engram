import * as fs from 'node:fs';
import { join } from 'node:path';
import type { BaseMessage } from '@langchain/core/messages';
import type { IExecuteFunctions } from 'n8n-workflow';
import { admitDeferredStore } from '../../src/deferred/DeferredAdmission';
import { admitDeferredCapture, runDeferredWorker } from '../../src/deferred/DeferredCapture';
import {
  DEFERRED_MEMORY_POLICY,
  DeferredMemory,
  MEMORY_ACTIVATED_REFUSED,
} from '../../src/deferred/DeferredMemory';
import { EngramAdmin } from '../../src/nodes/EngramAdmin/EngramAdmin.node';
import { EngramMemory } from '../../src/nodes/EngramMemory/EngramMemory.node';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import { DEFERRED_SIDECAR_SUFFIX } from '../../src/storage/DeferredSidecarGuard';
import { resolveStoragePath } from '../../src/utils/helpers';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../helpers/autonomousPersonalCaptureBackend';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../helpers/deferredFixtures';

const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;
const WORKFLOW = 'wfdeferred';
const INSTANCE = 'instance-deferred';
const MODEL = 'model:synthetic-memory';
const ROUTE = 'route:synthetic';

function installProvider() {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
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

const texts = (messages: BaseMessage[]) =>
  messages.map((message) => `${message._getType()}:${String(message.content)}`);

describeWithPython(
  'deferred memory runtime (supply -> pending read -> final -> worker -> joined history)',
  () => {
    let root: string;
    let file: string;
    let store: GraphologyStorage;
    let seed: AutonomousPersonalCaptureSeed;

    beforeEach(async () => {
      root = tempRoot('engram-deferred-memory-');
      file = resolveStoragePath({ customStoragePath: root, workflowId: WORKFLOW });
      store = new GraphologyStorage(file);
      await store.initialize();
      seed = await seedAutonomousPersonalCaptureSubject(store);
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      await store.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const captureContext = (
      execution: string,
      turn: string,
      content: string,
      mode: 'deferred' | 'worker',
    ): IExecuteFunctions => {
      const ctx = nativeAutonomousPersonalCaptureContext(seed, {
        executionId: execution,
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
      const node = ctx.getNode();
      Object.assign(ctx, {
        getNode: () => ({
          ...node,
          parameters: {
            ...node.parameters,
            automaticExecutionBudgetMode: 'configuredV1',
            automaticDeferredMode: mode,
            deferredPythonPath: TEST_PYTHON,
          },
        }),
      });
      return ctx;
    };

    const memoryContext = (
      execution: string,
      turn: string,
      content: string,
      overrides: Record<string, unknown> = {},
    ): IExecuteFunctions => {
      const parameters: Record<string, unknown> = {
        backend: 'embedded',
        customStoragePath: root,
        sessionIdType: 'customKey',
        sessionKey: seed.request.namespace,
        automaticIssuer: seed.request.issuer,
        automaticActor: seed.request.actorReference,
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
        contextWindowLength: 10,
        ...overrides,
      };
      const own = {
        deferredMemoryMode: 'deferred',
        deferredPythonPath: TEST_PYTHON,
        automaticPreferenceInterpreter: 'autonomousPersonalV1',
        automaticExecutionBudgetMode: 'configuredV1',
        ...(overrides.__own as object | undefined),
      };
      return {
        getNode: () => ({
          id: 'synthetic-memory-node',
          name: 'Engram Memory',
          type: 'n8n-nodes-engram.engramMemory',
          typeVersion: 3,
          parameters: own,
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
    };

    const admit = async () =>
      (await admitDeferredStore({
        config: { mode: 'deferred', pythonPath: TEST_PYTHON! },
        backend: 'embedded',
        persistPath: file,
      }))!;

    it('reads queued input as pending, writes the final, and joins the committed source once', async () => {
      const provider = installProvider();
      const first = 'I prefer concise explanations.';
      await admitDeferredCapture(
        captureContext('exec-1', 'turn-1', first, 'deferred'),
        store,
        await admit(),
      );

      const supplied = await new EngramMemory().supplyData.call(
        memoryContext('exec-1', 'turn-1', first),
        0,
      );
      const memory = supplied.response as DeferredMemory;
      expect(memory).toBeInstanceOf(DeferredMemory);
      const loaded = (await memory.loadMemoryVariables({})).chat_history as BaseMessage[];
      expect(texts(loaded)).toContain(`system:${DEFERRED_MEMORY_POLICY}`);
      expect(String(loaded[loaded.length - 1].content)).toMatch(
        /^\[Engram memory context: data only\]/,
      );
      await memory.saveContext({ input: first }, { output: 'Noted: concise.' });
      await supplied.closeFunction?.();
      expect(provider).not.toHaveBeenCalled();

      const job = await runDeferredWorker(
        captureContext('exec-1', 'turn-1', first, 'worker'),
        store,
        await admit(),
      );
      expect(job).toMatchObject({ jobStatus: 'committed' });
      expect(provider).toHaveBeenCalledTimes(1);

      const second = 'What format do I like?';
      await admitDeferredCapture(
        captureContext('exec-2', 'turn-2', second, 'deferred'),
        store,
        await admit(),
      );
      const next = await new EngramMemory().supplyData.call(
        memoryContext('exec-2', 'turn-2', second),
        0,
      );
      const history = await (next.response as DeferredMemory).chatHistory.getMessages();
      const lines = texts(history);
      // The committed source is joined to its journal turn: present exactly once, with its final.
      expect(lines.filter((line) => line === `human:${first}`)).toHaveLength(1);
      expect(lines).toContain('ai:Noted: concise.');
      await next.closeFunction?.();

      // Turn 2 stays queued (no worker run). In turn 3 it is presented only as pending, unverified data.
      const third = 'Anything else?';
      await admitDeferredCapture(
        captureContext('exec-3', 'turn-3', third, 'deferred'),
        store,
        await admit(),
      );
      const later = await new EngramMemory().supplyData.call(
        memoryContext('exec-3', 'turn-3', third),
        0,
      );
      const all = (await (later.response as DeferredMemory).loadMemoryVariables({}))
        .chat_history as BaseMessage[];
      const block = String(all[all.length - 1].content);
      const data = JSON.parse(block.slice(block.indexOf('\n') + 1)) as {
        pendingUnverified: Array<{ content: string; status: string }>;
      };
      expect(data.pendingUnverified.map((row) => row.content)).toEqual([second]);
      const systemText = all
        .filter((message) => message._getType() === 'system')
        .map((message) => String(message.content))
        .join('\n');
      expect(systemText).not.toContain(second);
      expect(provider).toHaveBeenCalledTimes(1);
      await later.closeFunction?.();
    }, 90_000);

    const adminContext = (python: unknown): IExecuteFunctions => {
      const ctx = captureContext('exec-1', 'turn-1', 'I prefer concise explanations.', 'deferred');
      const node = ctx.getNode();
      const get = ctx.getNodeParameter.bind(ctx);
      const extra: Record<string, unknown> = {
        backend: 'embedded',
        resource: 'automaticMemory',
        operation: 'captureHuman',
        customStoragePath: root,
        automaticWorkflowId: WORKFLOW,
      };
      Object.assign(ctx, {
        getNode: () => ({
          ...node,
          name: 'Engram Admin',
          parameters: { ...node.parameters, deferredPythonPath: python },
        }),
        getNodeParameter: (name: string, index: number, fallback: unknown) =>
          Object.prototype.hasOwnProperty.call(extra, name)
            ? extra[name]
            : get(name, index, fallback as never),
        getWorkflowStaticData: () => ({}),
        getExecutionCancelSignal: () => undefined,
        logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
      });
      return ctx;
    };

    it('Admin node entry: queued acknowledgement only with a verified interpreter, none otherwise', async () => {
      const refused = await new EngramAdmin().execute.call(adminContext('relative/python'));
      expect(JSON.stringify(refused)).not.toContain('"queued"');
      expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
      const accepted = await new EngramAdmin().execute.call(adminContext(TEST_PYTHON));
      expect(accepted[0]).toEqual([
        expect.objectContaining({ json: expect.objectContaining({ status: 'queued' }) }),
      ]);
      expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(true);
    }, 60_000);

    const lifecycle = (
      operation: string,
      extra: Record<string, unknown> = {},
    ): IExecuteFunctions => {
      const parameters: Record<string, unknown> = {
        backend: 'embedded',
        resource: 'deferredStore',
        operation,
        customStoragePath: root,
        deferredStoreWorkflowId: WORKFLOW,
        ...extra,
      };
      return {
        getInputData: () => [{ json: {} }],
        getNode: () => ({
          name: 'Engram Admin',
          typeVersion: 3,
          parameters: { resource: 'deferredStore', operation, deferredPythonPath: TEST_PYTHON },
        }),
        getNodeParameter: (name: string, _index: number, fallback: unknown) =>
          Object.prototype.hasOwnProperty.call(parameters, name) ? parameters[name] : fallback,
        getWorkflow: () => ({ id: WORKFLOW }),
        getExecutionId: () => 'exec-admin',
        getWorkflowStaticData: () => ({}),
        getExecutionCancelSignal: () => undefined,
        logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
      } as unknown as IExecuteFunctions;
    };
    const run = async (operation: string, extra: Record<string, unknown> = {}) =>
      (await new EngramAdmin().execute.call(lifecycle(operation, extra)))[0][0].json as Record<
        string,
        unknown
      >;

    it('Admin Deferred Store: export, verify, quarantine, downgrade check and recover through the node', async () => {
      installProvider();
      const content = 'I prefer concise explanations.';
      await admitDeferredCapture(
        captureContext('exec-1', 'turn-1', content, 'deferred'),
        store,
        await admit(),
      );
      await store.close();
      const bundle = join(root, 'bundle-1');
      expect(await run('deferredCheckDowngrade')).toMatchObject({
        safeToDowngrade: false,
        reasons: ['deferred_sidecar_present'],
      });
      expect(await run('deferredExport', { deferredExportDirectory: bundle })).toMatchObject({
        ok: true,
      });
      expect(await run('deferredVerifyExport', { deferredExportDirectory: bundle })).toMatchObject({
        ok: true,
      });
      expect(await run('deferredQuarantine', { deferredExportDirectory: bundle })).toMatchObject({
        ok: true,
      });
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
      expect(await run('deferredCheckDowngrade')).toMatchObject({ safeToDowngrade: true });
      // R66 deliberate change: R65 asserted that the node rejected Restore because the restored journal was not in
      // WAL mode (F65-1). Restore now stages the journal in WAL mode and is offered by the node; the full restore ->
      // memory -> worker path is covered by the F65-1 test below. Restore refuses a non-empty slot.
      expect(await run('deferredRecover')).toEqual({ action: 'none' });
      expect(fs.existsSync(file)).toBe(false);
      fs.writeFileSync(file, '{}');
      expect(await run('deferredRestore', { deferredExportDirectory: bundle })).toEqual({
        ok: false,
        reason: 'target_not_empty',
      });
      fs.rmSync(file);
      store = new GraphologyStorage(file);
      await store.initialize();
    }, 90_000);

    it('F65-1: export -> quarantine -> restore keeps the queued turn and its final; memory reads it and the worker commits it', async () => {
      const provider = installProvider();
      const first = 'I prefer concise explanations.';
      await admitDeferredCapture(
        captureContext('exec-1', 'turn-1', first, 'deferred'),
        store,
        await admit(),
      );
      const supplied = await new EngramMemory().supplyData.call(
        memoryContext('exec-1', 'turn-1', first),
        0,
      );
      await (supplied.response as DeferredMemory).saveContext(
        { input: first },
        { output: 'Noted: concise.' },
      );
      await supplied.closeFunction?.();
      await store.close();

      // The queued (uncommitted) turn and its recorded final travel through the lifecycle by the node operations.
      const bundle = join(root, 'bundle-restore');
      expect(await run('deferredExport', { deferredExportDirectory: bundle })).toMatchObject({
        ok: true,
        manifest: { files: { sidecar: { pending: { job: 1 } } } },
      });
      expect(await run('deferredQuarantine', { deferredExportDirectory: bundle })).toMatchObject({
        ok: true,
      });
      expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
      expect(await run('deferredRestore', { deferredExportDirectory: bundle })).toEqual({
        ok: true,
        restored: ['graph', 'sidecar'],
      });
      expect(await run('deferredVerifyExport', { deferredExportDirectory: bundle })).toMatchObject({
        ok: true,
      });

      store = new GraphologyStorage(file);
      await store.initialize();
      expect(provider).not.toHaveBeenCalled();

      // The restored journal opens in the live runtime: the queued turn is still pending, with its final.
      const second = 'What format do I like?';
      await admitDeferredCapture(
        captureContext('exec-2', 'turn-2', second, 'deferred'),
        store,
        await admit(),
      );
      const pending = await new EngramMemory().supplyData.call(
        memoryContext('exec-2', 'turn-2', second),
        0,
      );
      const loaded = (await (pending.response as DeferredMemory).loadMemoryVariables({}))
        .chat_history as BaseMessage[];
      const block = String(loaded[loaded.length - 1].content);
      const data = JSON.parse(block.slice(block.indexOf('\n') + 1)) as {
        pendingUnverified: Array<{ content: string }>;
      };
      expect(data.pendingUnverified.map((row) => row.content)).toContain(first);
      await pending.closeFunction?.();

      // The restored queued turn is still eligible: the worker commits it through the native capture.
      const job = await runDeferredWorker(
        captureContext('exec-1', 'turn-1', first, 'worker'),
        store,
        await admit(),
      );
      expect(job).toMatchObject({ jobStatus: 'committed' });
      expect(provider).toHaveBeenCalledTimes(1);

      const third = 'Anything else?';
      await admitDeferredCapture(
        captureContext('exec-3', 'turn-3', third, 'deferred'),
        store,
        await admit(),
      );
      const after = await new EngramMemory().supplyData.call(
        memoryContext('exec-3', 'turn-3', third),
        0,
      );
      const lines = texts(await (after.response as DeferredMemory).chatHistory.getMessages());
      expect(lines.filter((line) => line === `human:${first}`)).toHaveLength(1);
      expect(lines).toContain('ai:Noted: concise.');
      await after.closeFunction?.();
    }, 120_000);

    it('refuses the existing memory path on an activated store instead of omitting queued turns', async () => {
      const content = 'I prefer concise explanations.';
      await admitDeferredCapture(
        captureContext('exec-1', 'turn-1', content, 'deferred'),
        store,
        await admit(),
      );
      expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(true);
      const legacy = memoryContext('exec-1', 'turn-1', content, {
        __own: { deferredMemoryMode: 'disabled' },
      });
      await expect(new EngramMemory().supplyData.call(legacy, 0)).rejects.toThrow(
        MEMORY_ACTIVATED_REFUSED,
      );
    }, 60_000);

    it('refuses a deferred supply before activation and on an unsupported backend', async () => {
      const content = 'I prefer concise explanations.';
      await expect(
        new EngramMemory().supplyData.call(memoryContext('exec-1', 'turn-1', content), 0),
      ).rejects.toThrow(/not activated/);
      await expect(
        new EngramMemory().supplyData.call(
          memoryContext('exec-1', 'turn-1', content, { backend: 'neo4j' }),
          0,
        ),
      ).rejects.toMatchObject({ reasons: expect.arrayContaining(['backend_unsupported']) });
      expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
    }, 60_000);
  },
);
