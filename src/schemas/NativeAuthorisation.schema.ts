import { z } from 'zod';
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((x) => x.trim() === x && Array.from(x).every((c) => c.charCodeAt(0) >= 32));
const text = z
  .string()
  .min(1)
  .refine((x) => !!x.trim() && Buffer.byteLength(x) <= 65536);
const revision = z.number().positive().int().safe();
export const policySchema = z
  .object({
    workflow: id,
    source: id,
    issuer: id,
    namespaceRoot: id,
    storePath: id,
    personalNode: id,
    captureNode: id,
    chatNode: id,
    allowExtraction: z.boolean(),
    allowChat: z.boolean(),
    allowSharedHistory: z.boolean(),
    allowRevoke: z.boolean(),
    ttl: revision.max(300),
    minimumRevision: revision.default(1),
    historyPolicyHash: z.union([z.literal(''), z.string().regex(/^[0-9a-f]{64}$/)]).default(''),
  })
  .strict();
const identity = z.object({
  verified: z.literal(true),
  actor: id,
  namespace: id,
  membership: id,
  revision,
  policy: id,
  expiresAt: revision,
});
const message = identity.extend({
  event: id,
  sharedHistory: z.boolean(),
  content: z.object({ text }).strict(),
});
export const decisionSchema = z.discriminatedUnion('route', [
  identity.extend({ route: z.literal('revoke') }).strict(),
  message.extend({ route: z.literal('personal') }).strict(),
  message
    .extend({
      route: z.literal('conversation'),
      prompt: text,
      content: z.union([
        z.object({ text }).strict(),
        z
          .object({
            kind: z.enum(['audio', 'image', 'video', 'document']),
            attachmentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
          })
          .strict(),
      ]),
    })
    .strict(),
]);
