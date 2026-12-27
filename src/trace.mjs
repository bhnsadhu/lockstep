import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { git, remoteRefs, remoteTip, repoLabel, repoUrl } from './git.mjs';
import { skillsLockPath } from './paths.mjs';
import { fingerprint, isClone, matches } from './skills.mjs';

const SHA = /^[0-9a-f]{40}$/;
const CLUE_FILES = /(^|\/)(SKILL|README|AGENTS|CLAUDE|INSTALL|CONTRIBUTING|package)\.(md|json)$/i;
const CLUE_HOSTS = /^https:\/\/(github\.com|gitlab\.com|codeberg\.org|bitbucket\.org)\//;
const NOT_OWNERS = /\.com\/(sponsors|orgs|topics|features|marketplace|apps|settings|about|login|search|user-attachments|collections|trending)\//;

export function readSkillsLock(home) {
  try {
    const lock = JSON.parse(readFileSync(skillsLockPath(home), 'utf8'));
    return lock.skills && typeof lock.skills === 'object' ? lock : { skills: {} };
  } catch {
    return { skills: {} };
  }
}

export function frontmatter(text) {
  return /^\ufeff?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
}

// `gh skill install` writes where a skill came from into its frontmatter.
export function ghMetadata(skillMd) {
  const found = {};
  for (const [, key, raw] of frontmatter(skillMd).matchAll(/^\s+github-(repo|ref|path|tree-sha|pinned):[ \t]*(.+?)[ \t]*$/gm)) {
    found[key] = raw.replace(/^(['"])(.*)\1$/, '$2');
  }
  return found.repo ? found : null;
}

const folderOf = path => {
  const folder = posix.dirname(path.replaceAll('\\', '/')).replace(/^\.?\/*/, '');
  return folder === '.' ? '' : folder;
};

function fromLock(copy, home) {
  const { skills } = readSkillsLock(home);
  const entry = Object.hasOwn(skills, copy.name) ? skills[copy.name] : null;
  if (!entry || !['github', 'gitlab', 'git'].includes(entry.sourceType)) return null;
  const url = repoUrl(entry.sourceUrl) ?? repoUrl(entry.source);
  if (!url) return null;
  return {
    url,
    ref: typeof entry.ref === 'string' && entry.ref ? entry.ref : null,
    folder: typeof entry.skillPath === 'string' ? folderOf(entry.skillPath) : undefined,
    tree: SHA.test(entry.skillFolderHash) ? entry.skillFolderHash : null,
    pinned: Boolean(entry.pinnedRef) || /^[0-9a-f]{7,40}$/.test(entry.ref),
    how: 'the skills lock file',
  };
}

function fromGh(copy) {
  const meta = ghMetadata(readFileSync(join(copy.dir, 'SKILL.md'), 'utf8'));
  const url = meta && repoUrl(meta.repo);
  if (!url) return null;
  const branch = /^refs\/heads\/(.+)$/.exec(meta.ref ?? '')?.[1];
  const release = /^(refs\/tags\/|v?\d+\.\d+)/.test(meta.ref ?? '');
  return {
    url,
    ref: branch ?? null,
    releases: release,
    folder: meta.path ? folderOf(meta.path.endsWith('.md') ? meta.path : meta.path + '/SKILL.md') : undefined,
    tree: SHA.test(meta['tree-sha']) ? meta['tree-sha'] : null,
    pinned: Boolean(meta.pinned),
    how: 'the gh skill record',
  };
}

async function fromClone(copy) {
  if (!isClone(copy.dir)) return null;
  const read = async args => (await git(['-C', copy.dir, ...args], { okCodes: [0, 1, 128] })).text.trim();
  const url = repoUrl(await read(['config', '--get', 'remote.origin.url']));
  if (!url) return null;
  const branch = await read(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return { url, ref: branch || null, folder: '', clone: true, pinned: !branch, how: 'its own git clone' };
}

const CLUES = [
  [/\b(?:skills|add-skill)(?:@[\w.-]+)?\s+add\s+([^\s`'"<>)\]]+)/g, 6],
  [/\bgh\s+skill\s+install\s+([^\s`'"<>)\]]+)/g, 6],
  [/\bgit\s+clone\s+(?:-\S+\s+(?:\d+\s+)?)*([^\s`'"<>)\]]+)/g, 5],
  [/\bplugin\s+marketplace\s+add\s+([^\s`'"<>)\]]+)/g, 5],
  [/\bgithub:([\w.-]+\/[\w.-]+)/g, 4],
  [/\bhttps:\/\/(?:github|gitlab)\.com\/([\w.-]+\/[\w.-]+)/g, 1],
  [/\braw\.githubusercontent\.com\/([\w.-]+\/[\w.-]+)/g, 1],
];

// Skills copied by hand carry no record, but most mention their own repo: an
// install line, a badge, a link. Each mention is only a guess until the files
// themselves are found in that repo's history.
export function clues(copy, local) {
  const votes = new Map();
  const collect = paths => {
    for (const path of paths) {
      const text = readFileSync(join(copy.dir, path), 'utf8').slice(0, 200_000);
      for (const [pattern, weight] of CLUES) {
        for (const [, raw] of text.matchAll(pattern)) {
          const bare = raw.replace(/[.,;:]+$/, '').replace(/^([\w.-]+\/[\w.-]+)[@/#].*$/, '$1');
          const url = repoUrl(bare);
          if (!url || !CLUE_HOSTS.test(url) || NOT_OWNERS.test(url)) continue;
          votes.set(url, (votes.get(url) ?? 0) + weight);
        }
      }
    }
  };
  const paths = [...local.keys()];
  collect(paths.filter(path => CLUE_FILES.test(path)).slice(0, 12));
  if (!votes.size) collect(paths.filter(path => /\.(md|json|mjs|js|ts|py|sh|txt|ya?ml)$/.test(path)).slice(0, 80));
  const words = copy.name.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 2);
  const rank = ([url, count]) => count + (words.some(word => repoLabel(url).toLowerCase().includes(word)) ? 5 : 0);
  return [...votes].sort((a, b) => rank(b) - rank(a)).slice(0, 4)
    .map(([url]) => ({ url, ref: null, how: 'a link in its own files' }));
}

// How well a list of files explains what is on disk.
function compare(files, local) {
  const kind = (path, sha) => (!local.has(path) ? 'missing' : matches(local.get(path), sha) ? 'same' : 'changed');
  const count = { same: 0, changed: 0, missing: 0 };
  for (const [path, sha] of files) count[kind(path, sha)] += 1;
  const total = () => {
    const extra = local.size - count.same - count.changed;
    return {
      ...count, extra,
      score: count.same * 3 + count.changed - count.missing - extra,
      exact: count.changed + count.missing + extra === 0,
    };
  };
  return { total, move: (path, before, after) => {
    if (before) count[kind(path, before)] -= 1;
    if (after) count[kind(path, after)] += 1;
  } };
}

const shas = files => new Map([...files].map(([path, { sha }]) => [path, sha]));

// Walks a folder's history from newest to oldest and keeps the version closest
// to what is on disk. Undoing one commit at a time means a single `git log`
// answers it, however long the history is.
//
// `known` is the version on record. When Lockstep wrote that record itself
// (`sure`), nothing older is considered: a copy that looks older than what was
// put there was changed back on purpose, and that is an edit like any other.
export async function closestVersion(repo, commit, folder, copy, local, { known, sure } = {}) {
  const tree = await repo.treeAt(commit, folder);
  const changes = await repo.changes(commit, folder);
  const files = tree ? shas(await repo.files(tree)) : new Map();
  const fit = compare(files, local);
  const recorded = known && changes.length ? (await repo.treesAt(changes.map(change => change.commit), folder)).indexOf(known) : -1;
  const oldest = sure && recorded >= 0 ? recorded : changes.length;

  let best = [];
  for (let behind = 0; ; behind += 1) {
    const now = fit.total();
    if (files.size && now.score >= (best[0]?.score ?? -Infinity)) {
      if (now.score > best[0]?.score) best = [];
      best.push({ ...now, behind, files: new Map(files), commit: changes[behind]?.commit ?? commit });
      if (now.exact) break;
    }
    if (behind >= oldest) break;
    // Going back in time, so `after` is what we have and `before` what we want.
    for (const { path, before, after } of changes[behind]?.files ?? []) {
      fit.move(path, after, before);
      if (before) files.set(path, before);
      else files.delete(path);
    }
  }

  const found = version => ({ ...version, changes, present: Boolean(tree) });
  if (known && recorded < 0 && !best[0]?.exact) {
    const lost = await onRecord(repo, known, local);
    if (lost && lost.score >= (best[0]?.score ?? -Infinity)) return found(lost);
  }
  if (best.length < 2) return best.length ? found(best[0]) : null;
  const onFile = best.find(({ behind }) => behind === recorded);
  if (sure && onFile) return found(onFile);
  // The recorded version goes first, so it wins when edits are equal.
  return found(await leastEdited(repo, copy, [...new Set([onFile, ...best])].filter(Boolean).slice(0, 60)));
}

// The recorded version can be missing from the history, because the author
// rewrote it or because only the newest commit was small enough to download.
// The server still has that folder under its hash.
async function onRecord(repo, tree, local) {
  try {
    const files = shas(await repo.files(tree));
    return files.size ? { ...compare(files, local).total(), files, behind: null, commit: null } : null;
  } catch {
    return null;
  }
}

const lines = bytes => bytes.toString().split(/\r?\n/);

function linesChanged(mine, theirs) {
  const left = new Map();
  for (const line of lines(theirs)) left.set(line, (left.get(line) ?? 0) + 1);
  let changed = 0;
  for (const line of lines(mine)) {
    const count = left.get(line) ?? 0;
    if (count) left.set(line, count - 1);
    else changed += 1;
  }
  return changed;
}

// Several versions can fit equally well once a copy has been edited. The one
// needing the fewest changed lines to explain the copy is the one it came from.
async function leastEdited(repo, copy, versions) {
  const mine = new Map();
  const wanted = version => [...version.files].filter(([path, sha]) => {
    if (!mine.has(path)) {
      try {
        const bytes = readFileSync(join(copy.dir, path));
        mine.set(path, { bytes, ...fingerprint(bytes) });
      } catch {
        mine.set(path, null);
      }
    }
    return mine.get(path) && !matches(mine.get(path), sha);
  });
  const contents = await repo.read(versions.flatMap(version => wanted(version).map(([, sha]) => sha)));
  let best = null;
  for (const version of versions) {
    const edits = wanted(version).reduce((sum, [path, sha]) => sum + linesChanged(mine.get(path).bytes, contents.get(sha)), 0);
    if (!best || edits < best.edits) best = { version, edits };
  }
  return best.version;
}

function shingles(text) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const set = new Set();
  for (let i = 0; i + 2 < words.length; i += 1) set.add(words.slice(i, i + 3).join(' '));
  return set;
}

// Share of three-word runs two texts have in common, from 0 to 1.
export function similarity(a, b) {
  const [left, right] = [shingles(a), shingles(b)];
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const run of left) if (right.has(run)) common += 1;
  return (2 * common) / (left.size + right.size);
}

// One name can belong to two unrelated skills, so a record is never taken on
// its word. The files on disk have to look like that repo's files.
async function isSameSkill(repo, copy, local, version) {
  if (matches(local.get('SKILL.md'), version.files.get('SKILL.md'))) return true;
  if (version.same >= 2 && version.same >= version.changed + version.extra) return true;
  const sha = version.files.get('SKILL.md');
  if (!sha) return false;
  const theirs = (await repo.read([sha])).get(sha).toString();
  return similarity(readFileSync(join(copy.dir, 'SKILL.md'), 'utf8'), theirs) >= 0.35;
}

// Finds which folder of a repo this skill is, by content first and name last.
async function foldersFor(repo, commit, copy, local, hint) {
  const skill = local.get('SKILL.md');
  const known = await repo.skillFolders(commit);
  const exact = [skill.sha, skill.lf].flatMap(sha => [...(known.get(sha) ?? [])]);
  const named = exact.length ? [] : [...new Set([...known.values()].flatMap(set => [...set]))]
    .filter(folder => folder === '' || posix.basename(folder) === copy.name);
  return [...new Set([...(hint === undefined ? [] : [hint]), ...exact, ...named])].slice(0, 40);
}

export async function locate(repo, commit, copy, local, source) {
  let best = null;
  const consider = async folder => {
    const record = folder === source.folder ? { known: source.tree, sure: source.sure } : {};
    const version = await closestVersion(repo, commit, folder, copy, local, record);
    if (!version) return;
    const candidate = { ...version, folder };
    const better = !best || candidate.score > best.score ||
      // The same files can sit in several folders. Prefer one still in use,
      // then the one the record names, then the shortest path.
      (candidate.score === best.score && (
        candidate.present > best.present ||
        (candidate.present === best.present && best.folder !== source.folder &&
          (folder === source.folder || folder.length < best.folder.length))));
    if (better) best = candidate;
  };
  if (source.folder !== undefined) await consider(source.folder);
  if (!best?.exact || !best.present) {
    for (const folder of await foldersFor(repo, commit, copy, local, source.folder)) {
      if (folder !== source.folder) await consider(folder);
    }
  }
  if (!best || !(await isSameSkill(repo, copy, local, best))) return null;
  return best;
}

// Everything that might say where a skill came from, best evidence first.
export async function evidence(copy, local, home) {
  const clone = await fromClone(copy);
  if (clone) return [clone];
  return [fromLock(copy, home), fromGh(copy), ...clues(copy, local)].filter(Boolean);
}

export async function sourceTip(source) {
  if (source.releases) {
    const release = await newestRelease(source.url);
    if (release) return release;
  }
  return remoteTip(source.url, source.ref);
}

async function newestRelease(url) {
  const parts = name => name.match(/\d+/g).map(Number);
  const releases = [...await remoteRefs(url, ['refs/tags/*'])]
    .filter(([name]) => /^refs\/tags\/v?\d+\.\d+(\.\d+)?$/.test(name))
    .sort(([a], [b]) => {
      const [x, y] = [parts(a), parts(b)];
      return y[0] - x[0] || y[1] - x[1] || (y[2] ?? 0) - (x[2] ?? 0);
    });
  return releases.length ? { name: releases[0][0], commit: releases[0][1] } : null;
}

// The author removed this folder. Works out whether the skill moved, or
// whether its text was folded into another one.
export async function successor(repo, commit, copy, version) {
  const listing = shas(await repo.files(commit));
  const folders = [...listing.keys()].filter(path => posix.basename(path) === 'SKILL.md').map(folderOf);
  const names = [copy.name, posix.basename(version.folder)];
  const shared = folder => [...version.files].filter(([path, sha]) => listing.get(folder ? `${folder}/${path}` : path) === sha).length;
  const [moved] = folders.filter(folder => names.includes(posix.basename(folder)))
    .sort((a, b) => shared(b) - shared(a) || a.length - b.length);
  if (moved !== undefined) return { folder: moved, moved: true };

  const mine = version.files.get('SKILL.md');
  const removal = version.changes[0]?.commit;
  if (!mine || !removal) return null;
  const added = (await repo.filesIn(removal)).filter(({ path, before, after }) => !before && after && /\.mdx?$/.test(path)).slice(0, 200);
  const texts = await repo.read([mine, ...added.map(({ after }) => after)]);
  const likeness = ({ after }) => similarity(texts.get(mine).toString(), texts.get(after).toString());
  const [heir] = added.map(file => ({ path: file.path, likeness: likeness(file) }))
    .filter(file => file.likeness >= 0.35).sort((a, b) => b.likeness - a.likeness);
  const [home] = folders.filter(folder => heir?.path.startsWith(folder ? `${folder}/` : '')).sort((a, b) => b.length - a.length);
  return heir && home !== undefined ? { folder: home, moved: false } : null;
}
