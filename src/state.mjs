import { randomBytes } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';

const VERSION = 1;
const LOCK_LIFETIME = 10 * 60_000;

export const empty = () => ({ version: VERSION, copies: {}, trusted: [] });

// Windows refuses to replace a file another program has open. That is usually
// a virus scanner that lets go within a moment.
export function rename(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
    }
  }
}

// Readers see the old file or the new one, never half of either.
export function writeAtomic(path, bytes, mode = 0o600) {
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  const file = openSync(temp, 'wx', mode);
  try {
    writeSync(file, bytes);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  try {
    rename(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function loadState(dir) {
  const path = join(dir, 'state.json');
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return empty();
  }
  try {
    const state = JSON.parse(raw);
    if (state.version === VERSION && state.copies && typeof state.copies === 'object') return { ...empty(), ...state };
    if (state.version > VERSION) throw new Error('This folder was written by a newer Lockstep. Update it first.');
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  // Everything in here can be worked out again from the skills themselves.
  rename(path, `${path}.unreadable`);
  return empty();
}

export function saveState(dir, state) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(join(dir, 'state.json'), JSON.stringify(state, null, 1) + '\n');
}

// Trust changes what an update may do, so skills from that repo are looked at
// afresh instead of repeating the last answer.
export function setTrust(state, url, trusted) {
  state.trusted = state.trusted.filter(item => item !== url);
  if (trusted) state.trusted.push(url);
  for (const record of Object.values(state.copies)) if (record.source?.url === url) record.seen = undefined;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// One Lockstep changes files at a time. Opening five sessions at once starts
// five checks, and four of them should notice and leave.
export async function withLock(dir, work, { wait = 0 } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'busy');
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      mkdirSync(path);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = 0;
      let age = Infinity;
      try {
        age = Date.now() - statSync(path).mtimeMs;
        holder = Number(readFileSync(join(path, 'pid'), 'utf8'));
      } catch {
        // The holder is between creating the folder and naming itself.
      }
      if (age > LOCK_LIFETIME || (holder && !alive(holder))) {
        // Renaming is atomic, so only one waiter gets to clear a dead lock.
        const dead = `${path}.${randomBytes(4).toString('hex')}`;
        try {
          renameSync(path, dead);
          rmSync(dead, { recursive: true, force: true });
        } catch {
          // Someone else cleared it first.
        }
        continue;
      }
      if (Date.now() >= deadline) return { busy: true };
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  writeFileSync(join(path, 'pid'), String(process.pid));
  try {
    return { busy: false, result: await work() };
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}

// When the last check started, kept as a file date so the hook can read it
// without parsing anything.
export function markChecked(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'checked');
  writeFileSync(path, '');
  utimesSync(path, new Date(), new Date());
}

export function sinceChecked(dir) {
  try {
    return Date.now() - statSync(join(dir, 'checked')).mtimeMs;
  } catch {
    return Infinity;
  }
}
