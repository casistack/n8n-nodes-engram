import { createHash } from 'node:crypto';
import {
  mergeHistory,
  type DeferredJournalTurn,
  type DeferredTrustedState,
} from '../../../src/deferred/DeferredHistory';
import { selectHistory } from '../../../src/memory/HistorySelection';
import { MemoryPolicySchema, type EpisodicNode, type GraphData } from '../../../src/schemas';

/**
 * Deferred history chronology. Journal turns are ordered by admission time; a deferred worker materialises the human
 * source with created_at = COMMIT time and reference_time = admitted time. A source outside the journal history limit
 * must be ordered on the admission clock, but only when the integrity-checked ledger proves it belongs to the current
 * trusted authority. Fixtures are synthetic and follow the verifyReceipts contract (no mirrored implementation).
 */

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const NS = 'ns-a';
const BINDING = { bindingId: 'b-1', revision: 1, subjectId: 'subj-1', fingerprint: 'fp-1' };
const AUTH = { store: 'store-1', namespace: NS, issuer: 'iss-1', actor: 'actor-1', ...BINDING };
const POLICY_HASH = 'policy-h';
const at = (seconds: number): string =>
  new Date(Date.UTC(2026, 10, 13, 14, 39, 0) + seconds * 1000).toISOString();

interface Turn {
  seq: number;
  raw: string;
  final?: string;
  admitted: number;
  commit?: number; // undefined: not committed (no graph source)
}

type Json = Record<string, unknown>;

function identity(t: Turn, over: Json = {}): Json {
  return {
    storeHash: AUTH.store,
    namespace: NS,
    issuer: AUTH.issuer,
    actorReference: AUTH.actor,
    turn: `turn-${t.seq}`,
    role: 'human',
    sourceId: `src-${t.seq}`,
    contentHash: hash(t.raw),
    eventTimeMode: 'explicit',
    policyFingerprint: 'pf',
    descriptorHash: 'dh',
    sourceHash: `sh-${t.seq}`,
    binding: { ...BINDING },
    ...over,
  };
}

function receipt(t: Turn): Json {
  return {
    operationId: `op-${t.seq}`,
    sourceId: `src-${t.seq}`,
    sourceHash: `sh-${t.seq}`,
    descriptorHash: 'dh',
    policyFingerprint: 'pf',
  };
}

function operation(t: Turn, over: Json = {}, idOver: Json = {}): Json {
  return {
    operationId: `op-${t.seq}`,
    version: 4,
    state: 'committed',
    identity: identity(t, idOver),
    terminalReceipt: receipt(t),
    ...over,
  };
}

const OWNER_KEYS = [
  'storeHash',
  'namespace',
  'issuer',
  'actorReference',
  'turn',
  'role',
  'sourceId',
  'contentHash',
  'eventTimeMode',
  'policyFingerprint',
  'descriptorHash',
];

function owner(I: Json): Json {
  return { ...Object.fromEntries(OWNER_KEYS.map((k) => [k, I[k]])), binding: I.binding };
}

function sourceEpisode(
  t: Turn,
  ownerOver: Json = {},
  epOver: Partial<EpisodicNode> = {},
): EpisodicNode {
  return {
    uuid: `src-${t.seq}`,
    group_id: NS,
    role: 'human',
    episode_kind: 'active_human',
    content: t.raw,
    created_at: at(t.commit as number),
    reference_time: at(t.admitted),
    attributes: { engram_write_owner_v4: { ...owner(identity(t)), ...ownerOver } },
    ...epOver,
  } as unknown as EpisodicNode;
}

function legacyEpisode(
  uuid: string,
  role: 'human' | 'ai',
  content: string,
  created: number,
): EpisodicNode {
  return {
    uuid,
    group_id: NS,
    role,
    content,
    created_at: at(created),
    reference_time: at(created),
    attributes: {},
  } as unknown as EpisodicNode;
}

function journalTurn(t: Turn): DeferredJournalTurn {
  const committed = t.commit !== undefined;
  return {
    sequence: t.seq,
    authority: JSON.stringify(AUTH),
    human: t.raw,
    bodyDigest: hash(t.raw),
    wire: JSON.stringify({
      request: {
        turn: `turn-${t.seq}`,
        namespace: NS,
        issuer: AUTH.issuer,
        actorReference: AUTH.actor,
        source: { eventTime: { mode: 'explicit', value: at(t.admitted) } },
      },
      policyHash: POLICY_HASH,
      admittedAt: at(t.admitted),
    }),
    event: `turn-${t.seq}`,
    producerPolicy: POLICY_HASH,
    admittedAt: at(t.admitted),
    jobState: committed ? 'committed' : 'queued',
    receiptRaw: committed
      ? JSON.stringify({
          operationId: `op-${t.seq}`,
          policy: POLICY_HASH,
          sourceId: `src-${t.seq}`,
          terminalReceipt: receipt(t),
        })
      : null,
    final: t.final ?? null,
  };
}

const graphOf = (episodes: EpisodicNode[], ops: Json[]): GraphData =>
  ({ episodes, automatic_operations_v1: { operations: ops } }) as unknown as GraphData;

/** Storage order is created_at ascending (getRecentEpisodes contract). */
const byCreated = (episodes: EpisodicNode[]): EpisodicNode[] =>
  [...episodes].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

function run(opts: {
  graph: EpisodicNode[];
  ops: Json[];
  journal: Turn[];
  window: number;
  current: number;
  filtering?: boolean;
  policy?: Json;
  trusted?: DeferredTrustedState;
}): Array<[string, string, string]> {
  const graph = byCreated(opts.graph);
  const merged = mergeHistory({
    graphEpisodes: JSON.parse(JSON.stringify(graph)) as EpisodicNode[],
    journalTurns: opts.journal.map(journalTurn),
    window: opts.window,
    policy: MemoryPolicySchema.parse(opts.policy ?? {}),
    filtering: opts.filtering ?? false,
    namespaceGraph: graphOf(graph, opts.ops),
    selectHistory,
    trusted: opts.trusted ?? { authority: { ...AUTH }, current: { sequence: opts.current } },
    contentHash: hash,
  });
  return merged.messages.map((m) => [m.origin, m.role, m.content]);
}

// Observed R70 d123 shape: both workers committed after the NEXT turn was admitted.
const T1: Turn = {
  seq: 1,
  raw: 'RAW1 British English',
  final: 'FINAL1',
  admitted: 14.967,
  commit: 16.425,
};
const T2: Turn = {
  seq: 2,
  raw: 'RAW2 practical example',
  final: 'FINAL2',
  admitted: 15.849,
  commit: 18.038,
};

describe('deferred mergeHistory chronology (admission clock for ledger-proven sources)', () => {
  const observed = {
    graph: [sourceEpisode(T1), sourceEpisode(T2)],
    ops: [operation(T1), operation(T2)],
  };

  it('window 1: the newest exchange wins, not an older late-committed source (R70 d123 regression)', () => {
    expect(run({ ...observed, journal: [T2], window: 1, current: 3 })).toEqual([
      ['journal', 'ai', 'FINAL2'],
    ]);
  });

  it('windows narrower than the journal-joined turns keep strict recency', () => {
    expect(run({ ...observed, journal: [T2], window: 2, current: 3 })).toEqual([
      ['journal', 'human', 'RAW2 practical example'],
      ['journal', 'ai', 'FINAL2'],
    ]);
    expect(run({ ...observed, journal: [T2], window: 3, current: 3 })).toEqual([
      ['graph', 'human', 'RAW1 British English'],
      ['journal', 'human', 'RAW2 practical example'],
      ['journal', 'ai', 'FINAL2'],
    ]);
  });

  it('wide window with every turn joined is unchanged and each turn appears exactly once', () => {
    const out = run({ ...observed, journal: [T1, T2], window: 10, current: 3 });
    expect(out).toEqual([
      ['journal', 'human', 'RAW1 British English'],
      ['journal', 'ai', 'FINAL1'],
      ['journal', 'human', 'RAW2 practical example'],
      ['journal', 'ai', 'FINAL2'],
    ]);
  });

  it('every window over the observed pair yields the chronological suffix of the full history', () => {
    const full: Array<[string, string]> = [
      ['human', T1.raw],
      ['ai', 'FINAL1'],
      ['human', T2.raw],
      ['ai', 'FINAL2'],
    ];
    for (let window = 1; window <= 6; window++)
      for (const journal of [[T2], [T1, T2]]) {
        const out = run({ ...observed, journal, window, current: 3 }).map(([, r, c]) => [r, c]);
        // T1 unjoined contributes only its human source (its final lives in the journal row outside the limit).
        const expected = journal.length === 2 ? full : full.filter((m) => m[1] !== 'FINAL1');
        expect(out).toEqual(expected.slice(Math.max(0, expected.length - window)));
      }
  });

  it('delayed out-of-order worker commits are ordered by admission, including selection truncation', () => {
    const A: Turn = { seq: 1, raw: 'RAW-A', admitted: 10, commit: 21 }; // delayed worker
    const B: Turn = { seq: 2, raw: 'RAW-B', admitted: 11, commit: 20 };
    const C: Turn = { seq: 3, raw: 'RAW-C', admitted: 12 }; // queued, pending (not committed)
    const base = {
      graph: [sourceEpisode(A), sourceEpisode(B)],
      ops: [operation(A), operation(B)],
      current: 4,
    };
    expect(run({ ...base, journal: [C], window: 2 })).toEqual([
      ['graph', 'human', 'RAW-B'],
      ['journal', 'human', 'RAW-C'],
    ]);
    // Truncation before merge: with no journal rows, the newest admitted source must be selected (both paths).
    expect(run({ ...base, journal: [], window: 1 })).toEqual([['graph', 'human', 'RAW-B']]);
    expect(
      run({
        ...base,
        journal: [],
        window: 1,
        filtering: true,
        policy: { historyFilter: 'provenance' },
      }),
    ).toEqual([['graph', 'human', 'RAW-B']]);
  });

  it('filtering still applies provenance exclusions on the admission-ordered candidates', () => {
    const A: Turn = { seq: 1, raw: 'RAW-A', admitted: 10, commit: 30 };
    const tool = {
      ...legacyEpisode('tool-1', 'human', 'TOOL OUTPUT', 25),
      episode_kind: 'tool_output',
    } as unknown as EpisodicNode;
    expect(
      run({
        graph: [sourceEpisode(A), tool, legacyEpisode('leg-1', 'ai', 'LEGACY AI', 20)],
        ops: [operation(A)],
        journal: [],
        window: 2,
        current: 2,
        filtering: true,
        policy: { historyFilter: 'provenance' },
      }),
    ).toEqual([
      ['graph', 'human', 'RAW-A'],
      ['graph', 'ai', 'LEGACY AI'],
    ]);
  });

  it('default/legacy episodes (no deferred owner) keep created_at ordering exactly', () => {
    const legacy = [
      legacyEpisode('l1', 'human', 'L1', 1),
      legacyEpisode('l2', 'ai', 'L2', 2),
      legacyEpisode('l3', 'human', 'L3', 20),
    ];
    const J: Turn = { seq: 1, raw: 'J1', admitted: 10 };
    expect(run({ graph: legacy, ops: [], journal: [J], window: 3, current: 2 })).toEqual([
      ['graph', 'ai', 'L2'],
      ['journal', 'human', 'J1'],
      ['graph', 'human', 'L3'],
    ]);
  });

  it('ties: a graph source admitted at the same instant as a journal turn sorts before it', () => {
    const A: Turn = { seq: 1, raw: 'RAW-A', admitted: 10, commit: 40 };
    const B: Turn = { seq: 2, raw: 'RAW-B', final: 'FINAL-B', admitted: 10 };
    expect(
      run({ graph: [sourceEpisode(A)], ops: [operation(A)], journal: [B], window: 3, current: 3 }),
    ).toEqual([
      ['graph', 'human', 'RAW-A'],
      ['journal', 'human', 'RAW-B'],
      ['journal', 'ai', 'FINAL-B'],
    ]);
  });

  describe('annotation is not trusted without current ledger authority (created_at kept)', () => {
    // Each case leaves T1's source on the commit clock, so it sorts after the T2 journal turn (pre-fix ordering).
    const stale = [['graph', 'human', 'RAW1 British English']];
    const cases: Array<
      [string, { graph: EpisodicNode[]; ops: Json[]; trusted?: DeferredTrustedState }]
    > = [
      [
        'annotation with no ledger operation',
        { graph: [sourceEpisode(T1), sourceEpisode(T2)], ops: [operation(T2)] },
      ],
      [
        'duplicate ledger operations for the source',
        {
          graph: [sourceEpisode(T1), sourceEpisode(T2)],
          ops: [operation(T1), operation(T1, { operationId: 'op-1b' }), operation(T2)],
        },
      ],
      [
        'uncommitted ledger operation',
        {
          graph: [sourceEpisode(T1), sourceEpisode(T2)],
          ops: [operation(T1, { state: 'running' }), operation(T2)],
        },
      ],
      [
        'receipt names another source',
        {
          graph: [sourceEpisode(T1), sourceEpisode(T2)],
          ops: [
            operation(T1, { terminalReceipt: { ...receipt(T1), sourceId: 'src-x' } }),
            operation(T2),
          ],
        },
      ],
      ...(
        [
          ['foreign actor', { actorReference: 'actor-2' }],
          ['foreign issuer', { issuer: 'iss-2' }],
          ['foreign store', { storeHash: 'store-2' }],
          ['foreign namespace', { namespace: 'ns-b' }],
          ['stale binding revision', { binding: { ...BINDING, revision: 0 } }],
          ['content hash mismatch', { contentHash: hash('other') }],
          ['non-explicit event time mode', { eventTimeMode: 'first_capture' }],
        ] as Array<[string, Json]>
      ).map(([name, idOver]): [string, { graph: EpisodicNode[]; ops: Json[] }] => {
        const op = operation(T1, {}, idOver);
        return [
          name,
          {
            // Owner annotation copies the (foreign) ledger identity, so only authority can reject it.
            graph: [sourceEpisode(T1, owner(op.identity as Json)), sourceEpisode(T2)],
            ops: [op, operation(T2)],
          },
        ];
      }),
      [
        'owner annotation disagrees with ledger',
        {
          graph: [sourceEpisode(T1, { turn: 'turn-9' }), sourceEpisode(T2)],
          ops: [operation(T1), operation(T2)],
        },
      ],
      [
        'malformed owner annotation',
        {
          graph: [
            sourceEpisode(T1, {}, { attributes: { engram_write_owner_v4: 'explicit' } } as never),
            sourceEpisode(T2),
          ],
          ops: [operation(T1), operation(T2)],
        },
      ],
      [
        'malformed reference_time',
        {
          graph: [
            sourceEpisode(T1, {}, { reference_time: 'not-a-time' } as never),
            sourceEpisode(T2),
          ],
          ops: [operation(T1), operation(T2)],
        },
      ],
      [
        'episode outside the current group',
        {
          graph: [sourceEpisode(T1, {}, { group_id: 'ns-b' } as never), sourceEpisode(T2)],
          ops: [operation(T1), operation(T2)],
        },
      ],
      [
        'episode not an active human source',
        {
          graph: [
            sourceEpisode(T1, {}, { episode_kind: 'tool_output' } as never),
            sourceEpisode(T2),
          ],
          ops: [operation(T1), operation(T2)],
        },
      ],
    ];
    it.each(cases)('%s', (name, c) => {
      const out = run({ ...c, journal: [T2], window: 1, current: 3 });
      // plan087 R89 (deliberate): a same-actor source recorded under ANOTHER binding revision is withheld from the
      // current binding's history (identity boundary after reassignment), so it is not shown at all here; the
      // remaining newest message is T2's journal final. Every other case keeps the original expectation.
      if (name === 'stale binding revision') expect(out).toEqual([['journal', 'ai', 'FINAL2']]);
      else expect(out).toEqual(stale);
    });
  });

  it('receipt verification is unchanged: a tampered joined receipt still fails closed', () => {
    expect(() =>
      run({
        graph: [sourceEpisode(T1), sourceEpisode(T2)],
        ops: [operation(T1), operation(T2, { state: 'running' })],
        journal: [T2],
        window: 1,
        current: 3,
      }),
    ).toThrow('deferred receipt join invalid');
  });

  it('a malformed created_at on a selected default episode still fails (unchanged)', () => {
    const bad = {
      ...legacyEpisode('l1', 'human', 'L1', 1),
      created_at: 'nope',
    } as unknown as EpisodicNode;
    expect(() =>
      mergeHistory({
        graphEpisodes: [bad],
        journalTurns: [],
        window: 1,
        policy: MemoryPolicySchema.parse({}),
        filtering: false,
        namespaceGraph: graphOf([bad], []),
        selectHistory,
        trusted: { authority: { ...AUTH }, current: { sequence: 1 } },
        contentHash: hash,
      }),
    ).toThrow('deferred history time');
  });
});

/**
 * R73 O2: worker confirmation gap. The worker persists the graph (ledger op committed + source) in one graph-lock hold
 * and writes the journal receipt in a later hold (DeferredCapture verifyAndComplete). A reader snapshot taken between
 * the holds, or after a crash / lost ACK before the receipt, sees committed ledger + journal turn without a receipt.
 */
describe('deferred mergeHistory worker confirmation gap (committed ledger, journal not yet committed)', () => {
  const T3: Turn = { seq: 3, raw: 'RAW3 gap turn', final: 'FINAL3', admitted: 20, commit: 22 };
  const pendingTurn = (t: Turn, jobState: string): DeferredJournalTurn => ({
    ...journalTurn({ ...t, commit: undefined }),
    jobState,
  });
  const gap = (opts: {
    graph?: EpisodicNode[];
    ops?: Json[];
    jobState?: string;
    window?: number;
    filtering?: boolean;
    trusted?: DeferredTrustedState;
    turn?: DeferredJournalTurn;
  }): Array<[string, string, string]> => {
    const graph = byCreated(opts.graph ?? [sourceEpisode(T3)]);
    const merged = mergeHistory({
      graphEpisodes: JSON.parse(JSON.stringify(graph)) as EpisodicNode[],
      journalTurns: [opts.turn ?? pendingTurn(T3, opts.jobState ?? 'leased')],
      window: opts.window ?? 10,
      policy: MemoryPolicySchema.parse({}),
      filtering: opts.filtering ?? false,
      namespaceGraph: graphOf(graph, opts.ops ?? [operation(T3)]),
      selectHistory,
      trusted: opts.trusted ?? { authority: { ...AUTH }, current: { sequence: 4 } },
      contentHash: hash,
    });
    return merged.messages.map((m) => [m.origin, m.role, m.content]);
  };
  const ONCE = [
    ['journal', 'human', 'RAW3 gap turn'],
    ['journal', 'ai', 'FINAL3'],
  ];
  const TWICE = [['graph', 'human', 'RAW3 gap turn'], ...ONCE];

  it.each(['leased', 'queued', 'failed', 'cancelled'])(
    'journal %s + committed ledger op: the human appears exactly once (journal copy)',
    (jobState) => {
      expect(gap({ jobState })).toEqual(ONCE);
      expect(gap({ jobState, filtering: true })).toEqual(ONCE);
    },
  );

  it('the gap view equals the post-receipt view (stable across verifyAndComplete)', () => {
    const after = run({
      graph: [sourceEpisode(T3)],
      ops: [operation(T3)],
      journal: [T3],
      window: 10,
      current: 4,
    });
    expect(gap({})).toEqual(after);
    for (let w = 1; w <= 3; w++)
      expect(gap({ window: w })).toEqual(
        run({
          graph: [sourceEpisode(T3)],
          ops: [operation(T3)],
          journal: [T3],
          window: w,
          current: 4,
        }),
      );
  });

  it('other graph history is unaffected', () => {
    const legacy = legacyEpisode('l-1', 'human', 'older legacy', 1);
    expect(gap({ graph: [legacy, sourceEpisode(T3)] })).toEqual([
      ['graph', 'human', 'older legacy'],
      ...ONCE,
    ]);
  });

  const STALE = { authority: { ...AUTH, revision: 2 }, current: { sequence: 4 } };
  const negatives: Array<[string, Parameters<typeof gap>[0]]> = [
    ['no ledger op (equal text only: never deduplicated by text)', { ops: [] }],
    ['op not committed', { ops: [operation(T3, { state: 'running' })] }],
    ['op not v4', { ops: [operation(T3, { version: 3 })] }],
    ['op for another turn', { ops: [operation(T3, {}, { turn: 'turn-99' })] }],
    ['foreign actor', { ops: [operation(T3, {}, { actorReference: 'actor-2' })] }],
    ['foreign issuer', { ops: [operation(T3, {}, { issuer: 'iss-2' })] }],
    ['foreign store', { ops: [operation(T3, {}, { storeHash: 'store-2' })] }],
    [
      'stale binding revision',
      { ops: [operation(T3, {}, { binding: { ...BINDING, revision: 0 } })] },
    ],
    ['content hash mismatch', { ops: [operation(T3, {}, { contentHash: hash('other') })] }],
    ['event-time mode mismatch', { ops: [operation(T3, {}, { eventTimeMode: 'admission' })] }],
    ['two ops for the turn', { ops: [operation(T3), operation(T3, { operationId: 'op-x' })] }],
    [
      'receipt names another source',
      { ops: [operation(T3, { terminalReceipt: { ...receipt(T3), sourceId: 'src-9' } })] },
    ],
    ['source episode missing', { graph: [legacyEpisode('l-1', 'human', 'RAW3 gap turn', 22)] }],
    ['episode content differs', { graph: [sourceEpisode(T3, {}, { content: 'RAW3 tampered' })] }],
    ['foreign group', { graph: [sourceEpisode(T3, {}, { group_id: 'ns-b' })] }],
    ['owner annotation mismatch', { graph: [sourceEpisode(T3, { issuer: 'iss-2' })] }],
    ['reference_time mismatch', { graph: [sourceEpisode(T3, {}, { reference_time: at(99) })] }],
  ];
  it.each(negatives)('%s: both copies kept (unchanged fail-safe)', (name, opts) => {
    const out = gap(opts);
    expect(out.filter(([o, r]) => o === 'journal' && r === 'human')).toHaveLength(1);
    // plan087 R89 (deliberate): a ledger op attributing the source to another binding revision of this actor withholds
    // the graph copy (identity boundary after reassignment); the journal copy above stays exactly once.
    if (name === 'stale binding revision') {
      expect(out.filter(([o]) => o === 'graph')).toHaveLength(0);
      return;
    }
    expect(out.filter(([o]) => o === 'graph')).toHaveLength(1);
    // Without a ledger proof the graph copy keeps its commit clock, so only the multiset is fixed here.
    if (name !== 'source episode missing' && name !== 'episode content differs')
      expect([...out].sort()).toEqual(
        [...TWICE.map((m) => [...m] as [string, string, string])].sort(),
      );
  });

  it('stale trusted binding: journal authority check still fails closed (unchanged)', () => {
    expect(() => gap({ trusted: STALE })).toThrow('deferred receipt join invalid');
  });
});
