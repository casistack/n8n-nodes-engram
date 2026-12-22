import { z } from 'zod';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  assertDeferredPythonUnchanged,
  DEFERRED_CHILD_ENV,
  DEFERRED_PYTHON_DIR,
  type VerifiedDeferredPython,
} from './DeferredPython';

const id = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => s.trim() === s && !s.includes('\0'));
const text = z
  .string()
  .min(1)
  .refine((s) => s.trim().length > 0 && Buffer.byteLength(s) <= 65536);
const body = z.union([
  z.object({ text }).strict(),
  z
    .object({
      attachmentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      kind: z.enum(['image', 'video', 'audio', 'document']),
    })
    .strict(),
]);
const delivery = z
  .object({
    route: z.literal('conversation'),
    personalHistory: z
      .object({
        authority: z
          .object({
            store: id,
            namespace: id,
            actor: id,
            issuer: id,
            bindingId: z.string().uuid(),
            subjectId: z.string().uuid(),
            revision: z.number().int().positive().max(2147483647),
            fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict(),
        policyHash: z.string().regex(/^[0-9a-f]{64}$/),
        membership: id,
        revision: z.number().int().positive().safe(),
        policy: id,
      })
      .strict()
      .optional(),
    prior: z
      .array(
        z.object({ uuid: z.string().uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
      )
      .max(50)
      .default([]),
    event: id,
    content: body,
    prompt: text,
    grant: z
      .object({
        store: id,
        namespace: id,
        issuer: id,
        actor: id,
        membership: id,
        revision: z.number().int().positive().safe(),
        policy: id,
      })
      .strict(),
  })
  .strict();
export type Host = { workflow: string; execution: string; instance: string };
type Resolve = (host: Readonly<Host>, node: string, store: string) => unknown;
let resolve: Resolve | undefined;
// Lab only. No default resolver and no authority derived from workflow input.
export function installPrivateResolver(fn: Resolve) {
  if (resolve) throw Error('resolver already registered');
  resolve = fn;
}
export function currentDelivery(host: Host, node: string, store: string) {
  const result = delivery.safeParse(resolve?.(Object.freeze({ ...host }), node, store));
  if (!result.success || result.data.grant.store !== store)
    throw Error('conversation admission refused');
  return result.data;
}
export function command(python: VerifiedDeferredPython, request: object) {
  const result = spawnSync(
    assertDeferredPythonUnchanged(python),
    ['-B', join(DEFERRED_PYTHON_DIR, 'chat-command.py')],
    {
      env: DEFERRED_CHILD_ENV,
      input: JSON.stringify(request) + '\n',
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4194304,
      killSignal: 'SIGKILL',
    },
  );
  if (result.status !== 0 || result.error) throw Error('conversation journal refused');
  return JSON.parse(result.stdout) as unknown;
}
export const historySchema = z
  .array(z.union([z.tuple([z.literal('human'), body]), z.tuple([z.literal('assistant'), text])]))
  .max(50);

// Independent read permission. Never consulted by capture, extraction or delivery.
const permission = delivery.shape.personalHistory.unwrap().extend({ event: id }).strict();
type HistoryResolver = (
  host: Readonly<Host>,
  node: string,
  store: string,
  event: string,
) => unknown;
let historyResolver: HistoryResolver | undefined;
export function installPrivateHistoryResolver(fn: HistoryResolver) {
  if (historyResolver) throw Error('history resolver already registered');
  historyResolver = fn;
}
export function currentHistoryAccess(host: Host, node: string, store: string, event: string) {
  if (!historyResolver) return null;
  if (!node) throw Error('missing memory node');
  const result = historyResolver(Object.freeze({ ...host }), node, store, event);
  if (result === null) return null;
  const access = permission.parse(result);
  if (access.event !== event || access.authority.store !== store)
    throw Error('invalid history permission');
  return access;
}
export const chatRows = z
  .array(z.tuple([z.number().int().safe().nonnegative(), body, text]))
  .max(25);

// The host owns ingress verification and the membership registry. Never accept
// a grant from workflow JSON, a chat prompt, sessionKey or model output.
const decision = z
  .object({
    instance: id,
    workflow: id,
    execution: id,
    node: id,
    store: id,
    event: id,
    issuedAtMs: z.number().int().safe().nonnegative(),
    expiresAtMs: z.number().int().safe().positive(),
    grant: delivery.shape.grant,
    scope: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('chat'), delivery }).strict(),
      z.object({ kind: z.literal('personal'), history: permission }).strict(),
    ]),
  })
  .strict();
export type TrustedDecision = z.input<typeof decision>;
export function installHostAuthority(
  lookup: (host: Readonly<Host>, node: string, store: string) => unknown,
) {
  if (resolve || historyResolver || typeof lookup !== 'function')
    throw Error('invalid authority setup');
  function read(host: Host, node: string, store: string) {
    const raw = lookup(host, node, store);
    if (raw === null) return null;
    const parsed = decision.safeParse(raw);
    if (!parsed.success) throw Error('invalid host decision');
    const d = parsed.data,
      now = Date.now();
    if (
      d.instance !== host.instance ||
      d.workflow !== host.workflow ||
      d.execution !== host.execution ||
      d.node !== node ||
      d.store !== store ||
      d.grant.store !== store ||
      d.issuedAtMs > now ||
      d.expiresAtMs <= now ||
      d.expiresAtMs - d.issuedAtMs > 300000
    )
      throw Error('invalid host scope or lifetime');
    const g = d.grant;
    const request = d.scope.kind === 'chat' ? d.scope.delivery : d.scope.history;
    if (d.event !== request.event) throw Error('event mismatch');
    if (d.scope.kind === 'chat' && JSON.stringify(g) !== JSON.stringify(d.scope.delivery.grant))
      throw Error('grant mismatch');
    const h = d.scope.kind === 'chat' ? d.scope.delivery.personalHistory : d.scope.history;
    if (
      h &&
      (h.authority.store !== store ||
        h.authority.actor !== g.actor ||
        h.authority.namespace !== g.namespace ||
        h.authority.issuer !== g.issuer ||
        h.membership !== g.membership ||
        h.policy !== g.policy ||
        h.revision !== g.revision)
    )
      throw Error('membership mismatch');
    return d.scope;
  }
  installPrivateResolver((host, node, store) => {
    const scope = read(host, node, store);
    return scope?.kind === 'chat' ? scope.delivery : null;
  });
  installPrivateHistoryResolver((host, node, store, event) => {
    const scope = read(host, node, store);
    if (!scope) return null;
    if (scope.kind !== 'personal' || scope.history.event !== event)
      throw Error('wrong history route');
    return scope.history;
  });
}
