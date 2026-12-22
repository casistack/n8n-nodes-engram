import {
  hasVerifiedResumeHistoryV4,
  isAutonomousPersonalRetryableProviderReasonV4,
  isVerifiedCommittedResumeV4,
  isVerifiedLeasedResumeV4,
} from '../../../src/schemas/AutonomousPersonalResumeV4.schema';

const h = (c: string) => c.repeat(64);
const created = '2026-11-13T10:00:00.000Z';
const resumedAt = '2026-11-13T10:05:00.000Z';
function leased(over: Record<string, unknown> = {}) {
  return {
    version: 4,
    state: 'leased',
    generation: 2,
    createdAt: created,
    lastObservedAt: resumedAt,
    retryCount: 0,
    lastResumeCause: 'lease_expired',
    attempts: [
      { attemptHash: h('a'), at: created, disposition: 'claim_won' },
      { attemptHash: h('b'), at: resumedAt, disposition: 'resumed' },
    ],
    lease: {
      token: 't',
      acquiredAt: resumedAt,
      renewedAt: resumedAt,
      expiresAt: '2026-11-13T10:06:00.000Z',
      claimKind: 'resume',
    },
    ...over,
  } as never;
}
function committed(over: Record<string, unknown> = {}) {
  const { lease: _lease, ...rest } = leased() as unknown as Record<string, unknown>;
  void _lease;
  return {
    ...rest,
    state: 'committed',
    terminalReceipt: { terminalAt: '2026-11-13T10:05:30.000Z' },
    ...over,
  } as never;
}

describe('R85 verified resume predicates (forged annotations never suffice)', () => {
  it('accepts exactly the verified resume shape', () => {
    expect(hasVerifiedResumeHistoryV4(leased())).toBe(true);
    expect(isVerifiedLeasedResumeV4(leased())).toBe(true);
    expect(isVerifiedCommittedResumeV4(committed())).toBe(true);
  });

  it.each([
    [
      'generation 2 without a resumed attempt',
      { attempts: [{ attemptHash: h('a'), at: created, disposition: 'claim_won' }] },
    ],
    ['missing resume cause', { lastResumeCause: undefined }],
    ['non-lease resume cause', { lastResumeCause: 'failed' }],
    ['generation above the attempt bound', { generation: 5 }],
    ['generation one tagged as resume', { generation: 1 }],
    ['graph-conflict retry overloaded', { retryCount: 1 }],
    [
      'second claim_won',
      {
        attempts: [
          { attemptHash: h('a'), at: created, disposition: 'claim_won' },
          { attemptHash: h('b'), at: resumedAt, disposition: 'claim_won' },
        ],
      },
    ],
    [
      'resume not after creation',
      {
        attempts: [
          { attemptHash: h('a'), at: created, disposition: 'claim_won' },
          { attemptHash: h('b'), at: created, disposition: 'resumed' },
        ],
      },
    ],
  ])('refuses %s', (_label, over) => {
    expect(isVerifiedLeasedResumeV4(leased(over))).toBe(false);
    expect(isVerifiedCommittedResumeV4(committed(over))).toBe(false);
  });

  it('refuses a resume lease that is not exactly the current resume acquisition', () => {
    expect(
      isVerifiedLeasedResumeV4(
        leased({
          lease: {
            token: 't',
            acquiredAt: resumedAt,
            renewedAt: '2026-11-13T10:05:10.000Z',
            expiresAt: '2026-11-13T10:06:00.000Z',
            claimKind: 'resume',
          },
        }),
      ),
    ).toBe(false);
    expect(
      isVerifiedLeasedResumeV4(
        leased({
          lease: {
            token: 't',
            acquiredAt: resumedAt,
            renewedAt: resumedAt,
            expiresAt: '2026-11-13T10:06:00.000Z',
            claimKind: 'initial',
          },
        }),
      ),
    ).toBe(false);
    expect(
      isVerifiedCommittedResumeV4(
        committed({ terminalReceipt: { terminalAt: '2026-11-13T10:04:00.000Z' } }),
      ),
    ).toBe(false);
  });

  it('classifies only transient provider outcomes as retryable', () => {
    for (const reason of [
      'provider_unavailable',
      'provider_network',
      'provider_rate_limit',
      'provider_subdeadline',
    ])
      expect(isAutonomousPersonalRetryableProviderReasonV4(reason)).toBe(true);
    for (const reason of [
      'provider_auth',
      'provider_invalid_request',
      'provider_invalid_response',
      'provider_request_bytes',
      'provider_response_bytes',
      'interpretation_capacity',
      undefined,
    ])
      expect(isAutonomousPersonalRetryableProviderReasonV4(reason)).toBe(false);
  });
});
