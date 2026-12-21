import { createHash } from 'node:crypto';
import { mergeHistory } from '../../../src/deferred/DeferredHistory';
import { selectHistory } from '../../../src/memory/HistorySelection';
import { MemoryPolicySchema, type EpisodicNode, type GraphData } from '../../../src/schemas';

/**
 * plan087 R89: graph history of the deferred personal read withholds the SAME actor's turns recorded under another
 * binding (previous subject after a reassignment). Withholding only: annotations never grant a read, other actors and
 * legacy/unattributed namespace history are kept, and the default (never reassigned) path is unchanged.
 */
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const NS = 'ns-a';
const REV1 = { bindingId: 'b-1', revision: 1, subjectId: 'subj-old', fingerprint: 'fp-1' };
const REV2 = { bindingId: 'b-1', revision: 2, subjectId: 'subj-new', fingerprint: 'fp-2' };
const STREAM = { store: 'store-1', namespace: NS, issuer: 'iss-1', actor: 'actor-1' };
const at = (s: number) => new Date(Date.UTC(2026, 10, 13, 12, 0, s)).toISOString();
type Json = Record<string, unknown>;

const ownerOf = (actor: string, binding: Json | null, key = 'engram_write_owner_v4'): Json => ({
  [key]: {
    storeHash: STREAM.store,
    namespace: NS,
    issuer: STREAM.issuer,
    actorReference: actor,
    binding,
  },
});
const ep = (uuid: string, s: number, attributes: Json = {}, role = 'human'): EpisodicNode =>
  ({
    uuid,
    group_id: NS,
    role,
    episode_kind: role === 'human' ? 'active_human' : 'assistant_reply',
    content: `content ${uuid}`,
    created_at: at(s),
    reference_time: at(s),
    attributes,
  }) as unknown as EpisodicNode;
const op = (sourceId: string, actor: string, binding: Json): Json => ({
  operationId: `op-${sourceId}`,
  version: 4,
  state: 'committed',
  identity: {
    storeHash: STREAM.store,
    namespace: NS,
    issuer: STREAM.issuer,
    actorReference: actor,
    sourceId,
    role: 'human',
    binding,
  },
});

function contents(current: Json, episodes: EpisodicNode[], ops: Json[] = []): string[] {
  const merged = mergeHistory({
    graphEpisodes: JSON.parse(JSON.stringify(episodes)) as EpisodicNode[],
    journalTurns: [],
    window: 50,
    policy: MemoryPolicySchema.parse({}),
    filtering: false,
    namespaceGraph: {
      episodes,
      automatic_operations_v1: { operations: ops },
    } as unknown as GraphData,
    selectHistory,
    trusted: { authority: { ...STREAM, ...current }, current: { sequence: 99 } },
    contentHash: hash,
  });
  return merged.messages.map((m) => m.content.replace('content ', ''));
}

describe('deferred history: retired-binding identity boundary (R89)', () => {
  const mixed = () => [
    ep('own-rev1', 1, ownerOf('actor-1', REV1)),
    ep('own-rev2', 2, ownerOf('actor-1', REV2)),
    ep('other-actor-rev1', 3, ownerOf('actor-2', REV1)),
    ep('legacy', 4),
    ep('native-final-unbound', 5, ownerOf('actor-1', null, 'engram_write_owner_v2'), 'ai'),
    ep('v2-own-rev1', 6, ownerOf('actor-1', REV1, 'engram_write_owner_v2')),
  ];

  it('default path (current binding = recorded binding, never reassigned) is unchanged', () => {
    const episodes = [
      ep('own-rev1', 1, ownerOf('actor-1', REV1)),
      ep('other-actor-rev1', 3, ownerOf('actor-2', REV1)),
      ep('legacy', 4),
      ep('native-final-unbound', 5, ownerOf('actor-1', null, 'engram_write_owner_v2'), 'ai'),
    ];
    expect(contents(REV1, episodes, [op('own-rev1', 'actor-1', REV1)])).toEqual([
      'own-rev1',
      'other-actor-rev1',
      'legacy',
      'native-final-unbound',
    ]);
  });

  it('after reassignment: previous-binding own turns (v4, v2) and unprovable same-actor unbound records withheld; others kept', () => {
    expect(contents(REV2, mixed(), [op('own-rev1', 'actor-1', REV1)])).toEqual([
      'own-rev2',
      'other-actor-rev1',
      'legacy',
    ]);
  });

  it('a forged annotation claiming the current binding cannot grant a read the ledger attributes to an old binding', () => {
    const forged = ep('forged', 1, ownerOf('actor-1', REV2));
    expect(contents(REV2, [forged], [op('forged', 'actor-1', REV1)])).toEqual([]);
  });

  it('ledger attribution alone (no annotation) withholds the old binding source; another actor ledger entry does not', () => {
    const episodes = [ep('bare-own', 1), ep('bare-other', 2)];
    expect(
      contents(REV2, episodes, [
        op('bare-own', 'actor-1', REV1),
        op('bare-other', 'actor-2', REV1),
      ]),
    ).toEqual(['bare-other']);
  });

  it('annotations of another store/namespace/issuer are not treated as this actor stream', () => {
    const foreign = (field: string, value: string) => {
      const attributes = ownerOf('actor-1', REV1);
      (attributes.engram_write_owner_v4 as Json)[field] = value;
      return ep(`foreign-${field}`, 1, attributes);
    };
    expect(
      contents(REV2, [
        foreign('storeHash', 'store-x'),
        foreign('namespace', 'ns-x'),
        foreign('issuer', 'iss-x'),
      ]),
    ).toEqual(['foreign-storeHash', 'foreign-namespace', 'foreign-issuer']);
  });

  it.each(['committed', 'leased', 'failed', 'interrupted', 'cancelled'])(
    'old-binding own source is withheld whatever its operation state (%s); current-binding source kept',
    (state) => {
      const episodes = [
        ep('old', 1, ownerOf('actor-1', REV1)),
        ep('cur', 2, ownerOf('actor-1', REV2)),
      ];
      const ops = [
        { ...op('old', 'actor-1', REV1), state },
        { ...op('cur', 'actor-1', REV2), state },
      ];
      expect(contents(REV2, episodes, ops)).toEqual(['cur']);
    },
  );

  it('a revision-equal but otherwise different binding (forged subject/fingerprint) is withheld', () => {
    const odd = ep('odd', 1, ownerOf('actor-1', { ...REV2, subjectId: 'subj-other' }));
    expect(contents(REV2, [odd])).toEqual([]);
  });
});
