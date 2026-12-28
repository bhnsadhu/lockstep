import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { install, newHome, skillMd, skillsLock, upstream } from './fixture.mjs';
import { lockstepHome } from '../src/paths.mjs';
import { diffOf, reviewAll } from '../src/review.mjs';
import { check } from '../src/run.mjs';
import { loadState } from '../src/state.mjs';

// Answers each question as it is asked, then presses Ctrl+D.
async function review(home, ...answers) {
  const at = lockstepHome(home);
  const waiting = (await check({ user: home, home: at, full: true })).filter(({ status }) => ['held', 'conflict'].includes(status));
  const [from, to] = [new PassThrough(), new PassThrough()];
  let asked = 0;
  to.on('data', chunk => {
    if (!chunk.toString().includes('> ')) return;
    asked += 1;
    if (answers.length) from.write(`${answers.shift()}\n`);
    else from.end();
  });
  return { ...await reviewAll({ user: home, home: at, waiting, from, to }), asked };
}

const read = (home, tool, name, path = 'SKILL.md') => readFileSync(join(home, tool, 'skills', name, path), 'utf8');

function scene(name) {
  const home = newHome();
  const files = (skill, n) => ({ 'SKILL.md': skillMd(skill, `Version ${n}`), 'run.py': String(n) });
  const under = (folder, all) => Object.fromEntries(Object.entries(all).map(([path, text]) => [`${folder}/${path}`, text]));
  const repo = upstream(name, { ...under('one', files('one', 1)), ...under('two', files('two', 1)) });
  for (const tool of ['.claude', '.agents']) install(home, 'one', files('one', 1), tool);
  install(home, 'two', files('two', 1));
  skillsLock(home, { one: { repo, folder: 'one' }, two: { repo, folder: 'two' } });
  repo.commit({ ...under('one', files('one', 2)), ...under('two', files('two', 2)) });
  return { home, repo };
}

test('files that can run are listed first, and each one by its own name', async () => {
  const home = newHome();
  const dir = install(home, 'kit', { 'SKILL.md': 'one\n', 'old.md': 'gone\n', 'z/run.py': '1\n' });
  const plan = {
    writes: [['SKILL.md', 'two\n'], ['a new one.md', 'new\n'], ['z/run.py', '2\n3\n']].map(([path, text]) => ({ path, bytes: Buffer.from(text) })),
    deletes: [{ path: 'old.md' }],
  };
  const { files, patch } = await diffOf({ copy: { dir }, plan });
  assert.deepEqual(files.map(({ path, plus, minus, gone, code }) => [path, `+${plus} -${minus}`, gone, code]), [
    ['z/run.py', '+2 -1', false, true],
    ['SKILL.md', '+1 -1', false, false],
    ['a new one.md', '+1 -0', false, false],
    ['old.md', '+0 -1', true, false],
  ]);
  assert.match(patch, /^-one$/m);
});

test('one answer covers a skill in every tool that has it', async () => {
  const { home } = scene('review/apply');
  assert.deepEqual(await review(home, 'nonsense', 'a'), { applied: 1, skipped: 0, later: 1, asked: 3 });
  assert.equal(read(home, '.claude', 'one', 'run.py'), '2');
  assert.equal(read(home, '.agents', 'one', 'run.py'), '2');
  assert.equal(read(home, '.claude', 'two', 'run.py'), '1', 'the unanswered one is untouched');
});

test('trusting a repo settles its other updates too', async () => {
  const { home, repo } = scene('review/trust');
  assert.deepEqual(await review(home, 't'), { applied: 2, skipped: 0, later: 0, asked: 1 });
  assert.equal(read(home, '.claude', 'two', 'run.py'), '2');
  assert.deepEqual(loadState(lockstepHome(home)).trusted, [repo.url]);
});

test('a skipped version stays skipped until there is a newer one', async () => {
  const { home, repo } = scene('review/skip');
  assert.equal((await review(home, 's', 's')).skipped, 2);
  assert.equal((await review(home)).asked, 0);
  repo.commit({ 'one/run.py': '3' });
  assert.equal((await review(home, 'l')).asked, 1);
});

test('a clash is settled the way you say', async () => {
  const home = newHome();
  const text = (top, bottom) => skillMd('kit', `${top}\n2\n3\n4\n5\n${bottom}`);
  for (const [i, [answer, top]] of [['m', 'Mine'], ['t', 'Theirs']].entries()) {
    const repo = upstream(`review/clash-${i}`, { [`kit-${i}/SKILL.md`]: text('Top', 'Bottom') });
    install(home, `kit-${i}`, { 'SKILL.md': text('Mine', 'Bottom'), 'README.md': `npx skills add review/clash-${i}` });
    repo.commit({ [`kit-${i}/SKILL.md`]: text('Theirs', 'New bottom') });
    assert.equal((await review(home, answer)).applied, 1);
    assert.equal(read(home, '.claude', `kit-${i}`), text(top, 'New bottom'));
  }
});
