/**
 * plan087 R88: the historical binding reference is PROVEN only from the current active record (recomputed fingerprints
 * over the audit chain); revoked, tampered or non-earlier inputs give null.
 */
import {
  applyAutomaticBindingCommand,
  deriveAutomaticBindingHistoricalReference,
} from '../../../src/storage/AutomaticIdentity';
import type { AutomaticBindingRecord } from '../../../src/schemas/AutomaticOperations.schema';
import type { GraphData } from '../../../src/schemas';

const NS = 'account-1';
const T = (n: number) => `2026-11-13T12:0${n}:00.000Z`;
const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const accepted = {
  engram_extraction: {
    version: 2,
    source: 'manual',
    confidence: null,
    review_status: 'accepted',
    threshold_decision: 'manually_reviewed',
    extracted_at: T(0),
    episode_uuids: [],
    reviewed_at: T(0),
    reviewed_by: 'synthetic-reviewer',
  },
};
const subject = (n: number) =>
  ({
    uuid: ID(n),
    group_id: NS,
    name: `Subject ${n}`,
    entity_type: 'person',
    summary: '',
    attributes: structuredClone(accepted),
    created_at: T(0),
  }) as never;
const ref = (r: AutomaticBindingRecord) => ({
  bindingId: r.bindingId,
  revision: r.revision,
  subjectId: r.subjectId,
  fingerprint: r.fingerprint,
});

function chain() {
  const graph = {
    entities: [subject(1), subject(2), subject(3)],
    episodes: [],
    edges: [],
  } as unknown as GraphData;
  const auth = { authorizedBy: 'synthetic-operator', reason: 'Synthetic' };
  const r1 = applyAutomaticBindingCommand(
    graph,
    {
      action: 'create',
      namespace: NS,
      issuer: 'iss',
      actorReference: 'actor',
      subjectId: ID(1),
      ...auth,
    },
    ID(9),
    T(1),
  );
  const r2 = applyAutomaticBindingCommand(
    graph,
    {
      action: 'reassign',
      namespace: NS,
      bindingId: ID(9),
      expectedRevision: 1,
      subjectId: ID(2),
      ...auth,
    },
    ID(9),
    T(2),
  );
  const r3 = applyAutomaticBindingCommand(
    graph,
    {
      action: 'reassign',
      namespace: NS,
      bindingId: ID(9),
      expectedRevision: 2,
      subjectId: ID(3),
      ...auth,
    },
    ID(9),
    T(3),
  );
  return { graph, r1, r2, r3, auth };
}

describe('R88 deriveAutomaticBindingHistoricalReference', () => {
  it('reproduces every earlier revision exactly from the current record', () => {
    const { r1, r2, r3 } = chain();
    expect(deriveAutomaticBindingHistoricalReference(r3, 1)).toEqual(ref(r1));
    expect(deriveAutomaticBindingHistoricalReference(r3, 2)).toEqual(ref(r2));
    expect(deriveAutomaticBindingHistoricalReference(r2, 1)).toEqual(ref(r1));
  });

  it('returns null for the current or a later revision, revoked, tampered or inconsistent records', () => {
    const { graph, r1, r3, auth } = chain();
    for (const revision of [3, 4, 0, -1, 1.5])
      expect(deriveAutomaticBindingHistoricalReference(r3, revision)).toBeNull();
    expect(deriveAutomaticBindingHistoricalReference(r1, 1)).toBeNull();
    const clone = () => structuredClone(r3) as AutomaticBindingRecord;
    const forgedSubject = clone();
    (forgedSubject.audit[1] as { previousSubjectId?: string }).previousSubjectId = ID(3);
    expect(deriveAutomaticBindingHistoricalReference(forgedSubject, 1)).toBeNull();
    const forgedFingerprint = clone();
    forgedFingerprint.fingerprint = 'e'.repeat(64);
    expect(deriveAutomaticBindingHistoricalReference(forgedFingerprint, 1)).toBeNull();
    const truncated = clone();
    truncated.audit = truncated.audit.slice(0, 2);
    expect(deriveAutomaticBindingHistoricalReference(truncated, 1)).toBeNull();
    const revoked = applyAutomaticBindingCommand(
      graph,
      { action: 'revoke', namespace: NS, bindingId: ID(9), expectedRevision: 3, ...auth },
      ID(9),
      T(4),
    );
    expect(deriveAutomaticBindingHistoricalReference(revoked, 1)).toBeNull();
  });
});
