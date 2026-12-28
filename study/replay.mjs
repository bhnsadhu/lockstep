// Replays real updates through the review gate.
//
//   node study/replay.mjs [repos] [days]
//
// Takes the most-installed skill from each of the most popular repos on
// skills.sh, walks its git history, and asks what Lockstep would have done
// with every update in the window. One skill per repo keeps a single large
// collection from deciding the result. Writes study/results.json.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { review } from '../src/gate.mjs';
import { Repo, remoteTip, repoUrl } from '../src/git.mjs';
import { frontmatter } from '../src/trace.mjs';

const wanted = Number(process.argv[2] ?? 100);
const days = Number(process.argv[3] ?? 90);
const cache = process.env.STUDY_CACHE ?? join(tmpdir(), 'lockstep-study');
const now = Date.now() / 1000;
const since = now - days * 86_400;

async function popular(count) {
  const found = new Map();
  for (let page = 0; found.size < count && page < 20; page += 1) {
    const response = await fetch(`https://skills.sh/api/skills/all-time/${page}`);
    if (!response.ok) throw new Error(`skills.sh answered ${response.status}`);
    const { skills } = await response.json();
    if (!skills?.length) break;
    for (const skill of skills) {
      // Skills served from a website have no git history to replay.
      if (/^[\w.-]+\/[\w.-]+$/.test(skill.source) && !found.has(skill.source)) found.set(skill.source, skill);
    }
  }
  return [...found.values()].slice(0, count);
}

async function pool(items, size, work) {
  const queue = [...items.entries()];
  const results = [];
  await Promise.all(Array.from({ length: size }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results[next[0]] = await work(next[1]);
  }));
  return results;
}

// The folder of a skill today, found by the name in its SKILL.md.
async function folderNamed(repo, commit, name) {
  const found = [];
  for (const [path, { sha }] of await repo.files(`${commit}^{tree}`)) {
    if (posix.basename(path) === 'SKILL.md') found.push({ folder: path === 'SKILL.md' ? '' : posix.dirname(path), sha });
  }
  const contents = await repo.read(found.map(({ sha }) => sha));
  const named = found.filter(({ folder, sha }) => posix.basename(folder) === name ||
    /^name:[ \t]*['"]?([^'"\r\n]+?)['"]?[ \t]*$/m.exec(frontmatter(contents.get(sha).toString()))?.[1] === name);
  // Repos often ship one skill in several tool folders. Follow the shortest.
  return named.sort((a, b) => a.folder.length - b.folder.length)[0]?.folder;
}

async function replay({ source, skillId, installs }) {
  const row = { source, skill: skillId, installs };
  try {
    const repo = new Repo(repoUrl(source), cache);
    const commit = await repo.fetch(await remoteTip(repo.url));
    if (repo.shallow) return { ...row, error: 'history too large to download in a minute' };
    const folder = await folderNamed(repo, commit, skillId);
    if (folder === undefined) return { ...row, missing: true };
    const files = new Map([...await repo.files(await repo.treeAt(commit, folder))].map(([path, { sha }]) => [path, sha]));
    const updates = [];
    for (const change of await repo.changes(commit, folder)) {
      if (change.time < since) break;
      const after = new Map(files);
      for (const { path, before } of change.files) before ? files.set(path, before) : files.delete(path);
      if (files.has('SKILL.md')) updates.push({ time: change.time, before: new Map(files), after });
    }
    const text = path => /\.(md|mdx|txt|json|ya?ml)$/i.test(path);
    const changed = ({ before, after }) => [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path));
    const contents = await repo.read(updates.flatMap(update => [
      ...[...update.after].filter(([path]) => text(path)).map(([, sha]) => sha),
      ...changed(update).flatMap(path => [update.before.get(path), update.after.get(path)].filter(Boolean)),
    ]));
    const results = updates.map(update => {
      const pick = version => new Map(changed(update).filter(path => version.has(path)).map(path => [path, contents.get(version.get(path))]));
      const same = [...update.after].filter(([path, sha]) => update.before.get(path) === sha && text(path)).map(([, sha]) => contents.get(sha));
      return { time: update.time, reasons: review({ before: pick(update.before), after: pick(update.after), same }) };
    });
    const rules = {};
    for (const { reasons } of results) for (const rule of new Set(reasons.map(reason => reason.rule))) rules[rule] = (rules[rule] ?? 0) + 1;
    return {
      ...row, updates: results.length,
      last30: results.filter(({ time }) => time > now - 30 * 86_400).length,
      held: results.filter(({ reasons }) => reasons.length).length, rules,
      ...(process.env.STUDY_EXAMPLES && { examples: results.flatMap(({ reasons }) => reasons.map(({ detail }) => detail)) }),
    };
  } catch (error) {
    return { ...row, error: error.message.slice(0, 120) };
  }
}

const rows = (await pool(await popular(wanted), 12, replay)).sort((a, b) => b.installs - a.installs);

const replayed = rows.filter(({ updates }) => updates !== undefined);
const sum = key => replayed.reduce((total, row) => total + row[key], 0);
const rules = {};
for (const row of replayed) for (const [rule, count] of Object.entries(row.rules)) rules[rule] = (rules[rule] ?? 0) + count;
const summary = {
  date: new Date().toISOString().slice(0, 10), days,
  skills: replayed.length,
  changedInWindow: replayed.filter(({ updates }) => updates).length,
  changedIn30Days: replayed.filter(({ last30 }) => last30).length,
  updates: sum('updates'), held: sum('held'), appliedByItself: sum('updates') - sum('held'),
  neverHeld: replayed.filter(({ updates, held }) => updates && !held).length,
  rules, missing: rows.filter(({ missing }) => missing).length, failed: rows.filter(({ error }) => error).length,
};
writeFileSync(fileURLToPath(new URL('./results.json', import.meta.url)), JSON.stringify({ summary, rows }, null, 1) + '\n');
console.log(summary);
