import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { install, newHome, skillMd, upstream, write } from './fixture.mjs';
import { applyPlan, history, undo } from '../src/apply.mjs';
import { Repo, remoteTip } from '../src/git.mjs';
import { lockstepHome } from '../src/paths.mjs';
import { outline, planUpdate, unsafePath } from '../src/plan.mjs';
import { readSkill } from '../src/skills.mjs';

let count = 0;
const windows = process.platform === 'win32';

// A skill at `before`, an author who moved to `after`, and `mine` on disk.
async function scene({ before, after, mine, side, ref, commit }) {
  const home = newHome();
  const repo = upstream(`plan/${count += 1}`, Object.fromEntries(Object.entries(before).map(([path, text]) => [`s/${path}`, text])));
  const old = repo.tree('s');
  if (commit) commit(repo);
  else repo.commit(Object.fromEntries(Object.entries(after).map(([path, text]) => [`s/${path}`, text])));
  const dir = install(home, 's', { ...before, ...mine });
  for (const [path, text] of Object.entries(mine)) if (text === null) write(dir, { [path]: null });
  const clone = new Repo(repo.url, lockstepHome(home));
  await clone.fetch(await remoteTip(repo.url));
  const tree = repo.tree('s');
  const local = readSkill(dir);
  const copy = { dir, name: 's' };
  const plan = outline({ local, base: await clone.files(old), next: await clone.files(tree) });
  const full = await planUpdate({ repo: clone, copy, plan, tree, side, ref });
  const apply = () => applyPlan({ home: lockstepHome(home), copy, plan: full, local, from: { tree: old }, to: { tree } });
  const read = path => readFileSync(join(dir, path), 'utf8');
  return { home: lockstepHome(home), dir, plan: full, apply, read, tree };
}

test('an untouched copy ends up exactly like the author\'s', async () => {
  const { dir, apply, read } = await scene({
    before: { 'SKILL.md': 'one\n', 'gone.md': 'x', 'deep/er/gone.md': 'x', 'same.md': 'same' },
    after: { 'SKILL.md': 'two\n', 'gone.md': null, 'deep/er/gone.md': null, 'new/file.md': 'new' },
    mine: {},
  });
  apply();
  assert.equal(read('SKILL.md'), 'two\n');
  assert.equal(read('new/file.md'), 'new');
  assert.equal(existsSync(join(dir, 'gone.md')), false);
  assert.equal(existsSync(join(dir, 'deep')), false, 'empty folders are cleared');
});

const guide = (top, bottom) => `${top}\nline 2\nline 3\nline 4\nline 5\nline 6\n${bottom}\n`;

test('your edits and the author\'s are both kept', async () => {
  const { plan, apply, read } = await scene({
    before: { 'SKILL.md': guide('top', 'bottom'), 'mine.md': 'theirs', 'yours.md': 'x' },
    after: { 'SKILL.md': guide('author top', 'bottom') },
    mine: { 'SKILL.md': guide('top', 'my bottom'), 'mine.md': 'edited by me', 'extra.md': 'my own file' },
  });
  apply();
  assert.equal(read('SKILL.md'), guide('author top', 'my bottom'));
  assert.equal(read('mine.md'), 'edited by me');
  assert.equal(read('extra.md'), 'my own file');
  assert.deepEqual(plan.kept.sort(), ['SKILL.md', 'mine.md']);
});

test('the same line changed twice is left for you to decide', async () => {
  const conflict = { before: { 'SKILL.md': guide('top', 'bottom') }, after: { 'SKILL.md': guide('author top', 'author bottom') }, mine: { 'SKILL.md': guide('my top', 'bottom') } };
  const undecided = await scene(conflict);
  assert.deepEqual(undecided.plan.conflicts, ['SKILL.md']);
  assert.deepEqual(undecided.plan.writes, []);
  const ours = await scene({ ...conflict, side: 'ours' });
  ours.apply();
  assert.equal(ours.read('SKILL.md'), guide('my top', 'author bottom'), 'mine where we clash, the rest updated');
  const theirs = await scene({ ...conflict, side: 'theirs' });
  theirs.apply();
  assert.equal(theirs.read('SKILL.md'), guide('author top', 'author bottom'));
});

test('files you removed stay removed, and folders you never got stay out', async () => {
  const { plan, apply, dir } = await scene({
    before: { 'SKILL.md': 'one', 'a.md': 'a', 'tests/one.md': 'x' },
    after: { 'SKILL.md': 'two', 'a.md': 'changed', 'tests/one.md': 'y', 'tests/two.md': 'z' },
    mine: { 'a.md': null, 'tests/one.md': null },
  });
  write(dir, {});
  apply();
  assert.deepEqual(plan.writes.map(({ path }) => path).filter(path => path.startsWith('tests/')).length <= 1, true);
  assert.equal(existsSync(join(dir, 'a.md')), false);
});

test('an edited file survives its author deleting it', async () => {
  const { plan, apply, read } = await scene({ before: { 'SKILL.md': 'one', 'tips.md': 'x' }, after: { 'SKILL.md': 'two', 'tips.md': null }, mine: { 'tips.md': 'my tips' } });
  apply();
  assert.equal(read('tips.md'), 'my tips');
  assert.deepEqual(plan.kept, ['tips.md']);
});

test('Windows line endings stay Windows line endings', async () => {
  const crlf = text => text.replaceAll('\n', '\r\n');
  const { apply, read } = await scene({
    before: { 'SKILL.md': guide('top', 'bottom'), 'b.md': 'one\ntwo\n' },
    after: { 'SKILL.md': guide('author top', 'bottom'), 'b.md': 'one\nthree\n' },
    mine: { 'SKILL.md': crlf(guide('top', 'my bottom')), 'b.md': crlf('one\ntwo\n') },
  });
  apply();
  assert.equal(read('SKILL.md'), crlf(guide('author top', 'my bottom')));
  assert.equal(read('b.md'), crlf('one\nthree\n'));
});

test('the record `gh skill` keeps in a skill is carried over', async () => {
  const text = (body, extra = '') => `---\nname: s\ndescription: ${body}\n${extra}---\n\n${body}\n`;
  const record = 'metadata:\n  github-path: s\n  github-ref: refs/heads/main\n  github-repo: https://github.com/a/b\n  github-repo-id: "77"\n  github-tree-sha: 0000\n';
  const plain = await scene({ before: { 'SKILL.md': text('One') }, after: { 'SKILL.md': text('Two') }, mine: { 'SKILL.md': text('One', record) } });
  plain.apply();
  assert.match(plain.read('SKILL.md'), /description: Two\nmetadata:\n( {2}github-[\w-]+: .+\n){5}---\n/);
  assert.match(plain.read('SKILL.md'), /github-repo: "https:\/\/github.com\/a\/b"/);
  assert.match(plain.read('SKILL.md'), new RegExp(`github-tree-sha: "${plain.tree}"`));
  assert.match(plain.read('SKILL.md'), /\n---\n\nTwo\n$/);
  assert.deepEqual(plain.plan.kept, [], 'the record is not an edit of yours');
});

test('undo puts everything back and leaves later edits alone', async () => {
  const { home, dir, apply, read } = await scene({
    before: { 'SKILL.md': 'one', 'gone.md': 'x', 'b.md': 'b' }, after: { 'SKILL.md': 'two', 'gone.md': null, 'b.md': 'b2', 'new.md': 'n' }, mine: {},
  });
  apply();
  write(dir, { 'b.md': 'edited after the update' });
  const [entry] = history(home);
  assert.deepEqual(undo(home, entry), ['b.md']);
  assert.equal(read('SKILL.md'), 'one');
  assert.equal(read('gone.md'), 'x');
  assert.equal(read('b.md'), 'edited after the update');
  assert.equal(existsSync(join(dir, 'new.md')), false);
  assert.ok(history(home)[0].undone);
});

test('a folder that changes halfway is not touched', async () => {
  const { dir, apply, read } = await scene({ before: { 'SKILL.md': 'one', 'b.md': 'b' }, after: { 'SKILL.md': 'two', 'b.md': 'b2' }, mine: {} });
  write(dir, { 'b.md': 'saved a moment ago' });
  assert.throws(apply, /changed while/);
  assert.equal(read('SKILL.md'), 'one');
});

test('nothing is written through a link', { skip: windows }, async () => {
  const { dir, apply, home } = await scene({ before: { 'SKILL.md': 'one' }, after: { 'SKILL.md': 'two', 'out/file.md': 'x' }, mine: {} });
  symlinkSync(home, join(dir, 'out'));
  assert.throws(apply, /in the way/);
  assert.equal(existsSync(join(home, 'file.md')), false);
});

test('a failure halfway puts every file back', { skip: windows || process.getuid?.() === 0 }, async () => {
  const { dir, apply, read, home } = await scene({ before: { 'a.md': 'a', 'locked/b.md': 'b', 'SKILL.md': 'one' }, after: { 'a.md': 'a2', 'locked/b.md': 'b2', 'SKILL.md': 'two' }, mine: {} });
  chmodSync(join(dir, 'locked'), 0o500);
  assert.throws(apply);
  chmodSync(join(dir, 'locked'), 0o700);
  assert.deepEqual([read('a.md'), read('locked/b.md'), read('SKILL.md')], ['a', 'b', 'one']);
  assert.equal(history(home).length, 0);
});

test('scripts keep their permission to run', { skip: windows }, async () => {
  const { dir, apply } = await scene({ before: { 'SKILL.md': 'one', 'run.sh': '#!/bin/sh\n' }, after: { 'run.sh': '#!/bin/sh\necho hi\n' }, mine: {} });
  chmodSync(join(dir, 'run.sh'), 0o755);
  apply();
  assert.equal(statSync(join(dir, 'run.sh')).mode & 0o111, 0o111);
});

test('a file renamed only by its capitals ends up with the new name', async () => {
  const { dir, plan, apply, read, home } = await scene({
    before: { 'SKILL.md': skillMd('s', 'x'), 'Readme.md': 'old' }, mine: {},
    commit(repo) {
      // Git hides this rename on a Mac, so it is staged by hand.
      write(repo.dir, { 'new.txt': 'new' });
      const sha = repo.git('hash-object', '-w', 'new.txt');
      repo.git('update-index', '--force-remove', 's/Readme.md');
      repo.git('-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${sha},s/README.md`);
      repo.git('commit', '--quiet', '-m', 'Rename');
    },
  });
  assert.deepEqual([plan.deletes, plan.writes].flat().map(({ path }) => path), ['Readme.md', 'README.md']);
  apply();
  assert.equal(read('README.md'), 'new');
  assert.ok(readdirSync(dir).includes('README.md'));
  assert.deepEqual(undo(home, history(home)[0]), []);
  assert.deepEqual(readdirSync(dir).sort(), ['Readme.md', 'SKILL.md']);
  assert.equal(read('Readme.md'), 'old');
});

test('file names that could escape the folder are refused', () => {
  for (const bad of ['../x', 'a/../../x', '.git/config', 'a/.GIT/hooks/x', 'a//b', 'a\\b', 'a\nb', './x', 'git~1/x']) {
    assert.equal(unsafePath(bad, 'linux'), true, JSON.stringify(bad));
  }
  for (const fine of ['SKILL.md', 'a/b/c.md', '.github/x.md', '.gitignore', 'a b.md', 'con.md']) assert.equal(unsafePath(fine, 'linux'), false, fine);
  for (const bad of ['con.md', 'a/NUL', 'a:b', 'x.', 'what?.md']) assert.equal(unsafePath(bad, 'win32'), true, bad);
});
