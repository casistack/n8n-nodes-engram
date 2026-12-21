import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import {
  acquirePersistLockV2,
  assertPersistLockOwned,
  BOOT_ID,
  classifyPersistLock,
  HAS_PROC,
  HOST,
  lifecycleIntentPath,
  PersistLockError,
  procStartTicks,
  readPersistLock,
  SELF_PIDNS,
  type PersistLockOwner,
} from '../../../src/storage/PersistLockV2';
import { compiledDeferredModules, tempRoot } from '../../helpers/deferredFixtures';

const FAST = { timeoutMs: 400, staleMs: 30000, heartbeatMs: 50 };
const TOKEN = '33333333-3333-4333-8333-333333333333';
const linuxIt = HAS_PROC && SELF_PIDNS ? it : it.skip;

function deadPid(): number {
  let pid = 4194000;
  while (procStartTicks(pid) !== null) pid -= 1;
  return pid;
}

function identity(
  overrides: Partial<
    Record<'pid' | 'iso' | 'role' | 'start' | 'boot' | 'host', string | number>
  > & { ns?: string | null } = {},
): string {
  const value = {
    pid: process.pid,
    iso: new Date().toISOString(),
    role: 'storage',
    start: procStartTicks(process.pid) ?? '',
    boot: BOOT_ID,
    host: HOST,
    ns: SELF_PIDNS as string | null,
    ...overrides,
  };
  const lines = [TOKEN, value.pid, value.iso, value.role, value.start, value.boot, value.host];
  if (value.ns !== null) lines.push(value.ns);
  return `${lines.join('\n')}\n`;
}

function age(file: string, seconds = 3600): void {
  const old = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(file, old, old);
}

describe('PersistLockV2', () => {
  let root: string;
  let counter = 0;
  const store = (): string => {
    const dir = path.join(root, `s${counter++}`);
    fs.mkdirSync(dir);
    return path.join(dir, 'store.json');
  };
  const writeLock = (persistPath: string, text: string, stale = false) => {
    fs.writeFileSync(`${persistPath}.lock`, text);
    if (stale) age(`${persistPath}.lock`);
    return readPersistLock(`${persistPath}.lock`)!;
  };

  beforeAll(() => {
    root = tempRoot('engram-lock-v2-');
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  linuxIt('classifies immediately only with an exact host, boot and PID-namespace identity', () => {
    const pid = deadPid();
    const full = classifyPersistLock(writeLock(store(), identity({ pid })), 200);
    expect(full).toEqual({ state: 'dead', reason: 'owner_gone', verified: true });

    const unverifiable: Record<string, Parameters<typeof identity>[0]> = {
      otherNamespace: { pid, ns: 'pid:[1]' },
      namespaceMissing: { pid, ns: null },
      namespaceEmpty: { pid, ns: '' },
      namespaceMalformed: { pid, ns: 'pid:[x]' },
      namespaceOtherType: { pid, ns: SELF_PIDNS.replace('pid', 'mnt') },
      otherBoot: { pid, boot: '00000000-0000-4000-8000-000000000000' },
      bootMissing: { pid, boot: '' },
      hostMissing: { pid, host: '' },
    };
    for (const [name, overrides] of Object.entries(unverifiable)) {
      const fresh = classifyPersistLock(writeLock(store(), identity(overrides)), 200);
      expect({ name, state: fresh.state, verified: fresh.verified }).toEqual({
        name,
        state: 'fresh',
        verified: undefined,
      });
      const stale = classifyPersistLock(writeLock(store(), identity(overrides), true), 200);
      expect({ name, state: stale.state, warn: stale.warn, verified: stale.verified }).toEqual({
        name,
        state: 'dead',
        warn: true,
        verified: undefined,
      });
    }
  });

  linuxIt(
    'never steals a live-looking lock from another PID namespace on the same host and boot',
    async () => {
      const persistPath = store();
      // PID 1 exists here but is a different process from the owner recorded in that namespace.
      const text = identity({ pid: 1, start: '999999999', ns: 'pid:[4026500000]' });
      writeLock(persistPath, text);
      await expect(acquirePersistLockV2({}, persistPath, undefined, FAST)).rejects.toMatchObject({
        code: 'ENGRAM_PERSIST_LOCK_TIMEOUT',
        reason: 'foreign_pidns_heartbeat_fresh',
      });
      expect(fs.readFileSync(`${persistPath}.lock`, 'utf8')).toBe(text);
    },
  );

  linuxIt('keeps a live owner whose heartbeat stopped, whatever the lock age', async () => {
    const persistPath = store();
    const text = identity();
    writeLock(persistPath, text, true);
    await expect(acquirePersistLockV2({}, persistPath, undefined, FAST)).rejects.toMatchObject({
      reason: 'owner_alive',
    });
    expect(fs.readFileSync(`${persistPath}.lock`, 'utf8')).toBe(text);
  });

  linuxIt(
    'recovers a verified dead owner or a reused PID promptly, without waiting for the stale age',
    async () => {
      for (const text of [identity({ pid: deadPid() }), identity({ start: '1' })]) {
        const persistPath = store();
        writeLock(persistPath, text);
        const events: unknown[] = [];
        const owner: PersistLockOwner = { persistLockEventsV2: (event) => events.push(event) };
        const release = await acquirePersistLockV2(owner, persistPath, undefined, FAST);
        expect(fs.readFileSync(`${persistPath}.lock`, 'utf8').split('\n')).toHaveLength(9);
        await release();
        expect(fs.existsSync(`${persistPath}.lock`)).toBe(false);
        expect(events).toHaveLength(1);
      }
    },
  );

  linuxIt(
    'handles earlier-release locks: gone and stale removed, fresh waits, a possibly live owner is kept',
    async () => {
      const gone = store();
      writeLock(gone, `${TOKEN}\n${deadPid()}\n${new Date().toISOString()}\n`, true);
      await (
        await acquirePersistLockV2({}, gone, undefined, FAST)
      )();

      const fresh = store();
      writeLock(fresh, `${TOKEN}\n${deadPid()}\n${new Date().toISOString()}\n`);
      await expect(acquirePersistLockV2({}, fresh, undefined, FAST)).rejects.toMatchObject({
        reason: 'legacy_fresh',
      });

      const possiblyLive = store();
      writeLock(possiblyLive, `${TOKEN}\n${process.pid}\n${new Date().toISOString()}\n`, true);
      await expect(acquirePersistLockV2({}, possiblyLive, undefined, FAST)).rejects.toMatchObject({
        reason: 'legacy_owner_maybe_alive',
      });
    },
  );

  it('still locks on filesystems without hard links, as earlier releases did', async () => {
    const fsModule = require('node:fs') as typeof fs;
    const link = jest.spyOn(fsModule, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    try {
      const persistPath = store();
      const release = await acquirePersistLockV2({}, persistPath, undefined, FAST);
      expect(fs.readFileSync(`${persistPath}.lock`, 'utf8').split('\n')).toHaveLength(9);
      await expect(acquirePersistLockV2({}, persistPath, undefined, FAST)).rejects.toMatchObject({
        code: 'ENGRAM_PERSIST_LOCK_TIMEOUT',
      });
      await release();
      expect(fs.readdirSync(path.dirname(persistPath))).toEqual([]);
      expect(link).toHaveBeenCalled();
    } finally {
      link.mockRestore();
    }
  });

  it('detects a lost lock immediately before the graph file is replaced', async () => {
    const persistPath = store();
    const owner: PersistLockOwner = {};
    const release = await acquirePersistLockV2(owner, persistPath, undefined, FAST);
    assertPersistLockOwned(owner, persistPath);
    const replacement = identity();
    fs.rmSync(`${persistPath}.lock`);
    fs.writeFileSync(`${persistPath}.lock`, replacement);
    expect(() => assertPersistLockOwned(owner, persistPath)).toThrow(
      expect.objectContaining({ code: 'ENGRAM_PERSIST_LOCK_LOST' }),
    );
    await release();
    expect(fs.readFileSync(`${persistPath}.lock`, 'utf8')).toBe(replacement);
  });

  it('refuses while a lifecycle intent is pending and no live owner holds the lock', async () => {
    const persistPath = store();
    fs.writeFileSync(persistPath, '{}');
    fs.writeFileSync(lifecycleIntentPath(persistPath), '{"kind":"quarantine","moves":[]}');
    await expect(acquirePersistLockV2({}, persistPath, undefined, FAST)).rejects.toBeInstanceOf(
      PersistLockError,
    );
    await expect(acquirePersistLockV2({}, persistPath, undefined, FAST)).rejects.toMatchObject({
      code: 'ENGRAM_LIFECYCLE_INTENT_PENDING',
    });
    expect(fs.existsSync(`${persistPath}.lock`)).toBe(false);
  });

  it('refuses to initialize an embedded store with a pending lifecycle intent instead of starting empty', async () => {
    const persistPath = store();
    fs.writeFileSync(lifecycleIntentPath(persistPath), '{"kind":"quarantine","moves":[]}');
    const storage = new GraphologyStorage(persistPath);
    await expect(storage.initialize()).rejects.toMatchObject({
      code: 'ENGRAM_LIFECYCLE_INTENT_PENDING',
    });
    expect(fs.existsSync(persistPath)).toBe(false);
    await storage.close().catch(() => undefined);
  });

  it('keeps the default embedded write path: lock released after each write and data reloads', async () => {
    const persistPath = store();
    const first = new GraphologyStorage(persistPath);
    await first.initialize();
    const episode = await first.addEpisode({
      group_id: 'g',
      content: 'synthetic episode',
      role: 'human',
      reference_time: '2026-11-13T00:00:00.000Z',
    });
    expect(fs.existsSync(`${persistPath}.lock`)).toBe(false);
    await first.close();
    const second = new GraphologyStorage(persistPath);
    await second.initialize();
    expect((await second.exportGraph()).episodes.map((item) => item.uuid)).toEqual([episode.uuid]);
    await second.close();
  });

  describe('holder in a separate PID namespace with the same hostname and boot id', () => {
    const unshareReason = (() => {
      if (!HAS_PROC) return 'no /proc';
      const probe = spawnSync(
        'unshare',
        ['--user', '--map-root-user', '--pid', '--fork', '--kill-child', 'true'],
        {
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      return probe.status === 0
        ? null
        : `unprivileged PID namespaces unavailable: ${String(probe.stderr).trim()}`;
    })();
    if (unshareReason) {
      // Reported, not hidden: a skipped namespace test is not passing evidence for the namespace rule.
      // eslint-disable-next-line no-console
      console.warn(`PersistLockV2 namespace tests skipped: ${unshareReason}`);
    }
    const nsIt = unshareReason ? it.skip : it;

    function holder(
      persistPath: string,
      holdMs: number,
      mountProc: boolean,
    ): { child: ChildProcess; ready: Promise<void> } {
      const { dir, env } = compiledDeferredModules();
      const script =
        `const L=require(${JSON.stringify(path.join(dir, 'storage', 'PersistLockV2.js'))});` +
        `L.acquirePersistLockV2({},process.argv[1],undefined,{timeoutMs:2000,staleMs:30000,heartbeatMs:50})` +
        `.then(r=>{console.log('ready');setTimeout(()=>r().then(()=>process.exit(0)),Number(process.argv[2]))})` +
        `.catch(e=>{console.error(e);process.exit(5)});`;
      const args = [
        '--user',
        '--map-root-user',
        '--pid',
        '--fork',
        '--kill-child',
        ...(mountProc ? ['--mount-proc'] : []),
      ];
      const child = spawn(
        'unshare',
        [...args, process.execPath, '-e', script, persistPath, String(holdMs)],
        {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '';
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout!.on('data', (chunk) => {
          output += chunk;
          if (output.includes('ready')) resolve();
        });
        child.stderr!.on('data', (chunk) => (output += chunk));
        child.on('close', () => reject(new Error(`holder exited before ready: ${output}`)));
      });
      return { child, ready };
    }

    for (const mountProc of [true, false]) {
      nsIt(
        `waits for the live holder (mount-proc ${mountProc}) and acquires only after its release`,
        async () => {
          const persistPath = store();
          const { child, ready } = holder(persistPath, 1500, mountProc);
          await ready;
          const text = fs.readFileSync(`${persistPath}.lock`, 'utf8');
          await expect(
            acquirePersistLockV2({}, persistPath, undefined, FAST),
          ).rejects.toMatchObject({
            code: 'ENGRAM_PERSIST_LOCK_TIMEOUT',
            reason: expect.stringMatching(/^(foreign_pidns|identity_incomplete)_heartbeat_fresh$/),
          });
          expect(fs.readFileSync(`${persistPath}.lock`, 'utf8')).toBe(text);
          const release = await acquirePersistLockV2({}, persistPath, undefined, {
            ...FAST,
            timeoutMs: 10000,
          });
          await release();
          await new Promise((resolve) =>
            child.exitCode === null ? child.on('close', resolve) : resolve(undefined),
          );
          expect(child.exitCode).toBe(0);
        },
      );
    }
  });
});
