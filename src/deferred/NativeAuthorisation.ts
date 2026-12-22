import type { IExecuteFunctions } from 'n8n-workflow';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { policySchema, decisionSchema } from '../schemas/NativeAuthorisation.schema';
import { GraphologyStorage } from '../storage/GraphologyStorage';
import {
  assertAutomaticBindingIdentity,
  assertAutomaticBindingRegistryIntegrity,
  findAutomaticBinding,
} from '../storage/AutomaticIdentity';
import { resolveStoragePath } from '../utils/helpers';
import type { DeferredAuthority } from './DeferredReadGrant';
import type { DeferredNodeContext } from './DeferredMemoryConfig';
import { createHash } from 'node:crypto';
const fail = (): never => {
  throw Error('Engram authorisation refused');
};
type Principal = {
  store: string;
  namespace: string;
  actor: string;
  issuer: string;
  membership: string;
  revision: number;
  policy: string;
};
type Admission = {
  file: string;
  grant: Principal;
  expiry: number;
  route: 'personal' | 'conversation';
  event: string;
  target: string;
  capture: string;
  shared: boolean;
  binding?: DeferredAuthority;
  digest?: string;
  prompt?: string;
  content?:
    | { text: string }
    | { kind: 'image' | 'audio' | 'video' | 'document'; attachmentId: string };
  policyHash?: string;
  captured: boolean;
};
const sessions = new Map<string, Admission>();
import { membershipFloor, revokeUnderGraphLock } from './MembershipLedger';
function key(ctx: DeferredNodeContext) {
  const parts = [ctx.getInstanceId?.(), ctx.getWorkflow().id, ctx.getExecutionId()];
  if (parts.some((x) => typeof x !== 'string' || !x.trim())) fail();
  return JSON.stringify(parts);
}
function identity(g: Principal) {
  return JSON.stringify([g.store, g.namespace, g.issuer, g.actor, g.membership]);
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const nativeEnabled = (ctx: DeferredNodeContext) =>
  ctx.getNode().parameters?.requireEngramAuthorisation === true;
function live(a: Admission) {
  if (
    Date.now() >= a.expiry ||
    a.grant.revision <= membershipFloor(a.file, hash(identity(a.grant)))
  )
    fail();
  return a;
}
function session(
  ctx: DeferredNodeContext,
  route: Admission['route'],
  store: string,
  capture = false,
) {
  const a = live(sessions.get(key(ctx)) ?? fail());
  if (
    a.route !== route ||
    store !== a.grant.store ||
    ctx.getNode().name !== (capture ? a.capture : a.target)
  )
    fail();
  return a;
}
export function verifyPersonal(
  ctx: DeferredNodeContext,
  auth: DeferredAuthority,
  event: string,
  digest: string,
  capture = false,
) {
  const a = session(ctx, 'personal', auth.store, capture);
  if (a.event !== event || a.digest !== digest || !a.binding || a.captured === capture) fail();
  for (const field of Object.keys(auth) as (keyof DeferredAuthority)[])
    if (a.binding![field] !== auth[field]) fail();
  return a;
}
export function nativeChat(ctx: DeferredNodeContext, store: string) {
  const a = session(ctx, 'conversation', store);
  const { membership, policy, revision } = a.grant;
  return {
    route: 'conversation' as const,
    grant: a.grant,
    event: a.event,
    content: a.content!,
    prompt: a.prompt!,
    prior: [] as { uuid: string; digest: string }[],
    personalHistory: a.shared
      ? { membership, policy, revision, authority: a.binding!, policyHash: a.policyHash! }
      : undefined,
  };
}
export async function authorise(ctx: IExecuteFunctions) {
  const items = ctx.getInputData();
  if (items.length !== 1) fail();
  const policy = policySchema.safeParse(await ctx.getCredentials('engramAuthorisationApi'));
  const decision = decisionSchema.safeParse(items[0].json.engramDecision);
  if (!policy.success || !decision.success) return fail();
  const p = policy.data,
    d = decision.data,
    src = ctx.getInputSourceData();
  if (
    !src ||
    src.previousNode !== p.source ||
    (src.previousNodeOutput ?? 0) !== 0 ||
    ctx.getWorkflow().id !== p.workflow ||
    !isAbsolute(p.storePath) ||
    p.personalNode === p.chatNode ||
    !(d.namespace === p.namespaceRoot || d.namespace.startsWith(p.namespaceRoot + ':'))
  )
    fail();
  const k = key(ctx),
    now = Date.now();
  const expiry = Math.min(d.expiresAt, now + p.ttl * 1000);
  if (expiry <= now || d.revision < p.minimumRevision) fail();
  const path = resolveStoragePath({ workflowId: p.workflow, customStoragePath: p.storePath });
  if (!existsSync(path)) fail();
  const { embeddedAutomaticCaptureStoreHash } = await import('../storage/AutomaticCaptureStore');
  const store = embeddedAutomaticCaptureStoreHash(path) ?? fail();
  const grant = {
    store,
    namespace: d.namespace,
    issuer: p.issuer,
    actor: d.actor,
    membership: d.membership,
    revision: d.revision,
    policy: d.policy,
  };
  const id = identity(grant);
  if (d.route === 'revoke') {
    if (!p.allowRevoke) fail();
    const graph = new GraphologyStorage(path);
    try {
      await graph.initialize();
      await graph.readDeferredOwnedSnapshotV1(
        () => {
          if (Date.now() >= expiry || ctx.getExecutionCancelSignal()?.aborted) fail();
          revokeUnderGraphLock(path, hash(id), d.revision);
          return true;
        },
        { operation: 'authorisation' },
      );
    } finally {
      await graph.close();
    }
    return { route: 'revoked' };
  }
  if (
    (d.route === 'personal' ? !p.allowExtraction : !p.allowChat) ||
    (d.sharedHistory && !p.allowSharedHistory)
  )
    fail();
  if (d.route === 'conversation' && d.sharedHistory && !p.historyPolicyHash) fail();
  const a: Admission = {
    file: path,
    grant,
    expiry,
    route: d.route,
    target: d.route === 'personal' ? p.personalNode : p.chatNode,
    capture: p.captureNode,
    event: d.event,
    shared: d.sharedHistory,
    captured: false,
  };
  if (d.route === 'personal') a.digest = hash(d.content.text);
  else {
    a.content = d.content;
    a.prompt = d.prompt;
    a.policyHash = d.sharedHistory ? p.historyPolicyHash : undefined;
  }
  if (d.route === 'personal' || d.sharedHistory) {
    const graph = new GraphologyStorage(path);
    try {
      await graph.initialize();
      a.binding = await graph.readDeferredOwnedSnapshotV1(
        (g) => {
          const check = () => {
            live(a);
          };
          assertAutomaticBindingRegistryIntegrity(g, check);
          const b = findAutomaticBinding(g, d.namespace, p.issuer, d.actor, check) ?? fail();
          const { bindingId, subjectId, revision, fingerprint } = b;
          const ref = { bindingId, subjectId, revision, fingerprint };
          assertAutomaticBindingIdentity(g, d.namespace, p.issuer, d.actor, ref, check);
          return { store, actor: d.actor, issuer: p.issuer, namespace: d.namespace, ...ref };
        },
        { operation: 'authorisation' },
      );
    } finally {
      await graph.close();
    }
  }
  live(a);
  if (sessions.has(k) || sessions.size >= 2048) fail();
  sessions.set(k, a);
  const remove = () => {
    if (sessions.get(k) === a) sessions.delete(k);
  };
  const timer = setTimeout(remove, Math.max(1, expiry - Date.now()));
  timer.unref();
  const signal = ctx.getExecutionCancelSignal();
  if (signal?.aborted) {
    remove();
    fail();
  }
  signal?.addEventListener('abort', remove, { once: true });
  return {
    route: d.route,
    event: d.event,
    namespace: d.namespace,
    actor: d.actor,
    issuer: p.issuer,
    prompt: d.route === 'personal' ? d.content.text : d.prompt,
  };
}
