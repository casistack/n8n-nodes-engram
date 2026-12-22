import { AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4 } from './AutonomousPersonalCaptureAdmissionV4.schema';
import type { AutonomousPersonalOperationV4 } from './AutonomousPersonalOperationV4.schema';

/**
 * Distinct verified-resume variant of a V4 human operation (pure DATA predicates, no authority).
 *
 * Generation records the worker attempt: the initial attempt is generation 1 and resumes are
 * generations 2..4. A resume never changes operationId, sourceId, the stored source, beginCallHash,
 * descriptor, binding or the graph-conflict retryCount (which stays 0 for V4). Each resume appends
 * exactly one `resumed` attempt (the new attempt hash at the new lease acquisition time) and is only
 * created while there is room for it, so later audit truncation can never hide resume history.
 */
export { AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4 };

/** Provider outcomes that may be retried by a later worker attempt (never sealed before the last). */
export const AUTONOMOUS_PERSONAL_RETRYABLE_PROVIDER_REASONS_V4 = Object.freeze([
  'provider_unavailable',
  'provider_network',
  'provider_rate_limit',
  'provider_subdeadline',
] as const);
export type AutonomousPersonalRetryableProviderReasonV4 =
  (typeof AUTONOMOUS_PERSONAL_RETRYABLE_PROVIDER_REASONS_V4)[number];

export function isAutonomousPersonalRetryableProviderReasonV4(
  reason: unknown,
): reason is AutonomousPersonalRetryableProviderReasonV4 {
  return (AUTONOMOUS_PERSONAL_RETRYABLE_PROVIDER_REASONS_V4 as readonly unknown[]).includes(reason);
}

type Attempt = AutonomousPersonalOperationV4['attempts'][number];

export function resumedAttemptsV4(operation: AutonomousPersonalOperationV4): Attempt[] {
  return operation.attempts.filter((attempt) => attempt.disposition === 'resumed');
}

/** Common history of every operation whose generation is >= 2 under the verified resume variant. */
export function hasVerifiedResumeHistoryV4(operation: AutonomousPersonalOperationV4): boolean {
  if (operation.version !== 4 || operation.state === 'captured') return false;
  const generation = operation.generation;
  if (
    !Number.isInteger(generation) ||
    generation < 2 ||
    generation > AUTONOMOUS_PERSONAL_MAX_ATTEMPT_GENERATION_V4 ||
    operation.lastResumeCause !== 'lease_expired' ||
    operation.retryCount !== 0 ||
    operation.lastRetryCallHash !== undefined
  )
    return false;
  const first = operation.attempts[0];
  if (!first || first.disposition !== 'claim_won' || first.at !== operation.createdAt) return false;
  if (operation.attempts.filter((attempt) => attempt.disposition === 'claim_won').length !== 1)
    return false;
  const resumed = resumedAttemptsV4(operation);
  if (resumed.length !== generation - 1) return false;
  let previous = Date.parse(operation.createdAt);
  for (const attempt of resumed) {
    const at = Date.parse(attempt.at);
    if (!(at > previous)) return false;
    previous = at;
  }
  return true;
}

/** The attempt that won the current resume lease (last `resumed` attempt), if verified. */
export function currentResumeAttemptV4(
  operation: AutonomousPersonalOperationV4,
): Attempt | undefined {
  if (!hasVerifiedResumeHistoryV4(operation)) return undefined;
  const resumed = resumedAttemptsV4(operation);
  return resumed[resumed.length - 1];
}

/** A leased operation that is exactly a verified resume lease. */
export function isVerifiedLeasedResumeV4(operation: AutonomousPersonalOperationV4): boolean {
  if (operation.state !== 'leased' || operation.lease.claimKind !== 'resume') return false;
  const current = currentResumeAttemptV4(operation);
  return (
    current !== undefined &&
    operation.lease.acquiredAt === operation.lease.renewedAt &&
    current.at === operation.lease.acquiredAt
  );
}

/** A committed operation whose generation >= 2 was produced by the verified resume variant. */
export function isVerifiedCommittedResumeV4(operation: AutonomousPersonalOperationV4): boolean {
  if (operation.state !== 'committed') return false;
  const current = currentResumeAttemptV4(operation);
  return (
    current !== undefined &&
    Date.parse(current.at) <= Date.parse(operation.terminalReceipt.terminalAt)
  );
}
