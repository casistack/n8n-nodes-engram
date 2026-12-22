/**
 * R87 storage-level contract for the operator resolution of an exhausted V4 human operation. The SAME observable
 * assertions run against embedded Graphology and actual Neo4j (a skipped backend is not passing evidence). Synthetic
 * data and a mocked provider only; lease/deadline values are the unchanged production values.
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
  type V4Op,
} from './autonomousPersonalResumeContract';

const canon = (value: unknown) => JSON.stringify(value);
const hash = (label: string) => createHash('sha256').update(label).digest('hex');

export function defineExhaustedResolveContract(
  backend: string,
  harness: () => ResumeHarness,
): void {
  describe(`R87 exhausted V4 resolution contract (${backend})`, () => {
    it('refuses every non-exhausted/foreign/live request byte-equal, then cancels the exhausted op once with an immutable receipt', async () => {
      const h = harness();
      const provider = installProvider('ok');
      const turn = 'r87-X';
      const resolve = (op: V4Op, overrides: Record<string, unknown> = {}) =>
        h.store.resolveExhaustedAutonomousPersonalCaptureV4!({
          namespace: op.identity.namespace,
          issuer: op.identity.issuer,
          actorReference: op.identity.actorReference,
          turn,
          operationId: op.operationId,
          binding: op.identity.binding,
          attemptHash: hash('operator-audit-1'),
          ...overrides,
        });
      const refusedUnchanged = async (op: V4Op, reason: string, overrides = {}) => {
        const before = canon(await opsFor(h, turn));
        expect(await resolve(op, overrides)).toEqual({ kind: 'refused', reason });
        expect(canon(await opsFor(h, turn))).toBe(before);
      };

      // Generation 1 interrupted before the provider.
      const crash = jest
        .spyOn(h.store, 'prepareAutonomousPersonalCaptureProviderV4')
        .mockRejectedValue(new Error('synthetic crash before provider'));
      await workerAttempt(h, turn, 'exec:X1', null);
      let op = (await opsFor(h, turn))[0]!;
      expect(op).toMatchObject({ state: 'leased', generation: 1 });
      await waitForExpiry(h, op);
      // Not exhausted (generation 1, expired): refused, nothing written.
      await refusedUnchanged(op, 'not_exhausted');
      for (const generation of [2, 3, 4]) {
        if (generation > 2) await waitForExpiry(h, op);
        const attempt = await workerAttempt(h, turn, `exec:X${generation}`, grantFor(op));
        expect(attempt.outcome.claim).toMatchObject({ claimKind: 'resume', generation });
        op = (await opsFor(h, turn))[0]!;
      }
      crash.mockRestore();
      expect(op).toMatchObject({ state: 'leased', generation: 4 });
      const sourceBefore = canon(await sourcesFor(h, turn));

      // Live final lease, then wrong identity, binding, input and turn: all refused byte-equal.
      await refusedUnchanged(op, 'lease_live');
      await waitForExpiry(h, op);
      await refusedUnchanged(op, 'operation_mismatch', {
        operationId: '00000000-0000-4000-8000-000000000000',
      });
      const binding = op.identity.binding as { revision: number };
      await refusedUnchanged(op, 'binding_mismatch', {
        binding: { ...binding, revision: binding.revision + 1 },
      });
      await refusedUnchanged(op, 'operation_not_found', { turn: 'r87-other' });
      await refusedUnchanged(op, 'invalid_input', { attemptHash: 'not-a-hash' });
      await refusedUnchanged(op, 'invalid_input', { extra: true });
      await refusedUnchanged(op, 'binding_inactive', { actorReference: 'actor:unknown' });

      // Exhausted + expired + current binding: the existing V4 cancelled terminal, once.
      const first = await resolve(op);
      expect(first).toMatchObject({
        kind: 'cancelled',
        replay: false,
        operationId: op.operationId,
        sourceId: op.identity.sourceId,
        generation: 4,
        terminalReceipt: {
          version: 4,
          kind: 'cancelled',
          acceptedCoverage: 'none',
          operationId: op.operationId,
          sourceId: op.identity.sourceId,
          sourceHash: op.identity.sourceHash,
          descriptorHash: op.identity.descriptorHash,
        },
      });
      const cancelled = (await opsFor(h, turn))[0]!;
      expect(cancelled).toMatchObject({ state: 'cancelled', generation: 4 });
      expect(cancelled.lease).toBeUndefined();
      expect(canon(cancelled.terminalReceipt)).toBe(
        canon((first as { terminalReceipt: unknown }).terminalReceipt),
      );
      expect(cancelled.attempts.slice(0, -1)).toEqual(op.attempts);
      expect(cancelled.attempts.at(-1)).toEqual({
        attemptHash: hash('operator-audit-1'),
        at: cancelled.terminalReceipt!.terminalAt,
        disposition: 'cancelled',
      });
      // Identity, descriptor, source and binding unchanged; nothing extracted.
      expect(canon(cancelled.identity)).toBe(canon(op.identity));
      expect(canon(cancelled.descriptor)).toBe(canon(op.descriptor));
      expect(cancelled.beginCallHash).toBe(op.beginCallHash);
      expect(canon(await sourcesFor(h, turn))).toBe(sourceBefore);
      expect(provider.calls).toBe(0);

      // Lost ACK: the same request replays the same immutable receipt with no write; another audit is refused.
      const snapshot = canon(await opsFor(h, turn));
      const replay = await resolve(op);
      expect(replay).toEqual({ ...first, replay: true });
      expect(canon(await opsFor(h, turn))).toBe(snapshot);
      await refusedUnchanged(op, 'already_terminal', { attemptHash: hash('operator-audit-2') });

      // Never reopened: a resume grant on the cancelled op claims nothing and calls no provider.
      const after = await workerAttempt(h, turn, 'exec:X5', grantFor(op));
      expect(after.outcome.claim).toBeNull();
      expect(decisionKind(after.completed)).not.toBe('original_turn');
      expect(provider.calls).toBe(0);
      expect(canon(await opsFor(h, turn))).toBe(snapshot);
    }, 900_000);
  });
}
