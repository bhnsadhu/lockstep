import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { canRun } from './gate.mjs';
import { git, repoLabel } from './git.mjs';
import { commandName } from './install.mjs';
import { check } from './run.mjs';
import { loadState, saveState, setTrust } from './state.mjs';
import { ago, bold, cyan, dim, green, red, say, table, yellow } from './screen.mjs';
import { clean, plural, short } from './text.mjs';

const compareUrl = ({ source, from, tip }) =>
  (/^https:\/\/github\.com\//.test(source.url) && from ? `${source.url}/compare/${from.slice(0, 12)}...${tip.slice(0, 12)}` : source.url);

// Reads `git diff --numstat -z`: two counts, then the old name and the new one.
function changedFiles(text) {
  const tokens = text.split('\0');
  const files = [];
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const [plus, minus] = tokens[i].split('\t');
    const [before, after] = [tokens[i + 1], tokens[i + 2]];
    const gone = after === '/dev/null';
    files.push({ path: (gone ? before : after).slice(2), plus, minus, gone });
  }
  return files;
}

// The change as a diff, and its files with the ones that can run on top: they
// are why it waits. Names and contents come from someone else's repo, so
// everything is cleaned before it can reach the terminal.
export async function diffOf({ copy, plan }) {
  const dir = mkdtempSync(join(tmpdir(), 'lockstep-diff-'));
  try {
    const put = (side, path, bytes) => {
      const file = join(dir, side, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
    };
    for (const side of ['a', 'b']) mkdirSync(join(dir, side));
    for (const path of [...plan.writes, ...plan.deletes].map(item => item.path)) {
      try {
        put('a', path, readFileSync(join(copy.dir, path)));
      } catch {
        // A new file has no old side.
      }
    }
    for (const { path, bytes } of plan.writes) put('b', path, bytes);
    const run = args => git(['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', ...args, 'a', 'b'], { cwd: dir, okCodes: [0, 1] });
    const [{ text: patch }, { text: counts }] = await Promise.all([run([]), run(['--numstat', '-z'])]);
    const code = new Set(plan.writes.filter(({ path, bytes }) => canRun(path, bytes)).map(({ path }) => path));
    const files = changedFiles(counts).map(file => ({ ...file, code: code.has(file.path) })).sort((a, b) => b.code - a.code);
    return { patch, files };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PAINT = [[/^(diff|index|---|\+\+\+|new file|deleted file|similarity|rename)/, dim], [/^@@/, cyan], [/^\+/, green], [/^-/, red]];
const colored = patch => patch.split('\n').map(line => {
  const text = clean(line);
  return (PAINT.find(([pattern]) => pattern.test(text))?.[1] ?? (value => value))(text);
}).join('\n');

function page(text) {
  const shown = process.platform !== 'win32' && spawnSync('less', ['-FRX'], { input: text, stdio: ['pipe', 'inherit', 'inherit'] });
  if (!shown || shown.error) process.stdout.write(`${text}\n`);
}

async function show(result, files) {
  say(`\n  ${bold(result.name)}  ${dim(`${result.behind ? plural(result.behind, 'change') : 'new version'} from ${repoLabel(result.source.url)}`)}`);
  say(`  ${dim(compareUrl(result))}\n`);
  say(`  ${yellow('It waits because it')}`);
  if (result.conflicts?.length) say(`  ${yellow('·')} changes lines you changed too: ${short(result.conflicts.join(', '), 90)}`);
  for (const { detail } of result.reasons ?? []) say(`  ${yellow('·')} ${detail}`);
  if (result.log?.length) {
    say();
    say(table(result.log.slice(0, 8).map(({ time, title }) => [{ text: ago(time * 1000), color: dim }, { text: title }])));
    if (result.log.length > 8) say(dim(`  and ${plural(result.log.length - 8, 'earlier change')}`));
  }
  if (files.length) {
    say();
    say(table(files.slice(0, 12).map(({ path, plus, minus, gone, code }) => [
      { text: short(path, 60) }, { text: gone ? 'deleted' : plus === '-' ? 'binary' : `+${plus} -${minus}`, color: dim }, { text: code ? 'code' : '', color: yellow },
    ])));
    if (files.length > 12) say(dim(`  and ${plural(files.length - 12, 'more file')}`));
  }
  say();
}

// The same update can wait in several tools. It is read and decided once.
function together(waiting) {
  const groups = new Map();
  for (const result of waiting) {
    const { name, source, tree, status, conflicts, reasons } = result;
    const key = JSON.stringify([name, source.url, tree, status, conflicts, reasons]);
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  return [...groups.values()];
}

// Walks through everything that waits. Only a person at a keyboard gets here.
export async function reviewAll({ user, home, waiting, from = process.stdin, to = process.stdout }) {
  const input = createInterface({ input: from, output: to });
  const closed = new AbortController();
  input.once('close', () => closed.abort());
  // Ctrl+C and Ctrl+D leave everything that is still waiting for later.
  const ask = () => input.question('\n  > ', { signal: closed.signal }).then(text => text.trim().toLowerCase()[0] ?? '', () => null);
  const groups = together(waiting);
  const totals = { applied: 0, skipped: 0, later: groups.length };
  const settle = kind => { totals[kind] += 1; totals.later -= 1; };
  const updated = new Set();
  const isUpdated = group => group.every(({ copy }) => updated.has(copy.dir));
  for (const group of groups) {
    if (isUpdated(group)) continue;
    const [result] = group;
    const { patch, files } = await diffOf(result);
    await show(result, files);
    const repo = repoLabel(result.source.url);
    const conflict = Boolean(result.conflicts?.length);
    const choices = conflict
      ? { d: 'diff', m: 'keep my lines, take the rest', t: 'take the author\'s lines, keep my other edits', s: 'skip this version', l: 'later' }
      : { d: 'diff', a: 'apply', t: `apply, and stop asking about ${repo}`, s: 'skip this version', l: 'later' };
    say(Object.entries(choices).map(([key, label]) => `  ${bold(key)}  ${label}`).join('\n'));
    let answer = await ask();
    while (answer !== null && (answer === 'd' || !(answer in choices))) {
      if (answer === 'd') page(patch ? colored(patch) : dim('  Every changed file is one you changed too, so there is nothing to show until you pick a side.'));
      answer = await ask();
    }
    if (answer === null) break;
    if (answer === 'l') continue;

    const dirs = group.map(({ copy }) => copy.dir);
    const state = loadState(home);
    if (answer === 's') {
      for (const dir of dirs) Object.assign(state.copies[dir], { skip: result.tree, status: 'skipped' });
      saveState(home, state);
      settle('skipped');
      say(dim('  Skipped. The next version will ask again.'));
      continue;
    }
    const only = new Set(dirs);
    if (!conflict && answer === 't') {
      const { url } = result.source;
      setTrust(state, url, true);
      saveState(home, state);
      // Trusting the repo settles its other updates on the list as well.
      for (const { source, copy } of groups.flat()) if (source.url === url) only.add(copy.dir);
    }
    const done = await check({
      user, home, apply: true, only, approved: new Map(dirs.map(dir => [dir, result.tree])),
      side: new Map(conflict ? dirs.map(dir => [dir, answer === 'm' ? 'ours' : 'theirs']) : []),
    });
    for (const { copy, status } of done) if (status === 'updated' || status === 'current') updated.add(copy.dir);
    const finished = groups.filter(other => other.some(({ copy }) => only.has(copy.dir)) && isUpdated(other));
    finished.forEach(() => settle('applied'));
    for (const name of new Set(finished.map(([{ name }]) => name))) say(green(`  Updated ${name}. Changed your mind?  ${commandName(home)} undo ${name}`));
    const failed = done.find(({ copy, status }) => status === 'error' && dirs.includes(copy.dir));
    if (failed) say(red(`  ${failed.error}`));
    else if (!isUpdated(group)) say(yellow('  A newer version arrived while you were reading. Run the review again to see it.'));
  }
  input.close();
  return totals;
}
