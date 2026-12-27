import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git.mjs';
import { writeAtomic } from './state.mjs';

// Some people clone a skill's repo straight into their skills folder. Git
// already tracks those, so Lockstep moves them forward the way you would.

const inside = (dir, args, options) => git(['-C', dir, '-c', 'submodule.recurse=false', ...args], { ...options, own: true });

export const head = async dir => (await inside(dir, ['rev-parse', 'HEAD'])).text.trim();

export async function fastForward({ home, copy, from, to, name, log }) {
  const id = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  await inside(copy.dir, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', 'origin', name], { timeout: 60_000 });
  await inside(copy.dir, ['merge', '--quiet', '--ff-only', to]);
  const entry = { id, at: Date.now(), name: copy.name, dir: copy.dir, clone: true, from: { commit: from }, to: { commit: to }, files: [], kept: [], log };
  mkdirSync(join(home, 'history', id), { recursive: true, mode: 0o700 });
  writeAtomic(join(home, 'history', id, 'entry.json'), JSON.stringify(entry, null, 1) + '\n');
  return entry;
}

// `--keep` moves back without losing edits, and refuses if it would.
export const rewind = entry => inside(entry.dir, ['reset', '--quiet', '--keep', entry.from.commit]);
