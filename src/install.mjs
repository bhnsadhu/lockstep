import {
  accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { claudeDir, codexDir, lockstepHome } from './paths.mjs';
import { writeAtomic } from './state.mjs';

export const NPX = 'npx github:bhnsadhu/lockstep';
const EVENTS = ['SessionStart', 'UserPromptSubmit'];
const OURS = /[\\/]app[\\/]src[\\/](hook|cli)\.mjs\b/;

const TOOLS = [
  { id: 'claude', name: 'Claude Code', dir: claudeDir, file: 'settings.json' },
  { id: 'codex', name: 'Codex', dir: codexDir, file: 'hooks.json' },
];

const windows = process.platform === 'win32';
const quoted = text => `'${text.replaceAll("'", "'\\''")}'`;

// Homebrew and nvm move node when they upgrade it, so the hook falls back to
// whichever node is on the PATH. If Lockstep's folder is gone it does nothing.
// Windows gets the plainest line there is: Codex may hand it to PowerShell or
// to cmd, and a quoted program name only runs in one of them.
function hookEntry(tool, home) {
  const script = join(home, 'app', 'src', 'hook.mjs');
  if (windows && tool === 'claude') return { type: 'command', command: 'node', args: [script, tool], timeout: 10 };
  const command = `[ ! -f ${quoted(script)} ] || "$(command -v ${quoted(process.execPath)} || command -v node || echo true)" ${quoted(script)} ${tool} || true`;
  return { type: 'command', command, ...(windows && { commandWindows: `node "${script}" ${tool}` }), timeout: 10 };
}

const isOurs = home => entry => {
  const text = [entry?.command, entry?.commandWindows, ...(Array.isArray(entry?.args) ? entry.args : [])].join(' ');
  return OURS.test(text) && (text.includes(join(home, 'app')) || /[\\/]\.lockstep[\\/]/.test(text));
};

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function readSettings(path, name) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  let settings;
  try {
    settings = JSON.parse(raw.replace(/^\ufeff/, '') || '{}');
  } catch {
    settings = null;
  }
  const { hooks } = settings ?? {};
  const usable = isObject(settings) && (hooks === undefined || isObject(hooks)) &&
    EVENTS.every(event => hooks?.[event] === undefined || Array.isArray(hooks[event]));
  if (!usable) throw new Error(`${name} has a settings file Lockstep cannot read, so it was left alone: ${path}`);
  return settings;
}

// Adds or removes Lockstep's two entries and touches nothing else in the file.
function setHooks(tool, user, home, wanted) {
  const path = join(tool.dir(user), tool.file);
  const settings = readSettings(path, tool.name);
  const ours = isOurs(home);
  const hooks = { ...settings.hooks };
  for (const event of EVENTS) {
    const groups = (hooks[event] ?? []).flatMap(group => {
      const rest = (group.hooks ?? []).filter(entry => !ours(entry));
      return rest.length === (group.hooks ?? []).length ? [group] : rest.length ? [{ ...group, hooks: rest }] : [];
    });
    if (wanted) groups.push({ hooks: [hookEntry(tool.id, home)] });
    if (groups.length) hooks[event] = groups;
    else delete hooks[event];
  }
  if (isDeepStrictEqual(hooks, settings.hooks ?? {})) return false;
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  // Dotfiles are often links. Write to the file behind the link.
  const target = existsSync(path) ? realpathSync(path) : path;
  writeAtomic(target, JSON.stringify(next, null, 2) + '\n', existsSync(target) ? statSync(target).mode & 0o777 : 0o600);
  return true;
}

export function toolsHere(user = homedir()) {
  return TOOLS.filter(tool => existsSync(tool.dir(user)));
}

export function hookedTools(user = homedir(), home = lockstepHome(user)) {
  const ours = isOurs(home);
  return toolsHere(user).filter(tool => {
    try {
      const { hooks = {} } = readSettings(join(tool.dir(user), tool.file), tool.name);
      return EVENTS.every(event => hooks[event]?.some(group => group.hooks?.some(ours)));
    } catch {
      return false;
    }
  });
}

// npx deletes what it downloads, so the hooks run from a copy of their own.
function copyApp(home) {
  const from = fileURLToPath(new URL('..', import.meta.url));
  const to = join(home, 'app');
  if (resolve(from) === resolve(to)) return;
  mkdirSync(join(to, 'src'), { recursive: true, mode: 0o700 });
  const files = readdirSync(join(from, 'src')).filter(name => name.endsWith('.mjs'));
  for (const name of files) writeAtomic(join(to, 'src', name), readFileSync(join(from, 'src', name)), 0o644);
  writeAtomic(join(to, 'package.json'), readFileSync(join(from, 'package.json')), 0o644);
  for (const name of readdirSync(join(to, 'src'))) if (!files.includes(name)) rmSync(join(to, 'src', name), { force: true });
}

const shimPath = user => join(user, '.local', 'bin', windows ? 'lockstep.cmd' : 'lockstep');
const isShim = path => {
  try {
    return OURS.test(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
};

// A short `lockstep` command, when there is a folder for one on the PATH.
function addCommand(user, home) {
  const path = shimPath(user);
  const folders = (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(folder => resolve(folder));
  const cli = join(home, 'app', 'src', 'cli.mjs');
  let command = NPX;
  if (folders.includes(dirname(path)) && (!existsSync(path) || isShim(path))) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      accessSync(dirname(path), constants.W_OK);
      writeFileSync(path, windows
        ? `@node "${cli}" %*\r\n`
        : `#!/bin/sh\nexec "$(command -v ${quoted(process.execPath)} || command -v node)" ${quoted(cli)} "$@"\n`);
      chmodSync(path, 0o755);
      command = 'lockstep';
    } catch {
      // Not writable. The npx form works everywhere.
    }
  }
  writeAtomic(join(home, 'command'), command);
  return command;
}

export function commandName(home) {
  try {
    return readFileSync(join(home, 'command'), 'utf8').trim() || NPX;
  } catch {
    return NPX;
  }
}

export function turnOn({ user = homedir(), home = lockstepHome(user) } = {}) {
  const tools = toolsHere(user);
  // Read every file before changing one, so a broken file stops all of it.
  for (const tool of tools) readSettings(join(tool.dir(user), tool.file), tool.name);
  copyApp(home);
  const command = addCommand(user, home);
  const changed = tools.filter(tool => setHooks(tool, user, home, true));
  return { tools: tools.map(({ id, name }) => ({ id, name, added: changed.some(tool => tool.id === id) })), command };
}

export function turnOff({ user = homedir(), home = lockstepHome(user) } = {}) {
  const removed = toolsHere(user).filter(tool => setHooks(tool, user, home, false)).map(({ name }) => name);
  if (isShim(shimPath(user))) rmSync(shimPath(user), { force: true });
  rmSync(join(home, 'app'), { recursive: true, force: true });
  rmSync(join(home, 'command'), { force: true });
  return removed;
}
