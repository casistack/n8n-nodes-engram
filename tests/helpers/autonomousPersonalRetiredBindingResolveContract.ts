/**
 * plan087 R88 storage-level contract for the strict retired-binding variant of the exhausted V4 resolution. The SAME
 * observable assertions run against embedded Graphology and actual Neo4j through IGraphStorage (a skipped backend is
 * not passing evidence). Synthetic data and a mocked provider only; lease/deadline values are the unchanged
 * production values.
 */
import { createHash } from 'node:crypto';
import {
  decisionKind,
  grantFor,
  installProvider,
  opsFor,
  sourcesFor,
  waitForExpiry,
  workerAttempt,
  type ResumeHarness,
} from './autonomousPersonalResumeContract';

const canon = (value: unknown) => JSON.stringify(value);
const hash = (label: string) => createHash('sha256').update(label).digest('hex');
type Ref = { bindingId: string; revision: number; subjectId: string; fingerprint: string };
const refOf = (record: Ref): Ref => ({
  bindingId: record.bindingId,
  revision: record.revision,
  subjectId: record.subjectId,
  fingerprint: record.fingerprint,
});

async function reassign(h: ResumeHarness, expectedRevision: number): Promise<Ref> {
  const time = new Date().toISOString();
  const subject = await h.store.addEntity({
    group_id: h.seed.binding.namespace,
    name: `Synthetic reassigned subject ${expectedRevision}`,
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
  const record = await h.store.automaticBindingCommand!({
    action: 'reassign',
    namespace: h.seed.binding.namespace,
    bindingId: h.seed.binding.bindingId,
    expectedRevision,
    subjectId: subject.uuid,
    authorizedBy: 'synthetic-reviewer',
    reason: 'Synthetic reassignment',
  } as never);
  return refOf(record as unknown as Ref);
}

export function defineRetiredBindingResolveContract(
  backend: string,
  harness: () => ResumeHarness,
): void {
  describe(`R88 retired-binding exhausted V4 resolution contract (${backend})`, () => {
    it('proves the historical reference from the current record, refuses everything else byte-equal, cancels once, survives a later revision', async () => {
      const h = harness();
      const provider = installProvider('ok');
      const turn = 'r88-X';
      const crash = jest
        .spyOn(h.store, 'prepareAutonomousPersonalCaptureProviderV4')
        .mockRejectedValue(new Error('synthetic crash before provider'));
      await workerAttempt(h, turn, 'exec:X1', null);
      let op = (await opsFor(h, turn))[0]!;
      for (const generation of [2, 3, 4]) {
        await waitForExpiry(h, op);
        const attempt = await workerAttempt(h, turn, `exec:X${generation}`, grantFor(op));
        expect(attempt.outcome.claim).toMatchObject({ claimKind: 'resume', generation });
        op = (await opsFor(h, turn))[0]!;
      }
      crash.mockRestore();
      expect(op).toMatchObject({ state: 'leased', generation: 4 });
      const historical = op.identity.binding as Ref;
      const current = await reassign(h, historical.revision);
      expect(current).toMatchObject({ bindingId: historical.bindingId, revision: 2 });
      const sourceBefore = canon(await sourcesFor(h, turn));

      const resolve = (overrides: Record<string, unknown> = {}) =>
        h.store.resolveRetiredBindingAutonomousPersonalCaptureV4!({
          namespace: op.identity.namespace,
          issuer: op.identity.issuer,
          actorReference: op.identity.actorReference,
          turn,
          operationId: op.operationId,
          historicalBinding: historical,
          currentBinding: current,
          attemptHash: hash('retired-audit-1'),
          ...overrides,
        });
      const refusedUnchanged = async (reason: string, overrides = {}) => {
        const before = canon(await opsFor(h, turn));
        expect(await resolve(overrides)).toEqual({ kind: 'refused', reason });
        expect(canon(await opsFor(h, turn))).toBe(before);
      };

      // The existing variant is NOT relaxed: the current binding cannot resolve the old-revision operation.
      const before = canon(await opsFor(h, turn));
      expect(
        await h.store.resolveExhaustedAutonomousPersonalCaptureV4!({
          namespace: op.identity.namespace,
          issuer: op.identity.issuer,
          actorReference: op.identity.actorReference,
          turn,
          operationId: op.operationId,
          binding: current,
          attemptHash: hash('retired-audit-1'),
        }),
      ).toEqual({ kind: 'refused', reason: 'binding_mismatch' });
      expect(canon(await opsFor(h, turn))).toBe(before);

      await refusedUnchanged('lease_live');
      await waitForExpiry(h, op);
      await refusedUnchanged('current_binding_changed', {
        currentBinding: { ...current, revision: 3 },
      });
      await refusedUnchanged('current_binding_changed', {
        currentBinding: { ...current, fingerprint: 'c'.repeat(64) },
      });
      await refusedUnchanged('current_binding_changed', { currentBinding: historical });
      await refusedUnchanged('historical_binding_unproven', {
        historicalBinding: { ...historical, fingerprint: 'd'.repeat(64) },
      });
      await refusedUnchanged('historical_binding_unproven', {
        historicalBinding: { ...historical, subjectId: current.subjectId },
      });
      await refusedUnchanged('historical_binding_unproven', { historicalBinding: current });
      await refusedUnchanged('operation_mismatch', {
        operationId: '00000000-0000-4000-8000-000000000000',
      });
      await refusedUnchanged('operation_not_found', { turn: 'r88-other' });
      await refusedUnchanged('binding_inactive', { actorReference: 'actor:unknown' });
      await refusedUnchanged('invalid_input', { extra: true });
      await refusedUnchanged('invalid_input', { attemptHash: 'not-a-hash' });

      const first = await resolve();
      expect(first).toMatchObject({
        kind: 'cancelled',
        replay: false,
        operationId: op.operationId,
        sourceId: op.identity.sourceId,
        generation: 4,
        terminalReceipt: { kind: 'cancelled', acceptedCoverage: 'none' },
      });
      const cancelled = (await opsFor(h, turn))[0]!;
      expect(cancelled).toMatchObject({ state: 'cancelled', generation: 4 });
      // Historical identity/binding, descriptor, begin hash and source provenance are never rewritten.
      expect(canon(cancelled.identity)).toBe(canon(op.identity));
      expect(canon(cancelled.identity.binding)).toBe(canon(historical));
      expect(canon(cancelled.descriptor)).toBe(canon(op.descriptor));
      expect(cancelled.beginCallHash).toBe(op.beginCallHash);
      expect(cancelled.attempts.slice(0, -1)).toEqual(op.attempts);
      expect(canon(await sourcesFor(h, turn))).toBe(sourceBefore);
      expect(provider.calls).toBe(0);

      const snapshot = canon(await opsFor(h, turn));
      expect(await resolve()).toEqual({ ...first, replay: true });
      expect(canon(await opsFor(h, turn))).toBe(snapshot);
      await refusedUnchanged('already_terminal', { attemptHash: hash('retired-audit-2') });

      // Later revision: the stale current reference is refused; the fresh one replays the same receipt (lost ACK).
      const later = await reassign(h, current.revision);
      await refusedUnchanged('current_binding_changed');
      expect(await resolve({ currentBinding: later })).toEqual({ ...first, replay: true });
      expect(canon(await opsFor(h, turn))).toBe(snapshot);

      // Never reopened.
      const after = await workerAttempt(h, turn, 'exec:X5', grantFor(op));
      expect(after.outcome.claim).toBeNull();
      expect(decisionKind(after.completed)).not.toBe('original_turn');
      expect(provider.calls).toBe(0);
      expect(canon(await opsFor(h, turn))).toBe(snapshot);
    }, 900_000);
  });
}
