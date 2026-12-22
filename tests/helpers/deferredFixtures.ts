import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as ts from 'typescript';

const SOURCE_ROOT = path.join(__dirname, '..', '..', 'src');
const NODE_MODULES = path.join(__dirname, '..', '..', 'node_modules');
export const SIDECAR_FIXTURE = path.join(
  __dirname,
  '..',
  'fixtures',
  'deferred',
  'make_sidecar.py',
);
export const SIDECAR_SUFFIX = '.deferred-lab.sqlite';

/**
 * Interpreter for the deferred-memory tests. ENGRAM_TEST_PYTHON overrides it. When none is usable the suites are
 * skipped with this reason printed; a skipped suite is not passing evidence for the deferred mode.
 */
export const TEST_PYTHON = (() => {
  const candidate = process.env.ENGRAM_TEST_PYTHON ?? '/usr/bin/python3';
  if (process.platform !== 'linux' || !fs.existsSync(candidate)) return null;
  const probe = spawnSync(
    candidate,
    [
      '-I',
      '-c',
      'import os,signal,sys;print(int(sys.version_info>=(3,9) and hasattr(os,"pidfd_open") and hasattr(signal,"pidfd_send_signal")))',
    ],
    { encoding: 'utf8' },
  );
  return probe.status === 0 && probe.stdout.trim() === '1' ? candidate : null;
})();
export const PYTHON_SKIP_REASON = TEST_PYTHON
  ? null
  : 'deferred-memory tests need Linux and Python >= 3.9 with pidfd support (set ENGRAM_TEST_PYTHON)';

export function tempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

let storeCounter = 0;
/** A synthetic graph file, optionally with a synthetic journal next to it. */
export function makeStore(
  root: string,
  options: { sidecar?: boolean; badFormat?: boolean } = {},
): string {
  const dir = path.join(root, `s${storeCounter++}`);
  fs.mkdirSync(dir);
  const persistPath = path.join(dir, 'store.json');
  fs.writeFileSync(persistPath, `{"synthetic":true,"n":${storeCounter}}`);
  if (options.sidecar) {
    const args = [
      '-I',
      '-B',
      SIDECAR_FIXTURE,
      persistPath + SIDECAR_SUFFIX,
      ...(options.badFormat ? ['badformat'] : []),
    ];
    const result = spawnSync(TEST_PYTHON as string, args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`fixture failed: ${result.stderr}`);
  }
  return persistPath;
}

/** Leaves committed frames only in -wal: a writer with auto-checkpoint off is killed right after COMMIT. */
export function walOnlyWrite(persistPath: string, body = 'wal-only newest'): void {
  const code =
    'import sqlite3,os,signal,sys;d=sqlite3.connect(sys.argv[1],isolation_level=None);' +
    'd.execute(\'PRAGMA wal_autocheckpoint=0\');d.execute("UPDATE source SET body=? WHERE seq=1",(sys.argv[2],));' +
    'os.kill(os.getpid(),signal.SIGKILL)';
  spawnSync(TEST_PYTHON as string, ['-I', '-c', code, persistPath + SIDECAR_SUFFIX, body]);
  if (!(fs.statSync(persistPath + SIDECAR_SUFFIX + '-wal').size > 0))
    throw new Error('wal must hold frames');
}

export function fileHashes(dir: string): Record<string, string> {
  const crypto = require('node:crypto') as typeof import('node:crypto');
  return Object.fromEntries(
    fs
      .readdirSync(dir)
      .sort()
      .map((name) => {
        const file = path.join(dir, name);
        return [
          name,
          fs.statSync(file).isDirectory()
            ? 'dir'
            : crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
        ];
      }),
  );
}

const CLOSURE = [
  'deferred/index.ts',
  'deferred/DeferredAdmission.ts',
  'deferred/DeferredLifecycle.ts',
  'deferred/DeferredPreflight.ts',
  'deferred/DeferredPython.ts',
  'storage/PersistLockV2.ts',
  'storage/DeferredSidecarGuard.ts',
  'schemas/DeferredMemoryConfig.schema.ts',
];
let compiled: string | undefined;

/**
 * Transpiles the deferred-module closure (the same source files) to CommonJS in a temporary directory so that child
 * processes can run it, for crash (SIGKILL) and PID-namespace tests that cannot run inside the Jest process.
 */
export function compiledDeferredModules(): { dir: string; env: NodeJS.ProcessEnv } {
  if (!compiled) {
    const out = tempRoot('engram-deferred-build-');
    for (const relative of CLOSURE) {
      const source = fs.readFileSync(path.join(SOURCE_ROOT, relative), 'utf8');
      const result = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2019,
          esModuleInterop: true,
        },
        fileName: relative,
      });
      const target = path.join(out, relative.replace(/\.ts$/, '.js'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, result.outputText);
    }
    fs.cpSync(path.join(SOURCE_ROOT, 'deferred', 'python'), path.join(out, 'deferred', 'python'), {
      recursive: true,
    });
    compiled = out;
  }
  return { dir: compiled, env: { PATH: process.env.PATH, NODE_PATH: NODE_MODULES } };
}
