import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SourceHydrationBudgetSchema } from '../../../src/schemas/ExtractionPolicy.schema';
import { getAutomaticClaimReadScopeWithAbsoluteDeadline } from '../../../src/storage/AutomaticClaimReadScope';
import type { DeferredSnapshotTokenV1 } from '../../../src/storage/DeferredSnapshotToken';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import { seedAutonomousPersonalCaptureSubject } from '../../helpers/autonomousPersonalCaptureBackend';

const scope = () =>
  getAutomaticClaimReadScopeWithAbsoluteDeadline(
    SourceHydrationBudgetSchema.parse({ remaining: 512, deferred: 0 }),
    performance.now() + 20_000,
  );

describe('deferred snapshot tokens and the unchanged-snapshot hold', () => {
  let dir: string;
  let file: string;
  let store: GraphologyStorage;

  beforeEach(async () => {
    dir = fs.mkdtempSync(join(os.tmpdir(), 'engram-deferred-token-'));
    file = join(dir, 'store.json');
    store = new GraphologyStorage(file);
    await store.initialize();
    await seedAutonomousPersonalCaptureSubject(store);
  });
  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const tokenOf = async (owner: GraphologyStorage = store) => {
    let token: DeferredSnapshotTokenV1 | undefined;
    const result = await owner.readCompositionalRetrievalSnapshotV3(scope(), (_graph, verified) => {
      token = verified;
    });
    expect(result).toMatchObject({ status: 'snapshot' });
    return token!;
  };

  it('leaves the V3 snapshot output unchanged when no hook is passed (default path)', async () => {
    const plain = await store.readCompositionalRetrievalSnapshotV3(scope());
    const hooked = await store.readCompositionalRetrievalSnapshotV3(scope(), () => undefined);
    const strip = (value: unknown) => {
      const result = value as { graph: Record<string, unknown> };
      return { ...result, backendNow: 'x', graph: { ...result.graph, exported_at: 'x' } };
    };
    expect(strip(hooked)).toEqual(strip(plain));
  });

  it('runs the hook only for an unchanged store, exactly once per token', async () => {
    const token = await tokenOf();
    expect(token.persistPath).toBe(file);
    const hook = jest.fn(() => 'value');
    await expect(store.readUnchangedSnapshotV1(token, hook)).resolves.toEqual({
      status: 'unchanged',
      value: 'value',
    });
    await expect(store.readUnchangedSnapshotV1(token, hook)).rejects.toThrow(
      /invalid deferred snapshot hook/,
    );
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('refuses copied, forged and foreign tokens', async () => {
    const token = await tokenOf();
    const hook = jest.fn();
    await expect(store.readUnchangedSnapshotV1(Object.freeze({ ...token }), hook)).rejects.toThrow(
      /invalid deferred snapshot hook/,
    );
    const other = new GraphologyStorage(join(dir, 'other.json'));
    await other.initialize();
    await seedAutonomousPersonalCaptureSubject(other);
    const foreign = await tokenOf(other);
    await expect(store.readUnchangedSnapshotV1(foreign, hook)).rejects.toThrow(
      /invalid deferred snapshot hook/,
    );
    await other.close();
    expect(hook).not.toHaveBeenCalled();
  });

  it('reports changed (hook not run) after a write between the holds', async () => {
    const token = await tokenOf();
    await store.addEpisode({
      group_id: 'other-group',
      content: 'concurrent write',
      role: 'human',
      reference_time: '2026-11-13T00:00:00.000Z',
    });
    const hook = jest.fn();
    await expect(store.readUnchangedSnapshotV1(token, hook)).resolves.toEqual({
      status: 'changed',
    });
    expect(hook).not.toHaveBeenCalled();
  });
});
