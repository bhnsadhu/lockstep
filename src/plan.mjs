import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './git.mjs';
import { isText, matches, toCrlf } from './skills.mjs';
import { frontmatter, ghMetadata } from './trace.mjs';

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

// Names that could land outside the folder, or inside a .git folder.
export function unsafePath(path, platform = process.platform) {
  return path.split('/').some(part =>
    part === '' || part === '.' || part === '..' || /[\\\u0000-\u001f\u007f]/.test(part) ||
    /^(\.git|git~\d+)[. ]*$/i.test(part) ||
    (platform === 'win32' && (/[:*?"<>|]|[. ]$/.test(part) || WINDOWS_DEVICE.test(part))));
}

// `side` settles lines that both you and the author changed: 'ours' keeps
// yours, 'theirs' takes the author's. Without it they are left undecided.
export async function mergeText(mine, base, theirs, side) {
  if (![mine, base, theirs].every(isText)) return null;
  const dir = mkdtempSync(join(tmpdir(), 'lockstep-merge-'));
  try {
    const [a, b, c] = ['yours', 'before', 'theirs'].map(name => join(dir, name));
    writeFileSync(a, mine);
    writeFileSync(b, base);
    writeFileSync(c, theirs);
    // The exit code is the number of places where both sides changed a line.
    const { code, stdout } = await git(['merge-file', '-p', '--quiet', ...(side ? [`--${side}`] : []), a, b, c], {
      okCodes: Array.from({ length: 128 }, (_, i) => i),
    });
    return code === 0 ? stdout : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GH_LINE = /^\s+github-[\w-]+:.*(?:\r?\n|$)/gm;

function splitSkill(text) {
  const matter = frontmatter(text);
  const start = matter ? text.indexOf(matter) + matter.length : 0;
  const body = matter ? text.slice(text.indexOf('---', start) + 3).replace(/^\r?\n/, '') : text;
  return { matter, body };
}

// `gh skill` rewrites the frontmatter it installs, so that block always looks
// edited. Take the author's new block and carry gh's bookkeeping over to it.
export function withGhMetadata(theirs, meta) {
  const { matter } = splitSkill(theirs);
  const keys = Object.entries(meta).map(([key, value]) => `  github-${key}: ${JSON.stringify(value)}`).join('\n');
  if (!matter) return `---\nmetadata:\n${keys}\n---\n\n${theirs}`;
  const cleaned = matter.replace(GH_LINE, '');
  const at = /^metadata:[ \t]*\r?$/m.exec(cleaned);
  const next = at
    ? `${cleaned.slice(0, at.index)}metadata:\n${keys}${cleaned.slice(at.index + at[0].length)}`
    : `${cleaned.replace(/\n$/, '')}\nmetadata:\n${keys}`;
  return theirs.replace(matter, () => next);
}

async function mergeGhSkill(mine, base, theirs, tree, ref, side) {
  const meta = ghMetadata(mine.toString());
  if (!meta) return null;
  const [ours, old, latest] = [mine, base, theirs].map(bytes => splitSkill(bytes.toString()));
  const squash = text => text.replaceAll('\r\n', '\n').trim();
  const edited = squash(ours.body) !== squash(old.body);
  let text = theirs.toString();
  if (edited) {
    const merged = await mergeText(...[ours, old, latest].map(({ body }) => Buffer.from(squash(body) + '\n')), side);
    if (!merged) return null;
    text = text.replace(latest.body, () => '\n' + merged.toString());
  }
  return { bytes: Buffer.from(withGhMetadata(text, { ...meta, 'tree-sha': tree, ...(ref && { ref }) })), edited };
}

// Compares three versions of the folder: what you were given, what the author
// has now, and what is on disk. Hashes are enough for this, so nothing has to
// be downloaded yet. `both` lists files that you and the author both changed.
export function outline({ local, base, next }) {
  const plan = { writes: [], deletes: [], both: [], kept: [], unsafe: [] };
  const holds = (files, folder) => [...files.keys()].some(path => path.startsWith(folder));
  // Some installers leave folders out. If you never got a folder, new files
  // in it are not news to you.
  const leftOut = path => {
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      const folder = path.slice(0, at + 1);
      if (holds(base, folder) && !holds(local, folder)) return true;
    }
    return false;
  };
  for (const path of new Set([...base.keys(), ...next.keys()])) {
    const [before, after, mine] = [base.get(path), next.get(path), local.get(path)];
    if (before && after && before.sha === after.sha) {
      // The author did not touch it, so your version of it simply stays.
      if (mine && !matches(mine, before.sha)) plan.kept.push(path);
    } else if (after && unsafePath(path)) {
      plan.unsafe.push(path);
    } else if (!after) {
      if (!mine) continue;
      if (matches(mine, before.sha)) plan.deletes.push({ path });
      else plan.kept.push(path);
    } else if (!mine) {
      if (!before && !leftOut(path)) plan.writes.push({ path, sha: after.sha, mode: after.mode });
    } else if (matches(mine, after.sha)) {
      continue;
    } else if (before && matches(mine, before.sha)) {
      plan.writes.push({ path, sha: after.sha, mode: after.mode, crlf: mine.sha !== before.sha });
    } else {
      plan.both.push({ path, before, after });
    }
  }
  return plan;
}

// Downloads what the outline needs and works out the bytes of every file.
export async function planUpdate({ repo, copy, plan, tree, ref, side }) {
  const full = { writes: [], deletes: plan.deletes, kept: [...plan.kept], conflicts: [], unsafe: plan.unsafe };
  const contents = await repo.read([
    ...plan.writes.map(({ sha }) => sha),
    ...plan.both.flatMap(({ before, after }) => [before?.sha, after.sha].filter(Boolean)),
  ]);
  for (const { path, sha, mode, crlf } of plan.writes) {
    const bytes = contents.get(sha);
    full.writes.push({ path, mode, bytes: crlf && isText(bytes) ? toCrlf(bytes) : bytes });
  }
  for (const { path, before, after } of plan.both) {
    const raw = readFileSync(join(copy.dir, path));
    const crlf = isText(raw) && raw.includes('\r\n');
    const mine = crlf ? Buffer.from(raw.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : raw;
    const [old, latest] = [before ? contents.get(before.sha) : null, contents.get(after.sha)];
    const fromGh = old && path === 'SKILL.md' ? await mergeGhSkill(mine, old, latest, tree, ref, side) : null;
    let merged = fromGh?.bytes ?? (old && await mergeText(mine, old, latest, side));
    // Pictures, and files you both added, cannot be mixed line by line.
    if (side) merged ??= side === 'ours' ? mine : latest;
    if (!merged) {
      full.conflicts.push(path);
      continue;
    }
    if (!merged.equals(mine)) full.writes.push({ path, mode: after.mode, bytes: crlf ? toCrlf(merged) : merged });
    if (fromGh ? fromGh.edited : !merged.equals(latest)) full.kept.push(path);
  }
  return full;
}
