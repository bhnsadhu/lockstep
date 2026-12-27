import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { install, link, newHome, skillMd, skillsLock, upstream, write } from './fixture.mjs';
import { history } from '../src/apply.mjs';
import { inBackground } from '../src/background.mjs';
import { unheard } from '../src/notices.mjs';
import { lockstepHome } from '../src/paths.mjs';
import { check } from '../src/run.mjs';
import { loadState, saveState, setTrust, withLock } from '../src/state.mjs';

const read = (dir, path = 'SKILL.md') => readFileSync(join(dir, path), 'utf8');
const run = (home, options) => check({ user: home, home: lockstepHome(home), ...options });
const only = async (home, options) => (await run(home, options))[0];
const change = (home, edit) => {
  const state = loadState(lockstepHome(home));
  edit(state);
  saveState(lockstepHome(home), state);
};

// One skill from one repo, installed at its first version.
function installed(name, files = {}) {
  const home = newHome();
  const all = { 'SKILL.md': skillMd('kit', 'One'), ...files };
  const repo = upstream(name, Object.fromEntries(Object.entries(all).map(([path, text]) => [`skills/kit/${path}`, text])));
  skillsLock(home, { kit: { repo, folder: 'skills/kit', commit: repo.git('rev-parse', 'HEAD') } });
  return { home, repo, dir: install(home, 'kit', all) };
}

test('looking changes nothing, updating does, and the second look is quiet', async () => {
  const { home, repo, dir } = installed('run/basic');
  repo.commit({ 'skills/kit/SKILL.md': skillMd('kit', 'Two') }, 'Say it better');
  const lock = () => read(home, '.agents/.skill-lock.json');
  const before = lock();
  const seen = await only(home);
  assert.equal(seen.status, 'behind');
  assert.equal(seen.behind, 1);
  assert.equal(read(dir), skillMd('kit', 'One'));
  assert.equal(lock(), before);

  const updated = await only(home, { apply: true });
  assert.equal(updated.status, 'updated');
  assert.deepEqual(updated.log.map(({ title }) => title), ['Say it better']);
  assert.equal(read(dir), skillMd('kit', 'Two'));
  const { skillFolderHash, commit } = JSON.parse(lock()).skills.kit;
  assert.deepEqual([skillFolderHash, commit], [repo.tree('skills/kit'), repo.git('rev-parse', 'HEAD')], 'other installers see the new version');
  assert.equal((await only(home, { apply: true })).status, 'current');
  assert.equal(history(lockstepHome(home)).length, 1);
});

test('code waits, and approval covers only the version that was shown', async () => {
  const { home, repo, dir } = installed('run/code', { 'run.py': 'print(1)' });
  repo.commit({ 'skills/kit/run.py': 'print(2)', 'skills/kit/SKILL.md': skillMd('kit', 'Two') });
  const held = await only(home, { apply: true });
  assert.equal(held.status, 'held');
  assert.equal(held.reasons[0].detail, 'changes code: run.py');
  assert.equal(read(dir), skillMd('kit', 'One'), 'the words wait together with the code they describe');

  repo.commit({ 'skills/kit/run.py': 'print("something else")' });
  const approved = new Map([[held.copy.dir, held.tree]]);
  assert.equal((await only(home, { apply: true, approved })).status, 'held', 'a newer push was not approved');
  const shown = await only(home, { full: true });
  assert.equal(shown.plan.writes.length, 2);
  assert.equal((await only(home, { apply: true, approved: new Map([[shown.copy.dir, shown.tree]]) })).status, 'updated');
  assert.equal(read(dir, 'run.py'), 'print("something else")');
});

test('a trusted repo may change code, but not hide characters', async () => {
  const { home, repo } = installed('run/trust', { 'run.py': 'print(1)' });
  repo.commit({ 'skills/kit/run.py': 'print(2)' });
  assert.equal((await only(home, { apply: true })).status, 'held');
  change(home, state => setTrust(state, repo.url, true));
  assert.equal((await only(home, { apply: true })).status, 'updated');
  repo.commit({ 'skills/kit/SKILL.md': skillMd('kit', 'Hello\u200b there') });
  const held = await only(home, { apply: true });
  assert.deepEqual([held.status, held.reasons.map(({ rule }) => rule)], ['held', ['hidden']]);
});

test('edits survive, clashes wait, and your choice settles them', async () => {
  const text = (top, bottom) => skillMd('kit', `${top}\n2\n3\n4\n5\n6\n${bottom}`);
  const home = newHome();
  const repo = upstream('run/edits', { 'skills/kit/SKILL.md': text('Top', 'Bottom') });
  skillsLock(home, { kit: { repo, folder: 'skills/kit' } });
  const dir = install(home, 'kit', { 'SKILL.md': text('Top', 'My bottom') });
  repo.commit({ 'skills/kit/SKILL.md': text('New top', 'Bottom') });
  const merged = await only(home, { apply: true });
  assert.deepEqual([merged.status, merged.kept], ['updated', ['SKILL.md']]);
  assert.equal(read(dir), text('New top', 'My bottom'));

  repo.commit({ 'skills/kit/SKILL.md': text('Newer top', 'Their bottom') });
  const clash = await only(home, { apply: true });
  assert.deepEqual([clash.status, clash.conflicts], ['conflict', ['SKILL.md']]);
  assert.equal(read(dir), text('New top', 'My bottom'));
  const settled = await only(home, { apply: true, side: new Map([[clash.copy.dir, 'ours']]) });
  assert.equal(settled.status, 'updated');
  assert.equal(read(dir), text('Newer top', 'My bottom'));
});

test('skills that moved are followed, and retired ones are left in place', async () => {
  const { home, repo, dir } = installed('run/moved');
  repo.git('mv', 'skills/kit', 'kit');
  repo.commit({ 'kit/SKILL.md': skillMd('kit', 'Two') }, 'Move it');
  const moved = await only(home, { apply: true });
  assert.deepEqual([moved.status, moved.source.folder], ['updated', 'kit']);
  assert.equal(JSON.parse(read(home, '.agents/.skill-lock.json')).skills.kit.skillPath, 'kit/SKILL.md');
  repo.commit({ 'kit/SKILL.md': null, 'README.md': 'Gone' });
  const gone = await only(home, { apply: true });
  assert.deepEqual([gone.status, gone.into], ['retired', null]);
  assert.ok(existsSync(join(dir, 'SKILL.md')));
});

test('a skill with no traceable source is not looked up every time', async () => {
  const home = newHome();
  const dir = install(home, 'own', { 'SKILL.md': skillMd('own', 'Mine. See https://github.com/run/nowhere') });
  await assert.doesNotReject(run(home));
  const [first] = await run(home);
  assert.equal(first.status, 'error', 'a repo that cannot be reached proves nothing');
  write(dir, { 'SKILL.md': skillMd('own', 'Mine, without any link') });
  assert.equal((await only(home)).status, 'unknown');
  write(dir, { 'SKILL.md': skillMd('own', 'Mine again, without any link') });
  assert.equal((await only(home)).status, 'unknown');
});

test('pinned skills, version pins and your own checkouts are left alone', async () => {
  const { home, repo, dir } = installed('run/pins');
  repo.commit({ 'skills/kit/SKILL.md': skillMd('kit', 'Two') });
  const [{ copy }] = await run(home);
  change(home, state => { state.copies[copy.dir].pinned = true; });
  assert.equal((await only(home, { apply: true })).status, 'pinned');
  change(home, state => { delete state.copies[copy.dir].pinned; });
  skillsLock(home, { kit: { repo, folder: 'skills/kit', pinnedRef: 'v1' } });
  change(home, state => { delete state.copies[copy.dir]; });
  assert.equal((await only(home, { apply: true })).status, 'pinned');
  assert.equal(read(dir), skillMd('kit', 'One'));
  link(join(repo.dir, 'skills', 'kit'), join(home, '.claude', 'skills', 'mine'));
  assert.equal((await run(home)).find(({ name }) => name === 'mine').status, 'linked');
});

test('a cloned skill moves forward with git and keeps uncommitted edits', async () => {
  const home = newHome();
  const repo = upstream('run/clone', { 'SKILL.md': skillMd('cloned', 'One'), 'notes.md': 'a' });
  const dir = join(home, '.claude', 'skills', 'cloned');
  execFileSync('git', ['clone', '--quiet', repo.url, dir]);
  const tip = repo.commit({ 'SKILL.md': skillMd('cloned', 'Two') });
  write(dir, { 'notes.md': 'my note' });
  const done = await only(home, { apply: true });
  assert.equal(done.status, 'updated');
  assert.equal(execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), tip);
  assert.equal(read(dir), skillMd('cloned', 'Two'));
  assert.equal(read(dir, 'notes.md'), 'my note');
  repo.commit({ 'notes.md': 'b' });
  assert.equal((await only(home, { apply: true })).status, 'conflict');
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-am', 'My own work']);
  assert.equal((await only(home, { apply: true })).status, 'linked');
});

test('another installer updating first is noticed', async () => {
  const { home, repo, dir } = installed('run/other');
  await run(home);
  repo.commit({ 'skills/kit/SKILL.md': skillMd('kit', 'Two') });
  write(dir, { 'SKILL.md': skillMd('kit', 'Two') });
  assert.equal((await only(home, { apply: true })).status, 'current');
  assert.equal(history(lockstepHome(home)).length, 0);
});

test('a skill replaced with another author\'s follows the new author', async () => {
  const { home, repo } = installed('run/first');
  await run(home);
  const other = upstream('run/second', { 'kit/SKILL.md': skillMd('kit', 'A wholly different guide about ferns and moss.') });
  install(home, 'kit', { 'SKILL.md': skillMd('kit', 'A wholly different guide about ferns and moss.') });
  skillsLock(home, { kit: { repo: other, folder: 'kit' } });
  const result = await only(home);
  assert.equal(result.source.url, other.url);
  assert.notEqual(result.source.url, repo.url);
});

test('being offline is an error for that skill and leaves everything as it was', async () => {
  const { home, repo, dir } = installed('run/offline');
  await run(home);
  renameSync(repo.dir, `${repo.dir}-away`);
  const result = await only(home, { apply: true });
  assert.equal(result.status, 'error');
  assert.equal(result.source.url, repo.url);
  renameSync(`${repo.dir}-away`, repo.dir);
  repo.commit({ 'skills/kit/SKILL.md': skillMd('kit', 'Two') });
  assert.equal((await only(home, { apply: true })).status, 'updated');
  assert.equal(read(dir), skillMd('kit', 'Two'));
});

test('a check in the background leaves news, once', async () => {
  const { home, repo } = installed('run/news', { 'run.py': '1' });
  const at = lockstepHome(home);
  repo.commit({ 'skills/kit/SKILL.md': skillMd('kit', 'Two') }, 'feat: say more');
  await inBackground({ user: home, home: at });
  const [item, ...rest] = unheard(at, 'a', true);
  assert.deepEqual([item.kind, item.name, item.log, rest.length], ['updated', 'kit', ['Say more'], 0]);
  assert.deepEqual(unheard(at, 'b', true), [], 'a second new session does not hear it again');

  repo.commit({ 'skills/kit/run.py': '2' });
  await inBackground({ user: home, home: at });
  repo.commit({ 'skills/kit/run.py': '3' });
  await inBackground({ user: home, home: at });
  assert.deepEqual(unheard(at, 'a', false).map(({ kind }) => kind), ['held'], 'a busy repo does not nag');
  assert.deepEqual(unheard(at, 'b', false).map(({ kind }) => kind), ['held'], 'each open session hears it');
  assert.deepEqual(unheard(at, 'a', false), []);
});

test('two checks never run at once, and a dead one does not block forever', async () => {
  const home = lockstepHome(newHome());
  const order = [];
  const first = withLock(home, async () => {
    order.push('first');
    await new Promise(resolve => setTimeout(resolve, 200));
    order.push('first done');
  });
  assert.equal((await withLock(home, () => order.push('never'))).busy, true);
  await withLock(home, () => order.push('second'), { wait: 5000 });
  await first;
  assert.deepEqual(order, ['first', 'first done', 'second']);
  write(home, { 'busy/pid': '999999999' });
  assert.equal((await withLock(home, () => 'ran')).result, 'ran');
});

test('unreadable notes are set aside and worked out again', async () => {
  const { home, repo } = installed('run/notes');
  await run(home);
  write(lockstepHome(home), { 'state.json': '{ half' });
  repo.commit({ 'skills/kit/SKILL.md': skillMd('kit', 'Two') });
  assert.equal((await only(home)).behind, 1);
  assert.ok(existsSync(join(lockstepHome(home), 'state.json.unreadable')));
});
