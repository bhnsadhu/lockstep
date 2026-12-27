import { closeSync, lstatSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { repoUrl } from './git.mjs';
import { skillsLockPath } from './paths.mjs';
import { writeAtomic } from './state.mjs';

const STALE = 5_000;
const PATIENCE = 6_000;

const sorted = value => (value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]))
  : value);

// The `skills` CLI guards its file with a second one next to it. Using the
// same guard means the two can run at once without losing each other's writes.
async function guarded(path, work) {
  const guard = `${path}.lock`;
  const deadline = Date.now() + PATIENCE;
  for (;;) {
    try {
      closeSync(openSync(guard, 'wx'));
      break;
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes(error.code) || Date.now() > deadline) return false;
      const held = lstatSync(guard, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs > STALE) rmSync(guard, { force: true });
      else await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  try {
    work();
    return true;
  } finally {
    rmSync(guard, { force: true });
  }
}

// Tells `npx skills` and `gh skill` which version is installed now, so they
// do not offer an update that already happened. Only the entry that describes
// this skill is touched, and only in the format they both use today.
export async function recordInstalled(home, copy, { url, folder, tree, commit }) {
  let path;
  try {
    path = realpathSync(skillsLockPath(home));
  } catch {
    return false;
  }
  let changed = false;
  await guarded(path, () => {
    let lock;
    try {
      lock = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return;
    }
    const entry = lock.version === 3 && Object.hasOwn(lock.skills ?? {}, copy.name) ? lock.skills[copy.name] : null;
    if (!entry || (repoUrl(entry.sourceUrl) ?? repoUrl(entry.source)) !== url || entry.skillFolderHash === tree) return;
    entry.skillFolderHash = tree;
    if (entry.commit) entry.commit = commit;
    entry.updatedAt = new Date().toISOString();
    if (typeof entry.skillPath === 'string') entry.skillPath = folder ? `${folder}/SKILL.md` : 'SKILL.md';
    writeAtomic(path, JSON.stringify(sorted(lock), null, 2) + '\n', lstatSync(path).mode & 0o777);
    changed = true;
  });
  return changed;
}
