import { randomBytes } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { blobSha } from './skills.mjs';
import { writeAtomic } from './state.mjs';
import { names } from './text.mjs';

const KEEP = 200;

// Refuses to write through a link, which could point anywhere.
function target(dir, path) {
  const parts = path.split('/');
  let at = dir;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const found = lstatSync(at, { throwIfNoEntry: false });
    if (!found) break;
    const last = i === parts.length - 1;
    if (found.isSymbolicLink() || (last ? !found.isFile() : !found.isDirectory())) {
      throw new Error(`${path} is in the way.`);
    }
  }
  return join(dir, ...parts);
}

// On a Mac, asking for Readme.md also opens README.md. Only a file listed
// under this exact name counts.
function shaOf(dir, path) {
  const file = target(dir, path);
  const plain = name => name.normalize('NFC');
  try {
    if (!readdirSync(dirname(file)).some(name => plain(name) === plain(basename(file)))) return null;
    return blobSha(readFileSync(file));
  } catch {
    return null;
  }
}

function removeEmptyFolders(dir, path) {
  for (let folder = dirname(join(dir, path)); folder.length > dir.length; folder = dirname(folder)) {
    try {
      rmdirSync(folder); // only succeeds when nothing is left inside
    } catch {
      return;
    }
  }
}

function put(dir, path, bytes, executable) {
  const file = target(dir, path);
  const before = lstatSync(file, { throwIfNoEntry: false });
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, bytes, 0o644);
  chmodSync(file, (before ? before.mode & 0o777 : 0o644) | (executable ? 0o111 : 0));
}

// Puts files back as they were. One that cannot be written must not stop the
// others, so failures are collected and returned.
function restore(dir, store, files) {
  const failed = [];
  for (const { path, before, mode } of [...files].reverse()) {
    try {
      if (shaOf(dir, path) === before) continue;
      if (before === null) {
        rmSync(target(dir, path), { force: true });
        removeEmptyFolders(dir, path);
      } else {
        put(dir, path, readFileSync(join(store, 'files', path)), false);
        if (mode !== undefined) chmodSync(join(dir, path), mode);
      }
    } catch {
      failed.push(path);
    }
  }
  return failed;
}

// Every file an update touches is copied aside first. If any step fails, the
// folder goes back to exactly how it was.
export function applyPlan({ home, copy, plan, local, from, to, log = [] }) {
  const at = Date.now();
  const id = `${at.toString(36)}-${randomBytes(3).toString('hex')}`;
  const store = join(home, 'history', id);
  // Deletes go first: when Readme.md becomes README.md, a Mac sees one file.
  // SKILL.md goes last, so it never points at a file that is not there yet.
  const last = ({ path }) => Number(path === 'SKILL.md');
  const steps = [
    ...plan.deletes.map(({ path }) => ({ path })),
    ...plan.writes.map(({ path, bytes, mode }) => ({ path, bytes, executable: mode === '100755' })),
  ].sort((a, b) => last(a) - last(b));
  const done = [];
  try {
    const files = steps.map(({ path, bytes }) => {
      const file = target(copy.dir, path);
      const before = shaOf(copy.dir, path);
      if (before !== (local.get(path)?.sha ?? null)) throw new Error('The folder changed while Lockstep was working. It will try again.');
      if (before !== null) {
        mkdirSync(dirname(join(store, 'files', path)), { recursive: true, mode: 0o700 });
        copyFileSync(file, join(store, 'files', path));
      }
      const mode = before === null ? undefined : lstatSync(file).mode & 0o777;
      return { path, before, after: bytes ? blobSha(bytes) : null, mode };
    });
    const entry = { id, at, name: copy.name, dir: copy.dir, from, to, files, kept: plan.kept, log };
    mkdirSync(store, { recursive: true, mode: 0o700 });
    writeAtomic(join(store, 'entry.json'), JSON.stringify(entry, null, 1) + '\n');
    for (const [i, { path, bytes, executable }] of steps.entries()) {
      done.push(files[i]);
      if (bytes) {
        put(copy.dir, path, bytes, executable);
      } else {
        rmSync(target(copy.dir, path));
        removeEmptyFolders(copy.dir, path);
      }
    }
    return entry;
  } catch (error) {
    const failed = restore(copy.dir, store, done);
    if (failed.length) throw new Error(`${error.message}. ${names(failed)} could not be put back. The old version is in ${store}`);
    rmSync(store, { recursive: true, force: true });
    throw error;
  }
}

export function history(home) {
  const dir = join(home, 'history');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(id => {
    try {
      return [JSON.parse(readFileSync(join(dir, id, 'entry.json'), 'utf8'))];
    } catch {
      return [];
    }
  }).sort((a, b) => b.at - a.at);
}

// A skill can be installed for several tools, and one update then lands in
// each of them. To you that is one update, so it is listed and undone as one.
export function updatesMade(home) {
  const groups = new Map();
  for (const entry of history(home)) {
    const key = JSON.stringify([entry.name, entry.to.tree ?? entry.to.commit, Boolean(entry.undone)]);
    if (groups.has(key)) groups.get(key).entries.push(entry);
    else groups.set(key, { ...entry, entries: [entry] });
  }
  return [...groups.values()];
}

export function pruneHistory(home) {
  for (const { id } of history(home).slice(KEEP)) rmSync(join(home, 'history', id), { recursive: true, force: true });
}

// Puts back what an update replaced. Files you have edited since stay as
// they are and are reported instead.
export function undo(home, entry) {
  const store = join(home, 'history', entry.id);
  const untouched = entry.files.filter(({ path, after }) => shaOf(entry.dir, path) === after);
  const failed = restore(entry.dir, store, untouched);
  if (failed.length) throw new Error(`${names(failed)} could not be put back. The old version is in ${store}`);
  writeAtomic(join(store, 'entry.json'), JSON.stringify({ ...entry, undone: Date.now() }, null, 1) + '\n');
  return entry.files.filter(file => !untouched.includes(file)).map(({ path }) => path);
}
