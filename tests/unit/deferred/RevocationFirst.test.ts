import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IExecuteFunctions } from 'n8n-workflow';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import { authorise } from '../../../src/deferred/NativeAuthorisation';
import { provisionMembership } from '../../../src/deferred/MembershipLedger';

it('fences still-unexpired decisions issued before a controlled reassignment on both routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'engram-cutover-'));
  const file = join(dir, 'lab-engram.json');
  const g = new GraphologyStorage(file);
  try {
    await g.initialize();
    const entity = (name: string) =>
      g.addEntity({
        group_id: 'session',
        name,
        entity_type: 'person',
        summary: '',
        attributes: {
          engram_extraction: {
            version: 2,
            source: 'manual',
            confidence: null,
            review_status: 'accepted',
            threshold_decision: 'manually_reviewed',
            extracted_at: new Date().toISOString(),
            episode_uuids: [],
            reviewed_at: new Date().toISOString(),
            reviewed_by: 'operator',
          },
        },
      });
    const first = await entity('first'),
      second = await entity('second');
    const admin = { namespace: 'session', authorizedBy: 'operator', reason: 'controlled cutover' };
    const original = await g.automaticBindingCommand({
      ...admin,
      action: 'create',
      issuer: 'app',
      actorReference: 'actor',
      subjectId: first.uuid,
    });
    provisionMembership(file);
    const policy = {
      workflow: 'lab',
      source: 'Trusted',
      issuer: 'app',
      namespaceRoot: 'session',
      storePath: dir,
      personalNode: 'Memory',
      captureNode: 'Capture',
      chatNode: 'Fallback',
      allowExtraction: true,
      allowChat: true,
      allowSharedHistory: true,
      allowRevoke: true,
      ttl: 90,
      historyPolicyHash: 'a'.repeat(64),
    };
    const identity = {
      actor: 'actor',
      namespace: 'session',
      verified: true,
      expiresAt: Date.now() + 60000,
      membership: 'room',
      policy: 'local',
      revision: 7,
    };
    const personal = {
      ...identity,
      route: 'personal',
      event: 'one',
      content: { text: 'hello' },
      sharedHistory: true,
    };
    const chat = { ...personal, route: 'conversation', event: 'two', prompt: 'hello' };
    let serial = 0;
    const run = (engramDecision: unknown) => {
      const id = String(++serial);
      return authorise({
        getInstanceId: () => 'host',
        getExecutionId: () => id,
        getWorkflow: () => ({ id: 'lab' }),
        getCredentials: async () => policy,
        getExecutionCancelSignal: () => null,
        getInputSourceData: () => ({ previousNode: 'Trusted' }),
        getInputData: () => [{ json: { engramDecision } }],
      } as unknown as IExecuteFunctions);
    };
    for (const decision of [personal, chat])
      await expect(run({ ...decision, event: 'control' + decision.event })).resolves.toMatchObject({
        route: decision.route,
      });
    await expect(run({ ...identity, route: 'revoke' })).resolves.toEqual({ route: 'revoked' });
    await g.automaticBindingCommand({
      ...admin,
      action: 'reassign',
      bindingId: original.bindingId,
      expectedRevision: original.revision,
      subjectId: second.uuid,
    });
    for (const decision of [personal, chat]) {
      await expect(run(decision)).rejects.toThrow('Engram authorisation refused');
      await expect(
        run({ ...decision, revision: 8, event: 'fresh' + decision.event }),
      ).resolves.toMatchObject({ route: decision.route });
    }
    expect(identity.expiresAt).toBeGreaterThan(Date.now());
  } finally {
    await g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
