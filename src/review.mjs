import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { git, repoLabel } from './git.mjs';
import { check } from './run.mjs';
import { loadState, saveState } from './state.mjs';
import { ago, bold, cyan, dim, green, red, say, table, yellow } from './screen.mjs';
import { clean, plural, short } from './text.mjs';

const compareUrl = ({ source, from, tip }) =>
  (/^https:\/\/github\.com\//.test(source.url) && from ? `${source.url}/compare/${from.slice(0, 12)}...${tip.slice(0, 12)}` : source.url);

// The change as a diff. Names and contents come from someone else's repo, so
// everything is cleaned before it can reach the terminal.
async function diffOf({ copy, plan }) {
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
    const [{ text: patch }, { text: counts }] = await Promise.all([run([]), run(['--numstat'])]);
    const files = counts.trim().split('\n').filter(Boolean).map(line => {
      const [plus, minus, ...path] = line.split('\t');
      return { path: clean(path.join('\t')).replace(/\{?(?:a|b|\/dev\/null) => (?:a|b|\/dev\/null)\}?\//, '').replace(/^[ab]\//, ''), plus, minus };
    });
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
  if (!shown || shown.error) say(text);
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
    say(table(files.slice(0, 12).map(({ path, plus, minus }) => [
      { text: short(path, 60) }, { text: plus === '-' ? 'binary' : `+${plus} -${minus}`, color: dim },
    ])));
    if (files.length > 12) say(dim(`  and ${plural(files.length - 12, 'more file')}`));
  }
  say();
}

// Walks through everything that waits. Only a person at a keyboard gets here.
export async function reviewAll({ user, home, waiting }) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const totals = { applied: 0, skipped: 0 };
  try {
    for (const result of waiting) {
      const { patch, files } = await diffOf(result);
      await show(result, files);
      const repo = repoLabel(result.source.url);
      const choices = result.conflicts?.length
        ? { d: 'diff', m: 'keep my lines, take the rest', t: 'take the author\'s lines, keep my other edits', s: 'skip this version', l: 'later' }
        : { d: 'diff', a: 'apply', t: `apply, and stop asking about ${repo}`, s: 'skip this version', l: 'later' };
      say(Object.entries(choices).map(([key, label]) => `  ${bold(key)}  ${label}`).join('\n'));
      for (;;) {
        const answer = (await input.question('\n  > ')).trim().toLowerCase()[0] ?? '';
        if (!(answer in choices)) continue;
        if (answer === 'd') {
          page(patch ? colored(patch) : dim('  Every changed file is one you both edited. Choose a side to see the result in lockstep log.'));
          continue;
        }
        if (answer === 'l') break;
        const { dir } = result.copy;
        const state = loadState(home);
        if (answer === 's') {
          state.copies[dir].skip = result.tree;
          state.copies[dir].status = 'skipped';
          saveState(home, state);
          totals.skipped += 1;
          say(dim('  Skipped. The next version will ask again.'));
          break;
        }
        const conflict = Boolean(result.conflicts?.length);
        if (!conflict && answer === 't') {
          state.trusted = [...new Set([...state.trusted, result.source.url])];
          saveState(home, state);
        }
        const side = conflict ? new Map([[dir, answer === 'm' ? 'ours' : 'theirs']]) : new Map();
        const [after] = await check({ user, home, apply: true, only: new Set([dir]), approved: new Map([[dir, result.tree]]), side });
        if (after?.status === 'updated') {
          totals.applied += 1;
          say(green(`  Updated ${after.name}. Changed your mind? lockstep undo ${after.name}`));
        } else if (after?.status === 'error') {
          say(red(`  ${after.error}`));
        } else {
          say(yellow('  A newer version arrived while you were reading. Run the review again to see it.'));
        }
        break;
      }
    }
  } finally {
    input.close();
  }
  return totals;
}
