/**
 * Lifecycle operations for an embedded store that has a deferred journal: export, quarantine (delete by move),
 * restore, downgrade check and crash recovery.
 *
 * Quiesce barrier: every journal access happens inside a hold of `${persistPath}.lock`, so holding the same lock is
 * the barrier. Lifecycle acquires it through the same protocol as storage (PersistLockV2, role `lifecycle`), with a
 * stricter steal policy: only a `lifecycle` lock whose owner is verified dead by identity is removed. Tool calls are
 * asynchronous so the heartbeat keeps running.
 *
 * Multi-file moves are not atomic. Each rename is; the set is made recoverable by an intent journal:
 *   intent (atomic create, fsync) -> rename i (directory fsync each) -> commit marker -> remove intent and marker.
 * Recovery under the lock: intent + commit -> roll forward; intent only -> roll back in reverse; a slot where both
 * source and destination exist -> conflict (nothing moved or deleted, intent kept for the operator).
 *
 * Quarantine is a preserved archive next to the store, not a physical purge. Nothing is unlinked except this
 * module's own markers, staged copies and derived SQLite files that the intent recorded as empty.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFERRED_SIDECAR_SUFFIX } from '../storage/DeferredSidecarGuard';
import {
  acquirePersistLockV2,
  lifecycleCommitPath,
  lifecycleIntentPath,
  lifecycleIntentPending,
  PersistLockError,
  type PersistLockClassification,
  type ObservedPersistLock,
} from '../storage/PersistLockV2';
import {
  runTool,
  SIDECAR_TOOL,
  type ToolResult,
  type VerifiedDeferredPython,
} from './DeferredPython';

export const DEFERRED_EXPORT_KIND = 'engram-deferred-export-v2';
export const EXPORT_INCOMPLETE_MARKER = 'INCOMPLETE';
const LIFECYCLE_HEARTBEAT_MS = 5000;
const LIFECYCLE_STALE_MS = 30000;
const LIFECYCLE_WAIT_MS = 5000;
const INSPECT_TIMEOUT_MS = 10000;
const COPY_TIMEOUT_MS = 30000;

export interface LifecycleMove {
  from: string;
  to: string;
  derived?: boolean;
}

/** Fault-injection points used by the regression tests. */
export interface LifecycleHooks {
  afterIntent?: () => void;
  afterMove?: (index: number, name: string) => void;
  afterCommit?: () => void;
  afterStage?: () => void;
  beforeSidecarStage?: () => void;
  afterSidecarStage?: () => void;
  afterGraph?: () => void;
  beforeComplete?: () => void;
}

export interface LifecycleOptions {
  waitMs?: number;
  heartbeatMs?: number;
  hooks?: LifecycleHooks;
  /** Test seam: an alternative helper script with the same contract. */
  toolPath?: string;
}

export type RecoveryOutcome =
  | { action: 'none' }
  | { action: 'rolled_forward'; kind: string }
  | { action: 'rolled_back'; kind: string }
  | { action: 'conflict'; kind?: string; conflicts?: string[]; reason?: string };

export class LifecycleLockBusyError extends Error {
  readonly reason = 'lock_busy';
  constructor(readonly lockReason: string) {
    super(`Engram lifecycle lock busy (${lockReason})`);
    this.name = 'LifecycleLockBusyError';
  }
}

const sidecarOf = (persistPath: string): string => persistPath + DEFERRED_SIDECAR_SUFFIX;

function fsyncPath(file: string): void {
  const fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const sha256File = (file: string): string =>
  crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Creates `file` with its complete content or not at all (written temp file linked into place), then fsyncs. */
function writeDurableExclusive(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.new`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fsyncPath(path.dirname(file));
}

function unlinkDurable(file: string): void {
  try {
    fs.unlinkSync(file);
    fsyncPath(path.dirname(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

const lifecycleCanSteal = (
  classification: PersistLockClassification,
  lock: ObservedPersistLock,
): boolean => classification.verified === true && lock.text.split('\n')[3] === 'lifecycle';

export async function withLifecycleLock<T>(
  persistPath: string,
  fn: () => Promise<T>,
  options: LifecycleOptions = {},
): Promise<T> {
  let release: () => Promise<void>;
  try {
    release = await acquirePersistLockV2({}, persistPath, undefined, {
      timeoutMs: options.waitMs ?? LIFECYCLE_WAIT_MS,
      staleMs: LIFECYCLE_STALE_MS,
      heartbeatMs: options.heartbeatMs ?? LIFECYCLE_HEARTBEAT_MS,
      role: 'lifecycle',
      intentBarrier: false,
      canSteal: lifecycleCanSteal,
    });
  } catch (error) {
    if (error instanceof PersistLockError && error.code === 'ENGRAM_PERSIST_LOCK_TIMEOUT') {
      throw new LifecycleLockBusyError(error.reason);
    }
    throw error;
  }
  try {
    return await fn();
  } finally {
    await release();
  }
}

function cleanupCommitted(persistPath: string): void {
  unlinkDurable(lifecycleIntentPath(persistPath));
  unlinkDurable(lifecycleCommitPath(persistPath));
}

interface LifecycleIntent {
  kind: string;
  moves: LifecycleMove[];
}

function readIntent(file: string): LifecycleIntent | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LifecycleIntent>;
    if (typeof parsed.kind !== 'string' || !Array.isArray(parsed.moves)) return null;
    const valid = parsed.moves.every(
      (move) =>
        move &&
        typeof move.from === 'string' &&
        typeof move.to === 'string' &&
        path.isAbsolute(move.from) &&
        path.isAbsolute(move.to),
    );
    return valid ? (parsed as LifecycleIntent) : null;
  } catch {
    return null;
  }
}

/**
 * Restore staging marker (D64-1). Written atomically before any staged copy exists and listing exactly the stage
 * files this restore may create. Recovery removes only listed files that match the module's own stage pattern for
 * this store (never the live graph or journal, never other operator files); staged copies are copies of a verified
 * export bundle that is left untouched.
 */
export const restoreStageMarkerPath = (persistPath: string): string =>
  `${persistPath}.engram-restore-stage`;

function stageFilePattern(persistPath: string): RegExp {
  const base = path.basename(persistPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${base}\\.restore-[0-9a-f]{8}\\.(?:sidecar(?:-wal|-shm)?|graph)$`);
}

/** Returns false (keeping everything) when the marker is unreadable or lists a file outside the stage pattern. */
function cleanupRestoreStage(persistPath: string): boolean {
  const marker = restoreStageMarkerPath(persistPath);
  if (!fs.existsSync(marker)) return true;
  let files: unknown;
  try {
    files = (JSON.parse(fs.readFileSync(marker, 'utf8')) as { files?: unknown }).files;
  } catch {
    return false;
  }
  const pattern = stageFilePattern(persistPath);
  const dir = path.dirname(persistPath);
  if (
    !Array.isArray(files) ||
    !files.every(
      (file) =>
        typeof file === 'string' && path.dirname(file) === dir && pattern.test(path.basename(file)),
    )
  )
    return false;
  for (const file of files as string[]) unlinkDurable(file);
  unlinkDurable(marker);
  return true;
}

/** Caller holds the lifecycle lock. */
export function recoverUnlocked(persistPath: string): RecoveryOutcome {
  const outcome = recoverMovesUnlocked(persistPath);
  if (outcome.action === 'conflict') return outcome;
  if (!cleanupRestoreStage(persistPath))
    return { action: 'conflict', kind: 'restore', reason: 'stage_marker_unreadable' };
  return outcome;
}

function recoverMovesUnlocked(persistPath: string): RecoveryOutcome {
  const intentFile = lifecycleIntentPath(persistPath);
  const commitFile = lifecycleCommitPath(persistPath);
  if (!fs.existsSync(intentFile)) {
    if (fs.existsSync(commitFile)) unlinkDurable(commitFile);
    return { action: 'none' };
  }
  const intent = readIntent(intentFile);
  // Unreadable intent: keep everything for the operator rather than guessing.
  if (!intent) return { action: 'conflict', reason: 'intent_unreadable' };
  if (fs.existsSync(commitFile)) {
    cleanupCommitted(persistPath);
    return { action: 'rolled_forward', kind: intent.kind };
  }
  // -wal/-shm recreated at the origin after a crash (a read-only SQLite open does this) are derived only when the
  // moved copy is the checkpointed state recorded in the intent (-wal of 0 bytes; -shm is a rebuildable index).
  // Then the moved derived copy is dropped and the origin kept. A non-empty -wal is never treated as derived.
  for (const move of intent.moves) {
    if (!move.derived || !fs.existsSync(move.from) || !fs.existsSync(move.to)) continue;
    if (
      move.from.endsWith('-shm') ||
      (move.from.endsWith('-wal') && fs.statSync(move.to).size === 0)
    ) {
      unlinkDurable(move.to);
    }
  }
  const conflicts = intent.moves
    .filter(({ from, to }) => fs.existsSync(from) && fs.existsSync(to))
    .map((move) => path.basename(move.from));
  if (conflicts.length > 0) return { action: 'conflict', kind: intent.kind, conflicts };
  for (const { from, to } of [...intent.moves].reverse()) {
    if (fs.existsSync(to)) {
      fs.renameSync(to, from);
      fsyncPath(path.dirname(to));
      fsyncPath(path.dirname(from));
    }
  }
  unlinkDurable(intentFile);
  return { action: 'rolled_back', kind: intent.kind };
}

type MoveResult =
  | { ok: true; recovery?: RecoveryOutcome }
  | { ok: false; reason: string; rolledBack?: boolean; recovery?: RecoveryOutcome };

/** Caller holds the lifecycle lock. All moves stay within the store's filesystem. */
export function runMoves(
  persistPath: string,
  kind: string,
  moves: LifecycleMove[],
  hooks: LifecycleHooks = {},
): MoveResult {
  if (lifecycleIntentPending(persistPath)) return { ok: false, reason: 'intent_pending' };
  writeDurableExclusive(
    lifecycleIntentPath(persistPath),
    JSON.stringify({ kind, id: crypto.randomUUID(), createdAt: new Date().toISOString(), moves }),
  );
  hooks.afterIntent?.();
  try {
    moves.forEach(({ from, to }, index) => {
      if (fs.existsSync(to))
        throw Object.assign(new Error('destination exists'), { reason: 'conflict' });
      if (fs.existsSync(from)) {
        fs.renameSync(from, to);
        fsyncPath(path.dirname(from));
        if (path.dirname(to) !== path.dirname(from)) fsyncPath(path.dirname(to));
      }
      hooks.afterMove?.(index, path.basename(from));
    });
    writeDurableExclusive(lifecycleCommitPath(persistPath), 'committed\n');
    hooks.afterCommit?.();
  } catch (error) {
    const recovery = recoverUnlocked(persistPath);
    if (recovery.action === 'rolled_forward') return { ok: true, recovery };
    return {
      ok: false,
      reason: (error as { reason?: string }).reason ?? 'move_failed',
      rolledBack: recovery.action === 'rolled_back',
      recovery,
    };
  }
  cleanupCommitted(persistPath);
  return { ok: true };
}

/** Must run before any other lifecycle operation or admission after a crash. */
export function recoverDeferredStore(
  persistPath: string,
  options: LifecycleOptions = {},
): Promise<RecoveryOutcome> {
  return withLifecycleLock(persistPath, async () => recoverUnlocked(persistPath), options);
}

async function inspectSidecar(
  persistPath: string,
  python: VerifiedDeferredPython,
  toolPath: string,
): Promise<ToolResult & { sidecar: 'absent' | 'present' }> {
  const sidecar = sidecarOf(persistPath);
  if (!fs.existsSync(sidecar)) return { ok: true, sidecar: 'absent' };
  return {
    ...(await runTool(python, ['inspect', sidecar], INSPECT_TIMEOUT_MS, toolPath)),
    sidecar: 'present',
  };
}

export interface ExportManifest {
  kind: typeof DEFERRED_EXPORT_KIND;
  createdAt: string;
  store: string;
  files: {
    graph?: { name: string; sha256: string; sourceSha256: string };
    sidecar?: {
      name: string;
      sha256: string;
      logicalSha256: string;
      format: unknown;
      counts: unknown;
      pending: unknown;
    };
  };
}

export type LifecycleResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; reason: string; [key: string]: unknown };

/**
 * One lock hold: graph bytes and an online backup of the journal at one coherent revision. The bundle carries the
 * INCOMPLETE marker until the manifest and every file are fsynced; a failed export is never reusable.
 */
export async function exportDeferredStore(
  persistPath: string,
  destDir: string,
  python: VerifiedDeferredPython,
  options: LifecycleOptions = {},
): Promise<LifecycleResult<{ manifest: ExportManifest }>> {
  const toolPath = options.toolPath ?? SIDECAR_TOOL;
  return withLifecycleLock(
    persistPath,
    async () => {
      if (lifecycleIntentPending(persistPath)) return { ok: false, reason: 'intent_pending' };
      fs.mkdirSync(destDir, { mode: 0o700 }); // must not exist
      fsyncPath(path.dirname(destDir));
      writeDurableExclusive(path.join(destDir, EXPORT_INCOMPLETE_MARKER), 'export in progress\n');
      const files: ExportManifest['files'] = {};
      if (fs.existsSync(persistPath)) {
        const graphCopy = path.join(destDir, 'graph.json');
        fs.copyFileSync(persistPath, graphCopy, fs.constants.COPYFILE_EXCL);
        fsyncPath(graphCopy);
        files.graph = {
          name: 'graph.json',
          sha256: sha256File(graphCopy),
          sourceSha256: sha256File(persistPath),
        };
        if (files.graph.sha256 !== files.graph.sourceSha256) {
          return { ok: false, reason: 'graph_copy_mismatch', incomplete: true };
        }
      }
      options.hooks?.afterGraph?.();
      const live = await inspectSidecar(persistPath, python, toolPath);
      if (live.sidecar === 'present') {
        if (!live.ok)
          return { ok: false, reason: live.reason ?? 'sidecar_unreadable', incomplete: true };
        const dest = path.join(destDir, 'sidecar.sqlite');
        const backup = await runTool(
          python,
          ['backup', sidecarOf(persistPath), dest],
          COPY_TIMEOUT_MS,
          toolPath,
        );
        if (!backup.ok)
          return { ok: false, reason: backup.reason ?? 'backup_failed', incomplete: true };
        if (backup.logicalSha256 !== live.logicalSha256) {
          return { ok: false, reason: 'sidecar_copy_mismatch', incomplete: true };
        }
        files.sidecar = {
          name: 'sidecar.sqlite',
          sha256: sha256File(dest),
          logicalSha256: backup.logicalSha256 as string,
          format: backup.format,
          counts: backup.counts,
          pending: backup.pending,
        };
      }
      // Coherence: nothing else can write while the lock is held; this proves it for the graph file.
      if (files.graph && sha256File(persistPath) !== files.graph.sourceSha256) {
        return { ok: false, reason: 'graph_changed_during_export', incomplete: true };
      }
      const manifest: ExportManifest = {
        kind: DEFERRED_EXPORT_KIND,
        createdAt: new Date().toISOString(),
        store: path.basename(persistPath),
        files,
      };
      writeDurableExclusive(path.join(destDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
      options.hooks?.beforeComplete?.();
      unlinkDurable(path.join(destDir, EXPORT_INCOMPLETE_MARKER));
      return { ok: true, manifest };
    },
    options,
  );
}

/**
 * Accepts only a complete bundle: no INCOMPLETE marker, a manifest, the exact file set, byte hashes, and the
 * journal copy's logical content re-read (not only its bytes).
 */
export async function verifyDeferredExport(
  destDir: string,
  python: VerifiedDeferredPython,
  options: Pick<LifecycleOptions, 'toolPath'> = {},
): Promise<LifecycleResult<{ manifest: ExportManifest }>> {
  try {
    const names = fs.readdirSync(destDir).sort();
    if (names.includes(EXPORT_INCOMPLETE_MARKER) || !names.includes('manifest.json')) {
      return { ok: false, reason: 'bundle_incomplete' };
    }
    const manifest = JSON.parse(
      fs.readFileSync(path.join(destDir, 'manifest.json'), 'utf8'),
    ) as ExportManifest;
    if (
      manifest.kind !== DEFERRED_EXPORT_KIND ||
      !manifest.files ||
      typeof manifest.files !== 'object'
    ) {
      return { ok: false, reason: 'bundle_kind' };
    }
    const entries = Object.values(manifest.files).filter((file) => file !== undefined);
    const expected = ['manifest.json', ...entries.map((file) => file.name)].sort();
    if (JSON.stringify(expected) !== JSON.stringify(names))
      return { ok: false, reason: 'bundle_file_set' };
    for (const file of entries) {
      if (sha256File(path.join(destDir, file.name)) !== file.sha256)
        return { ok: false, reason: 'bundle_hash' };
    }
    if (manifest.files.sidecar) {
      const copy = path.join(destDir, manifest.files.sidecar.name);
      const inspected = await runTool(
        python,
        ['inspect', copy],
        INSPECT_TIMEOUT_MS,
        options.toolPath ?? SIDECAR_TOOL,
      );
      if (!inspected.ok || inspected.logicalSha256 !== manifest.files.sidecar.logicalSha256) {
        return { ok: false, reason: 'bundle_logical' };
      }
      // The read-only open must not have changed the copy.
      if (sha256File(copy) !== manifest.files.sidecar.sha256)
        return { ok: false, reason: 'bundle_hash' };
    }
    return { ok: true, manifest };
  } catch {
    return { ok: false, reason: 'bundle_unreadable' };
  }
}

/**
 * Delete by move into `${persistPath}.deleted-*`. With a journal present it is refused unless a complete verified
 * export matches the live graph hash and journal digest under this hold. The WAL is checkpointed first (TRUNCATE,
 * digest checked), so moving db/-wal/-shm cannot separate committed frames. Move order: -wal, -shm, journal db,
 * graph last; then commit. Not a physical purge.
 */
export async function quarantineDeferredStore(
  persistPath: string,
  python: VerifiedDeferredPython,
  options: LifecycleOptions & { exportDir?: string } = {},
): Promise<LifecycleResult<{ quarantine: string; moved: string[] }>> {
  const toolPath = options.toolPath ?? SIDECAR_TOOL;
  return withLifecycleLock(
    persistPath,
    async () => {
      if (lifecycleIntentPending(persistPath)) return { ok: false, reason: 'intent_pending' };
      const live = await inspectSidecar(persistPath, python, toolPath);
      if (live.sidecar === 'present') {
        if (!live.ok) return { ok: false, reason: 'sidecar_unreadable' };
        const verified = options.exportDir
          ? await verifyDeferredExport(options.exportDir, python, { toolPath })
          : ({ ok: false, reason: 'export_required' } as const);
        if (!verified.ok || verified.manifest.files.sidecar?.logicalSha256 !== live.logicalSha256) {
          return { ok: false, reason: 'export_required', pending: live.pending };
        }
        const graph = verified.manifest.files.graph;
        if (
          fs.existsSync(persistPath) &&
          (!graph || graph.sourceSha256 !== sha256File(persistPath))
        ) {
          return { ok: false, reason: 'export_required' };
        }
        const checkpoint = await runTool(
          python,
          ['checkpoint', sidecarOf(persistPath)],
          INSPECT_TIMEOUT_MS,
          toolPath,
        );
        if (!checkpoint.ok || checkpoint.logicalSha256 !== live.logicalSha256) {
          return { ok: false, reason: 'checkpoint_failed' };
        }
      }
      const quarantine = `${persistPath}.deleted-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      fs.mkdirSync(quarantine, { mode: 0o700 });
      fsyncPath(path.dirname(quarantine));
      const sidecar = sidecarOf(persistPath);
      const moves: LifecycleMove[] = [`${sidecar}-wal`, `${sidecar}-shm`, sidecar, persistPath]
        .filter((file) => fs.existsSync(file))
        .map((file) => ({
          from: file,
          to: path.join(quarantine, path.basename(file)),
          // After the TRUNCATE checkpoint an empty -wal and the -shm index carry no committed data.
          derived: file.endsWith('-shm') || (file.endsWith('-wal') && fs.statSync(file).size === 0),
        }));
      const result = runMoves(persistPath, 'quarantine', moves, options.hooks);
      if (!result.ok) {
        try {
          fs.rmdirSync(quarantine);
          fsyncPath(path.dirname(quarantine));
        } catch {
          /* not empty (conflict): keep for the operator */
        }
        return result;
      }
      return { ok: true, quarantine, moved: moves.map((move) => path.basename(move.from)) };
    },
    options,
  );
}

/**
 * Restores a verified export only into an empty slot (no graph, journal, -wal/-shm or intent). Staged verified
 * copies are intent-moved journal first and graph last. A failure rolls the moves back and removes only staged
 * copies.
 */
export async function restoreDeferredStore(
  persistPath: string,
  bundleDir: string,
  python: VerifiedDeferredPython,
  options: LifecycleOptions = {},
): Promise<LifecycleResult<{ restored: string[] }>> {
  const toolPath = options.toolPath ?? SIDECAR_TOOL;
  return withLifecycleLock(
    persistPath,
    async () => {
      if (lifecycleIntentPending(persistPath)) return { ok: false, reason: 'intent_pending' };
      const sidecar = sidecarOf(persistPath);
      for (const file of [persistPath, sidecar, `${sidecar}-wal`, `${sidecar}-shm`]) {
        if (fs.existsSync(file)) return { ok: false, reason: 'target_not_empty' };
      }
      const verified = await verifyDeferredExport(bundleDir, python, { toolPath });
      if (!verified.ok) return verified;
      const { manifest } = verified;
      const id = crypto.randomBytes(4).toString('hex');
      const staged: string[] = [];
      const moves: LifecycleMove[] = [];
      const stageSidecar = `${persistPath}.restore-${id}.sidecar`;
      const stageGraph = `${persistPath}.restore-${id}.graph`;
      if (fs.existsSync(restoreStageMarkerPath(persistPath)))
        return { ok: false, reason: 'restore_stage_pending' };
      writeDurableExclusive(
        restoreStageMarkerPath(persistPath),
        JSON.stringify({
          id,
          files: [stageSidecar, `${stageSidecar}-wal`, `${stageSidecar}-shm`, stageGraph],
        }),
      );
      const cleanup = (): void => {
        for (const file of staged)
          for (const each of [file, `${file}-wal`, `${file}-shm`])
            if (fs.existsSync(each)) fs.unlinkSync(each);
        fsyncPath(path.dirname(persistPath));
        unlinkDurable(restoreStageMarkerPath(persistPath));
      };
      if (manifest.files.sidecar) {
        const stage = stageSidecar;
        options.hooks?.beforeSidecarStage?.();
        // F65-1: `stage` (not `backup`) so the restored journal is in the live WAL mode the journal opener requires;
        // the bundle copy is opened read-only and stays a portable DELETE-mode file.
        const backup = await runTool(
          python,
          ['stage', path.join(bundleDir, manifest.files.sidecar.name), stage],
          COPY_TIMEOUT_MS,
          toolPath,
        );
        staged.push(stage);
        if (
          !backup.ok ||
          backup.mode !== 'wal' ||
          backup.logicalSha256 !== manifest.files.sidecar.logicalSha256
        ) {
          cleanup();
          return { ok: false, reason: 'restore_stage_mismatch' };
        }
        options.hooks?.afterSidecarStage?.();
        moves.push({ from: stage, to: sidecar });
      }
      if (manifest.files.graph) {
        const stage = stageGraph;
        fs.copyFileSync(
          path.join(bundleDir, manifest.files.graph.name),
          stage,
          fs.constants.COPYFILE_EXCL,
        );
        staged.push(stage);
        fsyncPath(stage);
        if (sha256File(stage) !== manifest.files.graph.sha256) {
          cleanup();
          return { ok: false, reason: 'restore_stage_mismatch' };
        }
        moves.push({ from: stage, to: persistPath });
      }
      options.hooks?.afterStage?.();
      const result = runMoves(persistPath, 'restore', moves, options.hooks);
      if (!result.ok) {
        if (result.rolledBack) cleanup();
        return result;
      }
      unlinkDurable(restoreStageMarkerPath(persistPath));
      return { ok: true, restored: Object.keys(manifest.files) };
    },
    options,
  );
}

/** Graph records that releases without the deferred worker cannot read (they refuse to load the store). */
export interface DowngradeGraphScan {
  readonly status: 'absent' | 'readable' | 'unreadable' | 'unsupported';
  readonly resumedOperations: number;
}

const V4_STATES = new Set([
  'captured',
  'leased',
  'failed',
  'interrupted',
  'committed',
  'cancelled',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Read-only scan of one graph file (never created, migrated or rewritten). A V4 operation is "resumed" when it was
 * processed by more than one worker attempt (generation >= 2, a resume cause or a `resumed` attempt), which includes
 * operator-resolved failed turns. Anything that cannot be read or validated is reported, never treated as clean.
 */
export function scanGraphForDowngrade(file: string): DowngradeGraphScan {
  if (!fs.existsSync(file)) return { status: 'absent', resumedOperations: 0 };
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { status: 'unreadable', resumedOperations: 0 };
  }
  if (!isRecord(data)) return { status: 'unsupported', resumedOperations: 0 };
  const ledger = data.automatic_operations_v1;
  if (ledger === undefined) return { status: 'readable', resumedOperations: 0 };
  if (!isRecord(ledger) || ledger.version !== 1 || !Array.isArray(ledger.operations))
    return { status: 'unsupported', resumedOperations: 0 };
  let resumed = 0;
  for (const op of ledger.operations) {
    if (!isRecord(op) || typeof op.version !== 'number')
      return { status: 'unsupported', resumedOperations: 0 };
    if (op.version !== 4) continue;
    // Structural check only (this module stays free of the graph schema stack so lifecycle recovery can always run).
    // Any V4 record whose attempt shape cannot be read is reported as unsupported, never as clean.
    const attempts = op.attempts;
    if (
      typeof op.state !== 'string' ||
      !V4_STATES.has(op.state) ||
      !Number.isInteger(op.generation) ||
      (op.generation as number) < 0 ||
      (op.generation as number) > 4 ||
      !Array.isArray(attempts) ||
      !attempts.every((attempt) => isRecord(attempt) && typeof attempt.disposition === 'string') ||
      (op.lastResumeCause !== undefined && typeof op.lastResumeCause !== 'string')
    )
      return { status: 'unsupported', resumedOperations: 0 };
    if (
      (op.generation as number) >= 2 ||
      op.lastResumeCause !== undefined ||
      attempts.some((attempt) => (attempt as { disposition: string }).disposition === 'resumed')
    )
      resumed += 1;
  }
  return { status: 'readable', resumedOperations: resumed };
}

/** Graph files kept in this store's quarantine archives (`<store>.deleted-*`). */
function quarantinedGraphs(persistPath: string): string[] {
  const dir = path.dirname(persistPath);
  const base = path.basename(persistPath);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(`${base}.deleted-`))
    .map((name) => path.join(dir, name, base))
    .filter((file) => fs.existsSync(file));
}

/**
 * Releases up to 0.8.6 ignore the journal file: they neither read nor export it, and this cannot be blocked in
 * already-released binaries. They also refuse to load a graph that holds operations processed by more than one
 * deferred worker attempt. Before installing such a release, stop every writer and run this check. It reads the
 * journal AND the graph under the lifecycle lock (when the store slot is empty, the graphs kept in its quarantine
 * archives); it never writes. It reports safe only when no journal or journal residue exists and every graph it reads
 * is readable and holds no such operation.
 */
export async function checkDeferredDowngrade(
  persistPath: string,
  python: VerifiedDeferredPython,
  options: LifecycleOptions = {},
): Promise<{
  safeToDowngrade: boolean;
  reasons: string[];
  pending?: unknown;
  graph?: DowngradeGraphScan;
  quarantinedResumedOperations?: number;
}> {
  const toolPath = options.toolPath ?? SIDECAR_TOOL;
  return withLifecycleLock(
    persistPath,
    async () => {
      if (lifecycleIntentPending(persistPath))
        return { safeToDowngrade: false, reasons: ['lifecycle_intent_pending'] };
      const live = await inspectSidecar(persistPath, python, toolPath);
      const sidecar = sidecarOf(persistPath);
      const residue = [`${sidecar}-wal`, `${sidecar}-shm`].some((file) => fs.existsSync(file));
      const reasons: string[] = [];
      if (live.sidecar === 'present') reasons.push('deferred_sidecar_present');
      else if (residue) reasons.push('deferred_sidecar_residue');
      const graph = scanGraphForDowngrade(persistPath);
      if (graph.status === 'unreadable') reasons.push('graph_unreadable');
      if (graph.status === 'unsupported') reasons.push('graph_unsupported');
      if (graph.resumedOperations > 0) reasons.push('resumed_operations_present');
      let quarantinedResumed = 0;
      // Only an EMPTY store slot makes archives relevant: an earlier release would then start without the memories
      // kept in quarantine. With a graph in place (for example a restored pre-activation backup) that graph decides.
      const archives = graph.status === 'absent' ? quarantinedGraphs(persistPath) : [];
      for (const file of archives) {
        const archived = scanGraphForDowngrade(file);
        if (archived.status === 'unreadable' || archived.status === 'unsupported') {
          if (!reasons.includes('quarantined_graph_unreadable'))
            reasons.push('quarantined_graph_unreadable');
        }
        quarantinedResumed += archived.resumedOperations;
      }
      if (quarantinedResumed > 0) reasons.push('quarantined_resumed_operations_present');
      // Unchanged result shape when safe; details only accompany a refusal.
      if (reasons.length === 0) return { safeToDowngrade: true, reasons };
      return {
        safeToDowngrade: false,
        reasons,
        ...(live.sidecar === 'present' || residue ? { pending: live.pending ?? null } : {}),
        graph,
        quarantinedResumedOperations: quarantinedResumed,
      };
    },
    options,
  );
}
