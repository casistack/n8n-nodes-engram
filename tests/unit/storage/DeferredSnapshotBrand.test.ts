// Proposed permanent location: tests/unit/storage/DeferredSnapshotBrand.test.ts (R150, not executed).
// Synthetic data only; Graphology on a temp dir. Parent authority/freshness checks stay covered by
// the existing DeferredSnapshotToken, ParentReader and deferred-memory suites.
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { GraphData } from '../../../src/schemas/GraphData.schema';
import { SourceHydrationBudgetSchema } from '../../../src/schemas/ExtractionPolicy.schema';
import {
  CompositionalRetrievalSnapshotV3Schema as publicSchema,
  InternalImmutableCompositionalRetrievalSnapshotV3Schema as internalSchema,
} from '../../../src/schemas/CompositionalRetrievalSnapshotV3.schema';
import { getAutomaticClaimReadScopeWithAbsoluteDeadline } from '../../../src/storage/AutomaticClaimReadScope';
import { BoundedAutomaticCaptureJsonError } from '../../../src/storage/BoundedAutomaticCaptureJson';
import type { DeferredSnapshotTokenV1 } from '../../../src/storage/DeferredSnapshotToken';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import { getOwnedImmutableGraphData } from '../../../src/storage/ImmutableGraphSnapshot';
import * as lossless from '../../../src/storage/LosslessAutomaticCaptureGraph';
import { makeHumanFixture } from '../../helpers/automaticCommittedFixture';
import { seedAutonomousPersonalCaptureSubject } from '../../helpers/autonomousPersonalCaptureBackend';

const realParse = lossless.parseLosslessAutomaticCaptureGraph;
const backendNow = '2026-10-26T10:00:00.123Z';
const scope = () =>
  getAutomaticClaimReadScopeWithAbsoluteDeadline(
    SourceHydrationBudgetSchema.parse({ remaining: 512, deferred: 0 }),
    performance.now() + 20_000,
  );
const wrap = (graph: unknown) => ({ status: 'snapshot', graph, backendNow });
const isDeepFrozen = (value: unknown): boolean =>
  value === null ||
  typeof value !== 'object' ||
  (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));
const graphOf = (result: unknown): GraphData => {
  const value = result as { status: string; graph: GraphData };
  expect(value.status).toBe('snapshot');
  return value.graph;
};
const unscoped = (graph: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(graph).filter(([key]) => key !== 'group_id'));
/** Status/reason/graph outcome, ignoring backend clock and export time. */
const outcome = (parsed: ReturnType<typeof internalSchema.safeParse>) => {
  if (!parsed.success) return { success: false };
  const data = parsed.data;
  if (data.status !== 'snapshot')
    return { success: true, status: data.status, reason: data.reason };
  return { success: true, status: data.status, graph: { ...data.graph, exported_at: 'x' } };
};

afterEach(() => jest.restoreAllMocks());

describe('P1 schema pipelines: today public-then-internal vs proposed internal-then-internal', () => {
  const current = () => ({
    version: '2.0' as const,
    exported_at: '2026-10-26T10:00:00.000Z',
    entities: [
      {
        uuid: '00000000-0000-4000-8000-0000000000a1',
        name: 'Synthetic',
        group_id: 'p1-unit',
        summary: '',
        entity_type: 'concept',
        name_embedding: null,
        attributes: {
          zero: 0,
          negativeZero: -0,
          empty: '',
          nested: { list: [0, { deep: false }] },
        },
        created_at: '2026-10-26T10:00:00.000Z',
        updated_at: '2026-10-26T10:00:00.000Z',
      },
    ],
    edges: [],
    episodes: [],
  });
  const legacy = () => ({
    version: '1.0',
    exported_at: '2026-06-21T12:00:00.000Z',
    entities: [],
    edges: [],
    episodes: [
      {
        uuid: '00000000-0000-4000-8000-000000000001',
        group_id: 'legacy-group',
        content: 'First',
        role: 'human',
        reference_time: '2026-06-21T12:00:00.000Z',
        created_at: '2026-06-21T12:00:00.000Z',
      },
    ],
  });
  const withoutDefaults = () => {
    const graph = current();
    const entity: Record<string, unknown> = { ...graph.entities[0] };
    delete entity.summary; // the schema default would normalize the stored record
    return { ...graph, entities: [entity] };
  };
  const today = (graph: unknown) => {
    const storage = publicSchema.safeParse(wrap(graph));
    return internalSchema.safeParse(storage.success ? storage.data : { status: 'x' });
  };
  const proposed = (graph: unknown) => {
    const storage = internalSchema.safeParse(wrap(graph));
    return internalSchema.safeParse(storage.success ? storage.data : { status: 'x' });
  };

  it.each([
    ['ordinary current graph with attributes and numeric 0/-0', current],
    ['ledger-bearing human capture fixture', () => unscoped(makeHumanFixture().graph)],
  ])('accepts %s identically and reuses the brand only on the proposed path', (_name, make) => {
    const input = make();
    const before = today(input);
    const after = proposed(input);
    expect(after.success && after.data.status).toBe('snapshot');
    expect(outcome(after)).toEqual(outcome(before));

    const parser = jest.spyOn(lossless, 'parseLosslessAutomaticCaptureGraph');
    const first = internalSchema.parse(wrap(make()));
    expect(parser).toHaveBeenCalledTimes(1);
    if (first.status !== 'snapshot') throw new Error('expected snapshot');
    expect(isDeepFrozen(first.graph)).toBe(true);
    parser.mockClear();
    const again = internalSchema.parse(first);
    expect(again.status === 'snapshot' && again.graph).toBe(first.graph);
    expect(parser).not.toHaveBeenCalled();
  });

  it('preserves numeric 0 and -0 exactly on both pipelines', () => {
    for (const parsed of [today(current()), proposed(current())]) {
      if (!parsed.success || parsed.data.status !== 'snapshot')
        throw new Error('expected snapshot');
      const attributes = parsed.data.graph.entities[0]!.attributes as Record<string, unknown>;
      expect(Object.is(attributes.zero, 0)).toBe(true);
      expect(Object.is(attributes.negativeZero, -0)).toBe(true);
    }
  });

  it.each([
    ['legacy 1.0 root', legacy, { status: 'invalid', reason: 'invalid_snapshot' }],
    [
      'scoped root',
      () => ({ ...current(), group_id: 'p1-scope' }),
      { status: 'invalid', reason: 'invalid_snapshot' },
    ],
    [
      'record needing a default',
      withoutDefaults,
      { status: 'invalid', reason: 'invalid_snapshot' },
    ],
    [
      'undefined-valued key',
      () => ({ ...current(), metadata: undefined }),
      { status: 'invalid', reason: 'invalid_snapshot' },
    ],
    [
      // Real preflight record bound (BoundedAutomaticCaptureJson preflightNamedBound: > 100,000).
      '100,001 records',
      () => ({ ...current(), entities: Array.from({ length: 100_001 }, () => null) }),
      { status: 'deferred', reason: 'resource_exhausted' },
    ],
  ])('maps %s to the same failure on both pipelines', (_name, make, expected) => {
    expect(outcome(proposed(make()))).toEqual({ success: true, ...expected });
    expect(outcome(proposed(make()))).toEqual(outcome(today(make())));
  });

  it('an unbranded hostile owner value takes the full parse and returns an invalid result value', () => {
    const parser = jest.spyOn(lossless, 'parseLosslessAutomaticCaptureGraph');
    const result = internalSchema.safeParse(
      wrap(Object.freeze({ ...current(), entities: 'not-an-array' })),
    );
    expect(parser).toHaveBeenCalledTimes(1);
    // safeParse succeeds with a fixed failure value; it does not return success: false.
    expect(result).toEqual({
      success: true,
      data: { status: 'invalid', reason: 'invalid_snapshot' },
    });
  });
});

describe('P1 storage: deferred-hook snapshot is branded once and reused by the parent parse', () => {
  let dir: string;
  let store: GraphologyStorage;
  beforeEach(async () => {
    dir = fs.mkdtempSync(join(os.tmpdir(), 'engram-p1-brand-'));
    store = new GraphologyStorage(join(dir, 'store.json'));
    await store.initialize();
    await seedAutonomousPersonalCaptureSubject(store);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('hooked result is deep-frozen and the parent reparse is O(1) on the same root', async () => {
    const result = await store.readCompositionalRetrievalSnapshotV3(scope(), () => undefined);
    const graph = graphOf(result);
    expect(isDeepFrozen(graph)).toBe(true); // fail-before: public result is mutable
    const parser = jest.spyOn(lossless, 'parseLosslessAutomaticCaptureGraph');
    const parent = internalSchema.safeParse(result);
    expect(parent.success && parent.data.status === 'snapshot' && parent.data.graph).toBe(graph);
    expect(parser).not.toHaveBeenCalled(); // fail-before: one full parse
  });

  it('default path without a hook is unchanged: mutable, unbranded, fully reparsed by the parent', async () => {
    const result = await store.readCompositionalRetrievalSnapshotV3(scope());
    const graph = graphOf(result);
    expect(Object.isFrozen(graph)).toBe(false);
    expect(Object.isFrozen(graph.episodes)).toBe(false);
    expect(getOwnedImmutableGraphData(graph)).toBeUndefined();
    const parser = jest.spyOn(lossless, 'parseLosslessAutomaticCaptureGraph');
    const parent = internalSchema.safeParse(result);
    expect(parser).toHaveBeenCalledTimes(1);
    expect(parent.success && parent.data.status === 'snapshot' && parent.data.graph).not.toBe(
      graph,
    );
    graph.episodes.push(...[]);
  });

  it('parent outcome from the hooked read equals the parent outcome from the default read', async () => {
    const plain = await store.readCompositionalRetrievalSnapshotV3(scope());
    const hooked = await store.readCompositionalRetrievalSnapshotV3(scope(), () => undefined);
    const before = outcome(internalSchema.safeParse(plain));
    const after = outcome(internalSchema.safeParse(hooked));
    expect(after).toMatchObject({ success: true, status: 'snapshot' });
    expect(after).toEqual(before);
  });

  it.each([
    [
      'resource',
      () => new BoundedAutomaticCaptureJsonError('nodes'),
      'deferred',
      'resource_exhausted',
    ],
    [
      'invalid',
      () => new Error('Engram automatic capture: record_normalization'),
      'invalid',
      'invalid_snapshot',
    ],
  ])(
    'a %s fault in the result parse maps identically with and without a hook',
    async (_name, fault, status, reason) => {
      // Controlled fault injection: fail only the parse of the exact exported result graph.
      const target = store as unknown as { exportGraphData: (groupId?: string) => GraphData };
      const realExport = target.exportGraphData.bind(store);
      let exported: object | undefined;
      jest.spyOn(target, 'exportGraphData').mockImplementation((groupId?: string) => {
        const graph = realExport(groupId);
        exported = graph;
        return graph;
      });
      let faults = 0;
      jest.spyOn(lossless, 'parseLosslessAutomaticCaptureGraph').mockImplementation((value) => {
        if (exported !== undefined && value === exported) {
          faults++;
          throw fault();
        }
        return realParse(value);
      });
      const plain = await store.readCompositionalRetrievalSnapshotV3(scope());
      expect(faults).toBe(1);
      exported = undefined;
      const hooked = await store.readCompositionalRetrievalSnapshotV3(scope(), () => undefined);
      expect(faults).toBe(2);
      expect(plain).toEqual({ status, reason });
      expect(hooked).toEqual(plain);
    },
  );

  it('a changed store (H2 fallback) yields a fresh branded graph, never the earlier root', async () => {
    let token: DeferredSnapshotTokenV1 | undefined;
    const first = graphOf(
      await store.readCompositionalRetrievalSnapshotV3(scope(), (_graph, verified) => {
        token = verified;
      }),
    );
    // Same synthetic write as DeferredSnapshotToken.test.ts ("reports changed").
    await store.addEpisode({
      group_id: 'other-group',
      content: 'concurrent write',
      role: 'human',
      reference_time: '2026-11-13T00:00:00.000Z',
    });
    await expect(store.readUnchangedSnapshotV1(token!, () => 'x')).resolves.toEqual({
      status: 'changed',
    });
    const second = await store.readCompositionalRetrievalSnapshotV3(scope(), () => undefined);
    const graph = graphOf(second);
    expect(graph).not.toBe(first);
    expect(first.episodes.some((e) => e.content === 'concurrent write')).toBe(false);
    expect(graph.episodes.some((e) => e.content === 'concurrent write')).toBe(true);
    expect(isDeepFrozen(graph)).toBe(true);
    const parent = internalSchema.safeParse(second);
    expect(parent.success && parent.data.status === 'snapshot' && parent.data.graph).toBe(graph);
  });
});
