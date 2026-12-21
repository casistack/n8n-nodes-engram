import type { IExecuteFunctions } from 'n8n-workflow';
import {
  AutonomousPersonalDescriptorV4InputOwnedDataSchema,
  compileAutonomousPersonalDescriptorV4,
  hashAutonomousPersonalDescriptorV4,
} from '../schemas/AutonomousPersonalDescriptorV4.schema';
import { MemoryPolicySchema, type MemoryPolicy } from '../schemas/MemoryPolicy.schema';
import { cloneBoundedAutomaticCaptureJson } from '../storage/BoundedAutomaticCaptureJson';
import { buildAutonomousPersonalProviderReferenceV4 } from '../utils/AutonomousPersonalCaptureNativeConfigV4';
import { readAutomaticRuntime } from '../utils/automaticMemory';
import { readNativeAutonomousPersonalExecutionBudgetV1 } from '../utils/autonomousPersonalExecutionBudget';
import { readNativeAutonomousPersonalStatementContextV1 } from '../utils/autonomousPersonalStatementContext';
import { normalizeHttpBaseUrl } from '../utils/url';

export type DeferredNodeContext = Pick<
  IExecuteFunctions,
  | 'getNode'
  | 'getNodeParameter'
  | 'getCredentials'
  | 'getWorkflow'
  | 'getExecutionId'
  | 'getExecutionCancelSignal'
> & { getInstanceId?: () => string };

const fail = (): never => {
  throw new Error('deferred policy unavailable');
};

/**
 * Fresh CURRENT policy of the deferred Memory consumer (port of the qualified deferred-policy.js), derived only from the
 * actual node configuration and actual credentials with the shared native helpers and strict schemas. Returns only the
 * compiled descriptor hash. The API key is never read into the result, hashed or serialised: secret rotation with an
 * unchanged route leaves the policy unchanged by construction.
 */
export async function readDeferredCurrentPolicy(
  ctx: DeferredNodeContext,
  itemIndex: number,
  namespace: string,
): Promise<string> {
  const parameters = ctx.getNode().parameters;
  const own = (name: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(parameters, name);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  };
  if (own('automaticPreferenceInterpreter') !== 'autonomousPersonalV1') fail();
  const get = (name: string, fallback: unknown): unknown =>
    ctx.getNodeParameter(name, itemIndex, fallback as never);
  const routeId = get('extractionRouteId', '');
  const model = get('extractionModel', '');
  if (typeof model !== 'string' || model.trim().length === 0) fail();
  let credentials: unknown;
  try {
    credentials = await ctx.getCredentials('engramExtractionApi');
  } catch {
    fail();
  }
  let endpoint: string | null = null;
  const baseUrl = (credentials as { baseUrl?: unknown } | null)?.baseUrl;
  if (credentials && typeof credentials === 'object' && typeof baseUrl === 'string') {
    endpoint = normalizeHttpBaseUrl(
      (cloneBoundedAutomaticCaptureJson({ baseUrl }, 'beginRequest') as { baseUrl: string })
        .baseUrl,
      'Extraction endpoint',
    );
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash) fail();
  }
  const mode = get('extractionTemperatureMode', 'legacy');
  const temperature =
    AutonomousPersonalDescriptorV4InputOwnedDataSchema.shape.providerReference.shape.temperature.parse(
      mode === 'custom' ? { mode, value: get('extractionTemperature', 0) } : { mode },
    );
  const providerReference = buildAutonomousPersonalProviderReferenceV4(
    cloneBoundedAutomaticCaptureJson(
      {
        routeId,
        endpoint,
        model,
        configuredRequestLimit: get('extractionRequestLimit', 32),
        temperature,
      },
      'beginRequest',
    ) as Parameters<typeof buildAutonomousPersonalProviderReferenceV4>[0],
  );
  if (!providerReference) fail();
  const runtime = readAutomaticRuntime(get, namespace, '0'.repeat(64));
  if (!runtime) return fail();
  const executionBudget = readNativeAutonomousPersonalExecutionBudgetV1(parameters, get);
  const statementContext = readNativeAutonomousPersonalStatementContextV1(parameters);
  const settings = AutonomousPersonalDescriptorV4InputOwnedDataSchema.parse({
    profileId: runtime.profileId,
    requestedTrustLevel: 'standard',
    intentSetting: runtime.explicitIntent,
    invocationDeadlineMs: get('extractionDeadlineMs', 30000),
    providerReference,
    ...(executionBudget === undefined ? {} : { executionBudget }),
    ...(statementContext === undefined ? {} : { statementContext }),
  });
  return hashAutonomousPersonalDescriptorV4(compileAutonomousPersonalDescriptorV4(settings));
}

export interface DeferredRetrievalConfig {
  readonly embeddingModel: string | null;
  readonly contextWindow: number;
  readonly maxFactsPerQuery: number;
  readonly minRelevanceScore: number;
  readonly enableTraversal: boolean;
  readonly traversalHops: number;
  readonly acceptedOnlyRetrieval: boolean;
  readonly policy: MemoryPolicy;
  readonly currentHumanQuery: string;
  readonly retrievalMode: string;
  readonly retrievalAt: string;
  readonly graphEvidenceBudgets: { durable: number; historical: number };
  readonly contextTokenBudget: number;
  readonly retrievalFilters: Record<string, string | undefined>;
}

/**
 * Retrieval/history fields for the deferred Memory, read with the same parameter names and defaults the Memory node
 * passes to EngramChatMemory (port of the qualified deferred-retrieval-config.js). Node version >= 2 only. Embeddings
 * follow the native capture-path gate: enableEmbeddings=enabled and a non-empty model, otherwise text-only.
 */
export function readDeferredRetrievalConfig(
  ctx: Pick<IExecuteFunctions, 'getNode' | 'getNodeParameter'>,
  itemIndex: number,
): DeferredRetrievalConfig {
  const g = (name: string, fallback: unknown): unknown =>
    ctx.getNodeParameter(name, itemIndex, fallback as never);
  if ((ctx.getNode().typeVersion ?? 1) < 2)
    throw new Error('deferred memory configuration invalid');
  const embeddingModel =
    g('enableEmbeddings', 'disabled') === 'enabled' ? String(g('embeddingModel', '') ?? '') : '';
  const enableTraversal = g('enableTraversal', 'disabled') === 'enabled';
  const opt = (name: string): string | undefined => {
    const value = String(g(name, '') ?? '').trim();
    return value || undefined;
  };
  return Object.freeze({
    embeddingModel: embeddingModel || null,
    contextWindow: g('contextWindowLength', 10) as number,
    maxFactsPerQuery: g('maxFactsPerQuery', 10) as number,
    minRelevanceScore: g('minRelevanceScore', 0.5) as number,
    enableTraversal,
    traversalHops: enableTraversal ? (g('traversalHops', 1) as number) : 1,
    acceptedOnlyRetrieval: g('memoryFactPolicy', 'acceptedOnly') === 'acceptedOnly',
    policy: MemoryPolicySchema.parse({
      historyFilter: g('historyFilter', 'off'),
      maxHistoryScan: g('maxHistoryScan', 1000),
      legacyArtifactHashes: String(g('legacyArtifactHashes', ''))
        .split(/[\s,]+/)
        .filter(Boolean),
      finalTurnWrites: g('messageWritePolicy', 'legacy') === 'finalTurns',
      storeToolAudit: g('storeToolAudit', 'disabled') === 'enabled',
    }),
    currentHumanQuery: g('currentHumanQuery', '') as string,
    retrievalMode: g('graphContextPolicy', 'legacy') as string,
    retrievalAt: g('graphContextAt', '') as string,
    graphEvidenceBudgets: {
      durable: g('graphDurableTokens', 4096) as number,
      historical: g('graphHistoricalTokens', 2048) as number,
    },
    contextTokenBudget: g('contextTokenBudget', 2000) as number,
    retrievalFilters: {
      sender_id: opt('retrievalSenderId'),
      episode_kind: opt('retrievalEpisodeKind'),
      trust_level: opt('retrievalTrustLevel'),
      source_workflow_id: opt('retrievalSourceWorkflowId'),
      source_execution_id: opt('retrievalSourceExecutionId'),
      reference_after: (g('retrievalReferenceAfter', '') as string) || undefined,
      reference_before: (g('retrievalReferenceBefore', '') as string) || undefined,
    },
  });
}
