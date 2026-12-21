// R88: embedded half of the retired-binding resolution storage contract (actual Neo4j half in the .neo4j test).
import * as fs from 'node:fs';
import { join } from 'node:path';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import { seedAutonomousPersonalCaptureSubject } from '../helpers/autonomousPersonalCaptureBackend';
import { type ResumeHarness } from '../helpers/autonomousPersonalResumeContract';
import { defineRetiredBindingResolveContract } from '../helpers/autonomousPersonalRetiredBindingResolveContract';
import { tempRoot } from '../helpers/deferredFixtures';

// Embedded backend clock = Date; time is moved with the fake system clock only (real timers kept).
let harness: (ResumeHarness & { persistPath: string }) | undefined;
let root: string;

beforeEach(async () => {
  root = tempRoot('engram-r88-retired-');
  const workflowId = 'wf-r88';
  const persistPath = join(root, `${workflowId}-engram.json`);
  const store = new GraphologyStorage(persistPath);
  await store.initialize();
  const seed = await seedAutonomousPersonalCaptureSubject(store);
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
  harness = {
    store,
    seed,
    workflowId,
    persistPath,
    advancePast: async (epochMs: number) => {
      jest.setSystemTime(Math.max(Date.now(), epochMs) + 1_000);
    },
  };
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await (harness?.store as GraphologyStorage | undefined)?.close();
  fs.rmSync(root, { recursive: true, force: true });
  harness = undefined;
});

defineRetiredBindingResolveContract('embedded', () => harness!);
