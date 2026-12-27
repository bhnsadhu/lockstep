#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { undo, updatesMade } from './apply.mjs';
import { version } from './background.mjs';
import { rewind } from './clone.mjs';
import { repoLabel, repoUrl } from './git.mjs';
import { NPX, commandName, hookedTools, turnOff, turnOn } from './install.mjs';
import { lockstepHome } from './paths.mjs';
import { check } from './run.mjs';
import { ago, bold, dim, green, overview, progress, red, say, table, updates, waitingTable, waits, yellow } from './screen.mjs';
import { loadState, markChecked, saveState, withLock } from './state.mjs';
import { names, plural, short } from './text.mjs';

const user = homedir();
const home = lockstepHome(user);
const atKeyboard = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CLAUDECODE;

class Problem extends Error {}

const HELP = `
  ${bold('lockstep')} keeps your agent's skills in step with the repos they came from.

  lockstep                      see how far behind each skill is (changes nothing)
  lockstep on                   keep skills updated from now on
  lockstep off                  stop

  lockstep update [skill]       update now
  lockstep review               look at the updates that wait for you
  lockstep log [skill]          what changed and when
  lockstep undo [skill]         put a skill back the way it was

  lockstep pin <skill>          leave a skill alone (unpin to follow it again)
  lockstep trust <owner/repo>   let a repo's updates through without asking (untrust)
  lockstep follow <skill> <owner/repo>   say where a skill came from

  Add --json to the first command for scripts.
`;

// Waits for a check that is already running instead of racing it.
async function exclusively(work) {
  const { busy, result } = await withLock(home, work, { wait: 90_000 });
  if (busy) throw new Problem('Another check has been running for a while. Try again in a minute.');
  return result;
}

async function look(options) {
  const line = progress('Checking your skills');
  try {
    return await exclusively(() => {
      markChecked(home);
      return check({ user, home, onResult: line.step, ...options });
    });
  } finally {
    line.done();
  }
}

function copiesNamed(results, name) {
  const found = results.filter(({ copy }) => copy.name === name);
  if (!found.length) throw new Problem(`No skill called ${short(name, 40)} here. Run ${commandName(home)} to see their names.`);
  return found;
}

const summaryOf = ({ name, status, behind, source, copy, reasons, conflicts, into, error }) => ({
  name, status, behind, repo: source?.url, folder: source?.folder, places: copy.places,
  reasons: reasons?.map(({ detail }) => detail), conflicts, into, error,
});

async function showOverview({ json }) {
  const results = await look();
  if (json) return say(JSON.stringify(results.map(summaryOf), null, 2));
  say(overview(results));
  const hooked = hookedTools(user, home);
  const command = commandName(home);
  if (!hooked.length) {
    say(`  Nothing was changed. To keep them updated from now on:\n\n    ${bold(`${NPX} on`)}\n`);
  } else {
    if (waits(results).length) say(`  Look at what is waiting:  ${bold(`${command} review`)}`);
    if (results.some(({ status }) => status === 'behind')) say(`  Update the rest now:      ${bold(`${command} update`)}`);
    say(dim(`  On for ${names(hooked.map(({ name }) => name))}.\n`));
  }
}

function showWaiting(results, command) {
  const waiting = waits(results);
  if (!waiting.length) return;
  say(`\n  ${yellow(bold(`${plural(waiting.length, 'update')} ${waiting.length === 1 ? 'waits' : 'wait'} for you`))}\n${waitingTable(waiting)}`);
  say(`\n  Look at ${waiting.length === 1 ? 'it' : 'them'} with:  ${bold(`${command} review`)}`);
}

async function update(name) {
  const results = await look({ apply: true });
  if (name) copiesNamed(results, name);
  const shown = name ? results.filter(result => result.name === name) : results;
  say(updates(shown) || '\n  Nothing else to update right now.');
  showWaiting(shown, commandName(home));
  const failed = shown.filter(({ status }) => status === 'error');
  if (failed.length) say(red(`\n  Could not check ${names(failed.map(result => result.name), 6)}: ${failed[0].error}`));
  say();
  return shown;
}

async function on() {
  const { tools, command } = turnOn({ user, home });
  if (!tools.length) {
    say(`\n  ${yellow('Neither Claude Code nor Codex keeps its settings on this computer, so there is no session to hook into.')}`);
    say(`  You can still update by hand:  ${bold(`${command} update`)}\n`);
    return;
  }
  say(`\n  ${green('Lockstep is on')} for ${names(tools.map(({ name }) => name))}. It checks when a session starts and keeps an eye out while you work.`);
  if (tools.some(({ id, added }) => id === 'codex' && added)) say(dim('  Codex asks about new hooks once. Type /hooks there and trust the two from Lockstep.'));
  const shown = await update();
  if (shown.some(({ status }) => status === 'updated')) say(dim(`  Any of these can go back:  ${command} undo <skill>\n`));
}

function off() {
  const removed = turnOff({ user, home });
  say(removed.length
    ? `\n  Lockstep is off. Your skills stay exactly as they are.\n  ${dim(`Older versions are still in ${home}. Delete that folder to remove every trace.`)}\n`
    : '\n  Lockstep was not on.\n');
}

async function review() {
  const results = await look({ full: true });
  const waiting = results.filter(({ status }) => status === 'held' || status === 'conflict');
  if (!waiting.length) return say('\n  Nothing is waiting for you.\n');
  if (!atKeyboard) {
    showWaiting(results, commandName(home));
    say('\n  These need a person. Open a terminal and run that command there.\n');
    return;
  }
  const { reviewAll } = await import('./review.mjs');
  const { applied, skipped } = await exclusively(() => reviewAll({ user, home, waiting }));
  say(dim(`\n  ${applied} applied, ${skipped} skipped, ${waiting.length - applied - skipped} left for later.\n`));
}

function log(name) {
  const made = updatesMade(home).filter(entry => !name || entry.name === name).slice(0, 25);
  if (!made.length) return say(`\n  No updates${name ? ` of ${short(name, 40)}` : ''} yet.\n`);
  say(`\n${table(made.map(entry => [
    { text: ago(entry.at), color: dim },
    { text: short(entry.name, 32), color: bold },
    { text: entry.log.length ? plural(entry.log.length, 'change') : 'new version', color: entry.undone ? dim : green },
    { text: [entry.undone ? 'put back' : '', entry.kept.length ? 'your edits kept' : '', ...entry.log.slice(0, 2).map(({ title }) => title)].filter(Boolean).join(' · ') },
  ]))}\n`);
}

function setPin(state, dir, name, pinned) {
  state.copies[dir] = { ...(state.copies[dir] ?? { name }), pinned: pinned || undefined, seen: undefined };
}

async function putBack(name) {
  const [made] = updatesMade(home).filter(entry => !entry.undone && (!name || entry.name === name));
  const entries = made?.entries.filter(({ dir }) => existsSync(dir)) ?? [];
  if (!entries.length) throw new Problem(name ? `There is no update of ${short(name, 40)} to undo.` : 'There is no update to undo.');
  const left = await exclusively(async () => {
    const state = loadState(home);
    const edited = [];
    for (const entry of entries) {
      if (entry.clone) await rewind(entry);
      edited.push(...undo(home, entry));
      const record = state.copies[entry.dir];
      if (record) record.base = entry.from;
      setPin(state, entry.dir, entry.name, true);
    }
    saveState(home, state);
    return [...new Set(edited)];
  });
  say(`\n  ${green(`${made.name} is back the way it was`)} before the update ${ago(made.at)}.`);
  if (left.length) say(yellow(`  You edited ${names(left.map(path => short(path, 40)))} since, so ${left.length === 1 ? 'that file was' : 'those files were'} left alone.`));
  say(dim(`  It stays like this. To follow its author again:  ${commandName(home)} unpin ${made.name}\n`));
}

async function pin(name, pinned) {
  if (!name) throw new Problem(`Which skill? For example: ${commandName(home)} ${pinned ? 'pin' : 'unpin'} apple-design`);
  const { findSkills } = await import('./skills.mjs');
  const { skillRoots } = await import('./paths.mjs');
  const found = copiesNamed(findSkills(skillRoots(user)).map(copy => ({ copy })), name);
  await exclusively(() => {
    const state = loadState(home);
    for (const { copy } of found) setPin(state, copy.dir, copy.name, pinned);
    saveState(home, state);
  });
  say(pinned ? `\n  ${bold(name)} is pinned. Lockstep leaves it alone until you unpin it.\n` : `\n  Following ${bold(name)} again.\n`);
}

async function trust(value, trusted) {
  const url = repoUrl(value);
  if (!url) throw new Problem(`Which repo? For example: ${commandName(home)} ${trusted ? 'trust' : 'untrust'} emilkowalski/skills`);
  if (trusted && !atKeyboard) throw new Problem('Trusting a repo lets its code update without asking, so a person has to do it. Run this in a terminal.');
  await exclusively(() => {
    const state = loadState(home);
    state.trusted = state.trusted.filter(item => item !== url);
    if (trusted) state.trusted.push(url);
    for (const record of Object.values(state.copies)) if (record.source?.url === url) record.seen = undefined;
    saveState(home, state);
  });
  say(trusted
    ? `\n  Updates from ${bold(repoLabel(url))} now go through without asking.\n  ${dim(`Hidden characters still stop one. Change your mind:  ${commandName(home)} untrust ${repoLabel(url)}`)}\n`
    : `\n  Updates from ${bold(repoLabel(url))} that change more than words will wait for you again.\n`);
}

async function follow(name, repo) {
  const url = repo && repoUrl(repo);
  if (!name || !url) throw new Problem(`Say which skill and which repo. For example: ${commandName(home)} follow apple-design emilkowalski/skills`);
  const { findSkills } = await import('./skills.mjs');
  const { skillRoots } = await import('./paths.mjs');
  const found = copiesNamed(findSkills(skillRoots(user)).map(copy => ({ copy })), name);
  const only = new Set(found.map(({ copy }) => copy.dir));
  const results = await exclusively(() => {
    const state = loadState(home);
    for (const dir of only) state.copies[dir] = { name, source: { url, how: 'you' } };
    saveState(home, state);
    return check({ user, home, only });
  });
  for (const result of results) {
    if (result.status === 'error') throw new Problem(`${repoLabel(url)} could not be read: ${result.error}`);
    if (result.source?.url !== url) throw new Problem(`Nothing in ${repoLabel(url)} looks like your ${name}, now or in its history.`);
  }
  say(overview(results));
}

async function main([command = '', ...rest]) {
  const args = rest.filter(arg => !arg.startsWith('-'));
  const json = [command, ...rest].includes('--json');
  switch (command.startsWith('-') && command !== '--help' && command !== '--version' ? '' : command) {
    case '': case 'status': case 'check': return showOverview({ json });
    case 'on': return on();
    case 'off': return off();
    case 'update': return update(args[0]);
    case 'review': return review();
    case 'log': return log(args[0]);
    case 'undo': return putBack(args[0]);
    case 'pin': return pin(args[0], true);
    case 'unpin': return pin(args[0], false);
    case 'trust': return trust(args[0], true);
    case 'untrust': return trust(args[0], false);
    case 'follow': return follow(args[0], args[1]);
    case '--version': case 'version': return say(version);
    case '--help': case 'help': return say(HELP);
    default: throw new Problem(`There is no "${short(command, 30)}" command. Run ${commandName(home)} --help to see them all.`);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (process.env.LOCKSTEP_DEBUG) throw error;
  process.stderr.write(`\n  ${red(error instanceof Problem ? error.message : `Something went wrong: ${short(error.message, 200)}`)}\n\n`);
  process.exitCode = 1;
}
