import { retiredBindingHistoryEpisodeIds } from '../../../src/storage/AutomaticBindingHistoryBoundary';
import type { EpisodicNode } from '../../../src/schemas';

const STREAM = { storeHash: 's', namespace: 'n', issuer: 'i', actorReference: 'a' };
const B1 = { bindingId: 'b', revision: 1, subjectId: 'old', fingerprint: 'f1' };
const B2 = { bindingId: 'b', revision: 2, subjectId: 'new', fingerprint: 'f2' };

const human = (uuid: string, turn: string, binding: unknown, stream: object = STREAM) =>
  ({
    uuid,
    attributes: { engram_write_owner_v4: { ...stream, turn, binding } },
  }) as unknown as EpisodicNode;
const final = (
  uuid: string,
  turn: string,
  parentOp: string,
  parentSource: string,
  stream: object = STREAM,
) =>
  ({
    uuid,
    attributes: {
      engram_write_owner_v2: {
        ...stream,
        turn,
        binding: null,
        assistantWriteAuthority: { parentOperationId: parentOp, sourceId: parentSource },
      },
    },
  }) as unknown as EpisodicNode;
const op = (
  operationId: string,
  sourceId: string,
  turn: string,
  binding: unknown,
  stream: object = STREAM,
) => ({
  operationId,
  identity: { ...stream, sourceId, turn, binding },
});

function world() {
  const episodes = [
    human('h1', 't1', B1),
    final('f1', 't1', 'o1', 'h1'),
    human('h2', 't2', B2),
    final('f2', 't2', 'o2', 'h2'),
    human('x1', 'tx', { ...B1, bindingId: 'other' }, { ...STREAM, actorReference: 'other' }),
    { uuid: 'legacy', attributes: {} } as unknown as EpisodicNode,
  ];
  const operations = [
    op('o1', 'h1', 't1', B1),
    op('fo1', 'f1', 't1', null),
    op('o2', 'h2', 't2', B2),
    op('fo2', 'f2', 't2', null),
    op('ox', 'x1', 'tx', { ...B1, bindingId: 'other' }, { ...STREAM, actorReference: 'other' }),
  ];
  return { episodes, operations };
}

describe('retiredBindingHistoryEpisodeIds (R90 shared boundary)', () => {
  it('after reassignment withholds the previous subject turn and its parent-proven final only', () => {
    const { episodes, operations } = world();
    const out = retiredBindingHistoryEpisodeIds(episodes, operations, { ...STREAM, binding: B2 });
    expect([...out].sort()).toEqual(['f1', 'h1']);
  });

  it('default (no reassignment, current = rev 1) withholds nothing', () => {
    const { episodes, operations } = world();
    const ep = episodes.filter((e) => !['h2', 'f2'].includes(e.uuid));
    const ops = operations.filter((o) => !['o2', 'fo2'].includes(o.operationId));
    expect(retiredBindingHistoryEpisodeIds(ep, ops, { ...STREAM, binding: B1 }).size).toBe(0);
  });

  it('a final whose parent proof is missing, foreign or forged fails closed after reassignment', () => {
    const { operations } = world();
    const cases = [
      final('g1', 't9', 'missing', 'h2'), // no such parent op
      final('g2', 't2', 'o2', 'h1'), // parent source mismatch
      final('g3', 't1', 'o2', 'h2'), // turn mismatch with parent op
      final('g4', 't2', 'ox', 'x1'), // foreign actor parent op
    ];
    const ops = [
      ...operations,
      op('fg1', 'g1', 't9', null),
      op('fg3', 'g3', 't1', null),
      op('fg4', 'g4', 't2', null),
    ];
    const out = retiredBindingHistoryEpisodeIds(cases, ops, { ...STREAM, binding: B2 });
    expect([...out].sort()).toEqual(['g1', 'g2', 'g3', 'g4']);
    // g2: no own final ledger op either. Without reassignment the same rows are untouched (default unchanged).
    expect(retiredBindingHistoryEpisodeIds(cases, ops, { ...STREAM, binding: B1 }).size).toBe(0);
  });

  it('a forged current annotation cannot override the ledger; malformed bindings never match', () => {
    const forged = human('h1', 't1', B2);
    const malformed = human('m1', 'tm', { ...B2, extra: 1 });
    const { operations } = world();
    const out = retiredBindingHistoryEpisodeIds([forged, malformed], operations, {
      ...STREAM,
      binding: B2,
    });
    expect([...out].sort()).toEqual(['h1', 'm1']);
  });

  it('other stores, namespaces, issuers and actors keep the shared-namespace contract', () => {
    const rows = ['storeHash', 'namespace', 'issuer', 'actorReference'].map((key, i) =>
      human(`k${i}`, 't', B1, { ...STREAM, [key]: 'foreign' }),
    );
    expect(retiredBindingHistoryEpisodeIds(rows, [], { ...STREAM, binding: B2 }).size).toBe(0);
  });

  it('deferred option keeps the R89 rule: unbound same-stream ledger sources are withheld', () => {
    const { episodes, operations } = world();
    const out = retiredBindingHistoryEpisodeIds(
      episodes,
      operations,
      { ...STREAM, binding: B2 },
      { unboundLedgerOpWithholds: true },
    );
    expect([...out].sort()).toEqual(['f1', 'f2', 'h1']);
  });
});
