import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { install, link, newHome, skillMd, skillsLock, upstream, write } from './fixture.mjs';
import { Repo, repoLabel, repoUrl } from '../src/git.mjs';
import { lockstepHome, skillRoots } from '../src/paths.mjs';
import { blobSha, checkoutAround, findSkills, readSkill } from '../src/skills.mjs';
import { clues, evidence, locate, similarity, sourceTip } from '../src/trace.mjs';

async function trace(home, name, tool = '.claude') {
  const copy = findSkills(skillRoots(home)).find(found => found.name === name && found.dir.includes(tool));
  const local = readSkill(copy.dir);
  for (const source of await evidence(copy, local, home)) {
    const repo = new Repo(source.url, lockstepHome(home));
    const tip = await sourceTip(source);
    await repo.fetch(source.ref, tip.commit);
    const found = await locate(repo, tip.commit, copy, local, source);
    if (found) return { ...found, source };
  }
  return null;
}

test('files are named the way git names them', () => {
  const repo = upstream('hash/one', { 'a.txt': 'hello\n' });
  assert.equal(blobSha(Buffer.from('hello\n')), repo.git('hash-object', 'a.txt'));
});

test('only encrypted git addresses are accepted, and tokens are dropped from them', () => {
  assert.equal(repoUrl('emilkowalski/skills'), 'https://github.com/emilkowalski/skills');
  assert.equal(repoUrl('https://github.com/a/b.git'), 'https://github.com/a/b');
  assert.equal(repoUrl('https://user:token@github.com/a/b'), 'https://github.com/a/b');
  assert.equal(repoUrl('git@github.com:a/b.git'), 'git@github.com:a/b');
  assert.equal(repoLabel('git@github.com:a/b'), 'a/b');
  for (const bad of ['http://github.com/a/b', 'git://github.com/a/b', 'file:///etc', 'ext::sh -c id', '--upload-pack=id', 'a b/c', '', null]) {
    assert.equal(repoUrl(bad), null, String(bad));
  }
});

test('a folder linked into two tools is one skill', () => {
  const home = newHome();
  const dir = install(home, 'shared', { 'SKILL.md': skillMd('shared', 'Hi') }, '.agents');
  link(dir, join(home, '.claude', 'skills', 'shared'));
  install(home, 'no-skill-file', { 'README.md': 'Not a skill' });
  const found = findSkills(skillRoots(home));
  assert.equal(found.length, 1);
  assert.equal(found[0].places.length, 2);
});

test('a link into a repo you work in is left to you', () => {
  const home = newHome();
  const mine = upstream('me/dotfiles', { 'skills/mine/SKILL.md': skillMd('mine', 'Mine') });
  link(join(mine.dir, 'skills', 'mine'), join(home, '.claude', 'skills', 'mine'));
  const roots = skillRoots(home);
  const [copy] = findSkills(roots);
  assert.equal(checkoutAround(copy, roots), mine.dir);
});

test('counts how many updates behind an untouched copy is', async () => {
  const home = newHome();
  const repo = upstream('acme/skills', { 'skills/draw/SKILL.md': skillMd('draw', 'One'), 'skills/draw/ref.md': 'Reference' });
  const tree = repo.tree('skills/draw');
  repo.commit({ 'skills/draw/SKILL.md': skillMd('draw', 'Two') });
  repo.commit({ 'unrelated.md': 'Does not touch the skill' });
  repo.commit({ 'skills/draw/more.md': 'Three' });
  install(home, 'draw', { 'SKILL.md': skillMd('draw', 'One'), 'ref.md': 'Reference' });
  skillsLock(home, { draw: { repo, folder: 'skills/draw', tree } });
  const found = await trace(home, 'draw');
  assert.equal(found.behind, 2);
  assert.equal(found.exact, true);
  assert.equal(found.folder, 'skills/draw');
});

test('two unrelated skills with one name each find their own repo', async () => {
  const home = newHome();
  const motion = upstream('motion/skills', { 'skills/apple/SKILL.md': skillMd('apple', 'Springs, easing curves and gesture physics for web animation work.') });
  const reviewer = upstream('reviewer/apple-skill', {
    'SKILL.md': skillMd('apple', 'Audit a mobile app screen against the platform guidelines and list what fails.'),
    'README.md': 'Install with `npx skills add reviewer/apple-skill`.',
  });
  const files = { 'SKILL.md': skillMd('apple', 'Audit a mobile app screen against the platform guidelines and list what fails.'), 'README.md': 'Install with `npx skills add reviewer/apple-skill`.' };
  install(home, 'apple', files, '.claude');
  install(home, 'apple', { 'SKILL.md': skillMd('apple', 'Springs, easing curves and gesture physics for web animation work.') }, '.agents');
  skillsLock(home, { apple: { repo: motion, folder: 'skills/apple' } });
  assert.equal((await trace(home, 'apple', '.claude')).source.url, reviewer.url);
  assert.equal((await trace(home, 'apple', '.agents')).source.url, motion.url);
});

test('an edited copy is matched to the version it was edited from', async () => {
  const home = newHome();
  const body = n => `Line one of the guide.\nLine two of the guide.\nThe author changed this in version ${n}.\nLine four of the guide.\nLast line.`;
  const repo = upstream('acme/edited', { 'skills/guide/SKILL.md': skillMd('guide', body(1)) });
  repo.commit({ 'skills/guide/SKILL.md': skillMd('guide', body(2)) });
  repo.commit({ 'skills/guide/SKILL.md': skillMd('guide', body(3)) });
  install(home, 'guide', { 'SKILL.md': skillMd('guide', body(2).replace('Last line.', 'Last line, and a note of my own.')) });
  skillsLock(home, { guide: { repo, folder: 'skills/guide' } });
  const found = await trace(home, 'guide');
  assert.equal(found.behind, 1);
  assert.equal(found.changed, 1);
});

test('Windows line endings do not count as edits', async () => {
  const home = newHome();
  const text = skillMd('crlf', 'One\nTwo');
  const repo = upstream('acme/crlf', { 'crlf/SKILL.md': text });
  install(home, 'crlf', { 'SKILL.md': text.replaceAll('\n', '\r\n') });
  skillsLock(home, { crlf: { repo, folder: 'crlf' } });
  assert.equal((await trace(home, 'crlf')).exact, true);
});

test('picks the folder whose files match when a repo ships one skill several ways', async () => {
  const home = newHome();
  const repo = upstream('acme/variants', {
    '.claude/skills/kit/SKILL.md': skillMd('kit', 'Type /kit to begin the review of a page.'),
    '.agents/skills/kit/SKILL.md': skillMd('kit', 'Type $kit to begin the review of a page.'),
  });
  install(home, 'kit', { 'SKILL.md': skillMd('kit', 'Type $kit to begin the review of a page.'), 'README.md': `See ${repo.url}` });
  assert.equal((await trace(home, 'kit')).folder, '.agents/skills/kit');
});

test('a skill its author deleted is still recognized', async () => {
  const home = newHome();
  const repo = upstream('acme/retired', { 'skills/old/SKILL.md': skillMd('old', 'Soon gone'), 'README.md': 'x' });
  const tree = repo.tree('skills/old');
  repo.commit({ 'skills/old/SKILL.md': null }, 'Remove old');
  install(home, 'old', { 'SKILL.md': skillMd('old', 'Soon gone') });
  skillsLock(home, { old: { repo, folder: 'skills/old', tree } });
  const found = await trace(home, 'old');
  assert.equal(found.present, false);
  assert.equal(found.behind, 1);
});

test('a link to someone else\'s repo is not proof', async () => {
  const home = newHome();
  upstream('famous/library', { 'SKILL.md': skillMd('library', 'Entirely different words about sorting laundry by color.') });
  install(home, 'mine', { 'SKILL.md': skillMd('mine', 'My own notes on deploying the club website every Friday. See https://github.com/famous/library') });
  assert.equal(await trace(home, 'mine'), null);
});

test('install lines outrank passing mentions', () => {
  const home = newHome();
  const dir = install(home, 'tool', { 'README.md': 'Inspired by https://github.com/other/thing and https://github.com/other/thing.\n`npx skills add right/tool-skill --skill tool`\nhttps://github.com/sponsors/right', 'SKILL.md': skillMd('tool', 'x') });
  const found = clues({ dir, name: 'tool' }, readSkill(dir));
  assert.deepEqual(found.map(({ url }) => url), ['https://github.com/right/tool-skill', 'https://github.com/other/thing']);
});

test('similarity separates an edited text from an unrelated one', () => {
  const guide = 'Use this skill to review animations. Check easing, duration and reduced motion before you ship a page.';
  assert.ok(similarity(guide, guide.replace('duration', 'timing')) > 0.6);
  assert.ok(similarity(guide, 'Bake the bread for forty minutes, then let it rest on a rack until it has cooled.') < 0.05);
});

test('fixtures use partial downloads like GitHub does', async () => {
  const home = newHome();
  const repo = upstream('acme/partial', { 'big/SKILL.md': skillMd('big', 'x'), 'other/huge.bin': 'y'.repeat(5000) });
  const local = new Repo(repo.url, lockstepHome(home));
  await local.fetch(null, repo.git('rev-parse', 'HEAD'));
  const held = execFileSync('git', ['--git-dir', local.dir, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype)'], { encoding: 'utf8' });
  assert.ok(!held.includes('blob'), 'no file contents were downloaded');
  const sha = repo.git('rev-parse', 'HEAD:big/SKILL.md');
  assert.equal((await local.read([sha])).get(sha).toString(), skillMd('big', 'x'));
});
