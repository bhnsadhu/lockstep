import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { remoteRefs } from './git.mjs';
import { tell } from './notices.mjs';
import { lockstepHome } from './paths.mjs';
import { check } from './run.mjs';
import { loadState, saveState, withLock } from './state.mjs';

const DAY = 24 * 60 * 60_000;
const REMIND = 4 * DAY;
const SETTLE = 5000;
const OWN_REPO = 'https://github.com/bhnsadhu/lockstep';

export const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const number = text => text.split('.').reduce((sum, part) => sum * 1000 + Number(part), 0);

// Lockstep updates are code, so by its own rule they wait for you.
async function newerLockstep(state) {
  if (Date.now() - (state.self?.checked ?? 0) < DAY) return null;
  const tags = [...(await remoteRefs(OWN_REPO, ['refs/tags/v*'])).keys()]
    .flatMap(name => /^refs\/tags\/v(\d+\.\d+\.\d+)$/.exec(name)?.[1] ?? []).sort((a, b) => number(b) - number(a));
  const told = state.self?.told;
  state.self = { checked: Date.now(), told };
  if (!tags.length || number(tags[0]) <= number(version) || tags[0] === told) return null;
  state.self.told = tags[0];
  return { kind: 'self', name: 'lockstep', version: tags[0] };
}

// Something that waits is mentioned when it starts waiting. A busy repo adds
// to it daily, so after that it comes up again only every few days.
export function newsFrom(results, state, now = Date.now()) {
  const news = [];
  for (const { name, status, copy, behind, kept, log = [], reasons, conflicts, into } of results) {
    if (status === 'updated') {
      news.push({ kind: 'updated', name, behind, kept, log: log.slice(0, 3).map(({ title }) => title) });
    } else if (['held', 'conflict', 'retired'].includes(status)) {
      const record = state.copies[copy.dir];
      if (!record) continue;
      const { told } = record;
      const version = status === 'retired' ? into : record.tree;
      if (told?.status === status && (told.version === version || now - told.at < REMIND)) continue;
      record.told = { status, version, at: now };
      news.push({ kind: status, name, reasons, conflicts, into });
    }
  }
  return news;
}

export async function inBackground({ user = homedir(), home = lockstepHome(user) } = {}) {
  return withLock(home, async () => {
    const results = await check({ user, home, apply: true });
    const state = loadState(home);
    const news = newsFrom(results, state);
    try {
      const self = await newerLockstep(state);
      if (self) news.push(self);
    } catch {
      // Offline. Tomorrow will do.
    }
    saveState(home, state);
    // Claude Code keeps skills in memory and takes up to four seconds to notice
    // that a file changed. Telling the agent to load a skill again before that
    // would hand it the old text.
    if (news.some(({ kind }) => kind === 'updated')) await new Promise(resolve => setTimeout(resolve, SETTLE));
    tell(home, news);
    return results;
  });
}
