import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './state.mjs';

// What changed, kept until each open session has heard it once.

const KEEP = 100;
const SESSION_LIFETIME = 14 * 24 * 60 * 60_000;

function readLines(home) {
  try {
    return readFileSync(join(home, 'notices.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

const readNumber = path => {
  try {
    return Number(readFileSync(path, 'utf8')) || 0;
  } catch {
    return null;
  }
};

export function tell(home, items) {
  if (!items.length) return;
  const lines = readLines(home);
  let id = lines.at(-1)?.id ?? 0;
  for (const item of items) lines.push({ id: id += 1, at: Date.now(), ...item });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeAtomic(join(home, 'notices.jsonl'), lines.slice(-KEEP).map(line => JSON.stringify(line)).join('\n') + '\n');
}

function forgetOldSessions(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (Date.now() - statSync(path).mtimeMs > SESSION_LIFETIME) rmSync(path, { force: true });
  }
}

// A new session hears what no session has heard yet. A running one hears what
// happened since it last asked, even if another window already said so,
// because it may be holding the old text of a skill.
export function unheard(home, session, starting) {
  const lines = readLines(home);
  const latest = lines.at(-1)?.id ?? 0;
  const sessions = join(home, 'sessions');
  const mine = join(sessions, String(session).replace(/[^\w-]/g, '').slice(0, 80) || 'unknown');
  const told = readNumber(join(home, 'told')) ?? 0;
  const from = starting ? told : readNumber(mine) ?? latest;
  if (starting) {
    mkdirSync(sessions, { recursive: true, mode: 0o700 });
    forgetOldSessions(sessions);
  }
  if (starting || from !== latest) {
    mkdirSync(sessions, { recursive: true, mode: 0o700 });
    writeFileSync(mine, String(latest));
  }
  if (latest > told) writeFileSync(join(home, 'told'), String(latest));
  return lines.filter(({ id }) => id > from);
}
