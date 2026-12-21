import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import { EngramChatMemory } from '../../src/memory/EngramChatMemory';
import { EpisodeTraverser } from '../../src/traversal/EpisodeTraverser';
import {
  DEFERRED_SIDECAR_SUFFIX,
  DeferredSidecarPresentError,
} from '../../src/storage/DeferredSidecarGuard';
import { acquirePersistLockV2 } from '../../src/storage/PersistLockV2';

/**
 * Regression (R65, root review of R64): the graph-only export guard was placed on GraphologyStorage.exportGraph,
 * which most internal snapshot/mutation paths also call. Once a deferred journal existed, normal memory capture,
 * replay, recall traversal and extraction snapshots all failed. The guard belongs on user-facing graph-only export
 * and destructive clear/delete operations only; internal validated snapshot operations keep working.
 */
describe('deferred journal present: internal snapshots keep working, user-facing graph-only export refuses', () => {
  let dir: string;
  let persistPath: string;
  let storage: GraphologyStorage;
  let group: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engram-sidecar-boundary-'));
    persistPath = join(dir, 'memory.json');
    group = randomUUID();
    storage = new GraphologyStorage(persistPath);
    await storage.initialize();
  });
  afterEach(async () => {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const memory = () =>
    new EngramChatMemory({
      storage,
      groupId: group,
      enableExtraction: false,
      contextWindow: 4,
      minRelevanceScore: 0,
    } as ConstructorParameters<typeof EngramChatMemory>[0]);

  it('captures, replays and traverses after the journal exists (default path unchanged)', async () => {
    await memory().saveContext({ input: 'My favourite colour is cobalt.' }, { output: 'Noted.' });
    await writeFile(persistPath + DEFERRED_SIDECAR_SUFFIX, '');

    // Capture through the actual memory entry, which appends through validated internal snapshots.
    await memory().saveContext({ input: 'I live in Accra.' }, { output: 'Got it.' });
    const replay = await memory().chatHistory.getMessages();
    expect(replay.map((m) => String(m.content))).toEqual(
      expect.arrayContaining(['My favourite colour is cobalt.', 'I live in Accra.']),
    );
    expect(replay.some((m) => m instanceof HumanMessage)).toBe(true);
    expect(replay.some((m) => m instanceof AIMessage)).toBe(true);

    await expect(storage.readExtractionSnapshot(group)).resolves.toMatchObject({
      episodes: expect.any(Array),
    });
    await expect(
      new EpisodeTraverser().traverseFromRecentEpisodes(storage, group),
    ).resolves.toBeDefined();
    // Internal reads stay available to monitoring/trigger callers.
    const graph = await storage.exportGraph(group);
    expect(graph.episodes.length).toBeGreaterThanOrEqual(2);

    // Reload from disk proves the post-journal capture persisted.
    await storage.close();
    storage = new GraphologyStorage(persistPath);
    await storage.initialize();
    expect((await storage.exportGraph(group)).episodes.length).toBe(graph.episodes.length);
  });

  it('refuses user-facing graph-only export and destructive clears while any journal file exists', async () => {
    await memory().saveContext({ input: 'hello' }, { output: 'hi' });
    // Default path: no journal, user-facing export works.
    await expect(storage.assertCompleteGraphExport('graph export')).resolves.toBeUndefined();
    for (const suffix of ['', '-wal', '-shm']) {
      const file = persistPath + DEFERRED_SIDECAR_SUFFIX + suffix;
      await writeFile(file, '');
      await expect(storage.assertCompleteGraphExport('graph export')).rejects.toBeInstanceOf(
        DeferredSidecarPresentError,
      );
      await expect(storage.clearAll({ allowQueued: true })).rejects.toBeInstanceOf(
        DeferredSidecarPresentError,
      );
      await expect(storage.clearGroup(group, { allowQueued: true })).rejects.toBeInstanceOf(
        DeferredSidecarPresentError,
      );
      await rm(file);
    }
    expect((await storage.exportGraph(group)).episodes.length).toBeGreaterThan(0);
  });
  // R66: the guard ran only before the mutation queue and the cross-process persist lock. A deferred admission (which
  // creates the journal while holding the same lock) could run in between, and the destructive persist then
  // orphaned the newly queued journal turn. The guard is re-checked under the lock before any destructive change.
  it('refuses clear, delete and purge when a journal is admitted between the early check and the lock', async () => {
    await memory().saveContext({ input: 'My favourite colour is cobalt.' }, { output: 'Noted.' });
    const ops: Array<[string, () => Promise<unknown>]> = [
      ['clear all', () => storage.clearAll({ allowQueued: true })],
      ['clear group', () => storage.clearGroup(group, { allowQueued: true })],
      [
        'episode deletion',
        async () =>
          storage.deleteEpisode((await storage.exportGraph(group)).episodes[0]!.uuid, {
            repair_chain: true,
          }),
      ],
      ['episode purge', () => storage.purgeEpisodes(group, {}, { limit: 10 })],
    ];
    const episodesBefore = (await storage.exportGraph(group)).episodes
      .map((episode) => episode.uuid)
      .sort();
    for (const [name, op] of ops) {
      const journal = persistPath + DEFERRED_SIDECAR_SUFFIX;
      // Another writer (the admission) holds the store lock; the operation passes its early check and waits.
      const release = await acquirePersistLockV2({}, persistPath, undefined, {
        timeoutMs: 5000,
        staleMs: 30000,
        heartbeatMs: 50,
      });
      const pending = op().then(
        () => 'completed',
        (error: unknown) => error,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      await writeFile(journal, ''); // first admission created the journal under the lock
      await release();
      const outcome = await pending;
      expect({ name, outcome }).toEqual({ name, outcome: expect.any(DeferredSidecarPresentError) });
      await rm(journal);
      // Nothing was removed, in memory or on disk.
      expect((await storage.exportGraph(group)).episodes.map((e) => e.uuid).sort()).toEqual(
        episodesBefore,
      );
      const reloaded = new GraphologyStorage(persistPath);
      await reloaded.initialize();
      expect((await reloaded.exportGraph(group)).episodes.map((e) => e.uuid).sort()).toEqual(
        episodesBefore,
      );
      await reloaded.close();
    }
  });
});
