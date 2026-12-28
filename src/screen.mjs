import { repoLabel } from './git.mjs';
import { names, plural, short } from './text.mjs';
import { why } from './words.mjs';

const { env, stdout } = process;
const colorful = env.FORCE_COLOR ? env.FORCE_COLOR !== '0' : Boolean(stdout.isTTY) && !env.NO_COLOR && env.TERM !== 'dumb';
const paint = code => text => (colorful ? `\x1b[${code}m${text}\x1b[0m` : String(text));

export const bold = paint('1');
export const dim = paint('2');
export const green = paint('32');
export const yellow = paint('33');
export const red = paint('31');
export const cyan = paint('36');

const PAINTED = /\x1b\[[0-9;]*m/g;
const seen = text => text.replace(PAINTED, '').length;

// Breaks lines that are wider than the window between words, and keeps them
// lined up. A part set off by two spaces, such as a command, moves down whole.
export function fold(text, room) {
  if (!(room >= 40)) return text;
  return text.split('\n').map(line => {
    if (seen(line) <= room) return line;
    const [start] = /^(?:\x1b\[[0-9;]*m| )*(?:·(?:\x1b\[[0-9;]*m)* )?/.exec(line);
    const indent = ' '.repeat(seen(start));
    const lines = [start];
    let used = seen(start);
    for (const [, gap, part] of line.slice(start.length).matchAll(/( {2,}|^)((?:(?! {2}).)+)/g)) {
      for (const [i, word] of (seen(part) <= room - indent.length ? [part] : part.split(' ')).entries()) {
        const space = i ? ' ' : gap;
        if (used > indent.length && used + space.length + seen(word) > room) {
          lines.push(indent + word);
          used = indent.length + seen(word);
        } else {
          lines[lines.length - 1] += space + word;
          used += space.length + seen(word);
        }
      }
    }
    return lines.join('\n');
  }).join('\n');
}

export const say = (text = '') => stdout.write(`${stdout.isTTY ? fold(String(text), stdout.columns) : text}\n`);
const width = () => Math.max(60, Math.min(stdout.columns || 100, 120));

// Columns as wide as their content, with the last one cut to fit the window.
export function table(rows, indent = 2) {
  const widths = [];
  for (const row of rows) row.slice(0, -1).forEach(({ text }, i) => { widths[i] = Math.max(widths[i] ?? 0, text.length); });
  return rows.map(row => {
    let line = ' '.repeat(indent);
    row.forEach(({ text, color = value => value }, i) => {
      const last = i === row.length - 1;
      const room = last ? Math.max(20, width() - indent - widths.reduce((sum, size) => sum + size + 2, 0)) : widths[i];
      const cell = last ? short(text, room) : text;
      line += color(cell) + (last ? '' : ' '.repeat(widths[i] - text.length + 2));
    });
    return line.trimEnd();
  }).join('\n');
}

// One quiet line that counts up while the network is busy.
export function progress(label) {
  if (!stdout.isTTY) return { step() {}, done() {} };
  let count = 0;
  const draw = total => stdout.write(`\r\x1b[2K  ${dim(`${label}${total ? ` ${count} of ${total}` : ''}`)}`);
  draw();
  return {
    step(_, total) { count += 1; draw(total); },
    done() { stdout.write('\r\x1b[2K'); },
  };
}

const byBehind = (a, b) => (b.behind ?? 0) - (a.behind ?? 0) || (a.name < b.name ? -1 : 1);
const nameCell = ({ name }) => ({ text: short(name, 32), color: bold });
const edits = kept => (kept?.length ? `your edits stay in ${names(kept.map(path => short(path, 30)), 2)}` : '');

// One line for a skill that is installed in several tools at once.
function distinct(results) {
  const seen = new Map();
  for (const result of results) {
    const key = JSON.stringify([result.name, result.source?.url, result.status, result.behind]);
    if (!seen.has(key)) seen.set(key, result);
  }
  return [...seen.values()].sort(byBehind);
}

export const waits = results => distinct(results.filter(({ status }) => status === 'held' || status === 'conflict'));
export const waitingTable = results => table(results.map(result => [
  nameCell(result), { text: result.behind ? `${result.behind} behind` : 'behind', color: yellow }, { text: why(result) },
]), 4);

export function overview(results) {
  if (!results.length) return '\n  No skills found in the usual folders, such as ~/.claude/skills.\n  Install one and run this again.\n';
  const all = distinct(results);
  const of = (...kinds) => all.filter(({ status }) => kinds.includes(status));
  const [ready, waiting, retired, current] = [of('behind'), waits(results), of('retired'), of('current', 'updated')];
  const late = ready.length + waiting.length + of('skipped').length;
  const followed = late + retired.length + current.length;
  const lines = [''];
  if (followed) {
    lines.push(`  ${bold(late ? `${late} of your ${plural(followed, 'skill')} from git ${late === 1 ? 'is' : 'are'} behind`
      : `${followed === 1 ? 'Your skill from git is' : `All ${followed} of your skills from git are`} up to date`)}`, '');
  }
  if (ready.length) {
    lines.push(`  ${green('Can update by themselves')}`, table(ready.map(result => [
      nameCell(result), { text: result.behind ? `${result.behind} behind` : 'behind', color: yellow },
      { text: [repoLabel(result.source.url), edits(result.kept)].filter(Boolean).join(' · '), color: dim },
    ]), 4), '');
  }
  if (waiting.length) lines.push(`  ${yellow('Waiting for you')}`, waitingTable(waiting), '');
  if (retired.length) {
    lines.push(`  ${dim('Retired by their authors, and still working')}`, table(retired.map(result => [
      nameCell(result), { text: result.into ? `now part of ${result.into}` : 'removed from its repo', color: dim },
    ]), 4), '');
  }
  const list = (label, items) => {
    if (items.length) lines.push(`  ${dim(`${label}: ${names(items.map(({ name }) => short(name, 32)), 10)}`)}`);
  };
  list('Up to date', late || retired.length ? current : []);
  list('You skipped this version', of('skipped'));
  list('Pinned', of('pinned'));
  list('Yours, linked from a repo you work in', of('linked'));
  list('No source found, so left alone', of('unknown'));
  const failed = new Map();
  for (const { name, error } of of('error')) failed.set(error, [...(failed.get(error) ?? []), name]);
  for (const [error, items] of failed) lines.push(`  ${red(`Could not check ${names(items, 6)}`)}${dim(`: ${error}`)}`);
  if (lines.at(-1) !== '') lines.push('');
  return lines.join('\n');
}

export function updates(results) {
  const updated = distinct(results.filter(({ status }) => status === 'updated'));
  if (!updated.length) return '';
  const rows = updated.map(result => [
    nameCell(result),
    { text: result.behind ? plural(result.behind, 'change') : 'newest version', color: green },
    { text: [edits(result.kept), ...(result.log ?? []).slice(0, 2).map(({ title }) => title)].filter(Boolean).join(' · ') },
  ]);
  return `\n  ${green(bold(`Updated ${plural(updated.length, 'skill')}`))}\n${table(rows, 4)}`;
}

export function ago(time, now = Date.now()) {
  const days = Math.floor((now - time) / 86_400_000);
  if (days < 1) return 'today';
  if (days < 45) return days === 1 ? 'yesterday' : `${days} days ago`;
  return days < 700 ? `${Math.round(days / 30)} months ago` : `${Math.round(days / 365)} years ago`;
}
