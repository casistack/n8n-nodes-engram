import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { embeddedAutomaticCaptureStoreHash } from '../storage/AutomaticCaptureStore';

const schema = z
  .object({
    version: z.literal(1),
    store: z.string(),
    floors: z.record(z.string().regex(/^[a-f0-9]{64}$/), z.number().int().positive().safe()),
  })
  .strict();
const refuse = (): never => {
  throw Error('Membership ledger unavailable');
};
const name = (file: string) => file + '.membership-v1';
function validate(file: string) {
  if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) refuse();
  return embeddedAutomaticCaptureStoreHash(file) ?? refuse();
}
function syncDirectory(file: string) {
  const fd = fs.openSync(dirname(file), 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function write(file: string, value: z.infer<typeof schema>, initial = false) {
  const target = name(file);
  const temp = target + '.' + randomUUID();
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (initial) fs.linkSync(temp, target);
    else fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  syncDirectory(file);
}
// Offline provisioning only. Runtime admission never creates missing state.
export function provisionMembership(file: string) {
  write(file, { version: 1, store: validate(file), floors: {} }, true);
}
function read(file: string) {
  const store = validate(file);
  const fd = fs.openSync(
    name(file),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 524288 ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid?.()
    )
      refuse();
    const raw = fs.readFileSync(fd, 'utf8');
    const value = schema.parse(JSON.parse(raw));
    if (
      value.store !== store ||
      Object.keys(value.floors).length > 4096 ||
      JSON.stringify(value) !== raw
    )
      refuse();
    return value;
  } finally {
    fs.closeSync(fd);
  }
}
export function membershipFloor(file: string, key: string) {
  return read(file).floors[key] ?? 0;
}
// Caller holds the same cross-process graph lock as admission and final writes.
export function revokeUnderGraphLock(file: string, key: string, revision: number) {
  const state = read(file);
  if (!state.floors[key] && Object.keys(state.floors).length >= 4096) refuse();
  state.floors[key] = Math.max(state.floors[key] ?? 0, revision);
  write(file, schema.parse(state));
}
