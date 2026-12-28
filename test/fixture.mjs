// Real git repos on disk standing in for GitHub. A git config rewrites
// https://github.com/<owner>/ to a temp folder, so the code under test runs
// exactly as it does online, partial downloads included.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after } from 'node:test';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'lockstep-test-')));
const github = join(root, 'github');
const config = join(root, 'gitconfig');
mkdirSync(github);
writeFileSync(config, [
  `[url "${pathToFileURL(github).href}/"]`, '\tinsteadOf = https://github.com/',
  '[user]', '\tname = Test', '\temail = test@example.com',
  '[init]', '\tdefaultBranch = main',
  '[protocol "file"]', '\tallow = always',
  '[core]', '\tautocrlf = false', '',
].join('\n'));

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: config,
  GIT_CONFIG_NOSYSTEM: '1',
  LOCKSTEP_TEST_FILE_PROTOCOL: '1',
  NO_COLOR: '1',
});
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'LOCKSTEP_HOME', 'CI']) delete process.env[name];
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

export function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path);
    if (content === null) {
      rmSync(file, { force: true });
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

let clock = Date.UTC(2026, 0, 1) / 1000;

export function upstream(name, files = {}) {
  const dir = join(github, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args) => {
    const date = `${clock} +0000`;
    return execFileSync('git', args, {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    }).trim();
  };
  git('init', '--quiet');
  git('config', 'uploadpack.allowFilter', 'true');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const repo = {
    dir, git, name, url: `https://github.com/${name}`,
    commit(changes, message = 'Update') {
      clock += 3600;
      write(dir, changes);
      git('add', '--all');
      git('commit', '--quiet', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    tree: (folder, commit = 'HEAD') => git('rev-parse', `${commit}:${folder}`),
  };
  if (Object.keys(files).length) repo.commit(files, 'First version');
  return repo;
}

let homes = 0;

// A space in the name, as in many a real one.
export function newHome() {
  const home = join(root, `home ${homes += 1}`);
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  return home;
}

export function install(home, name, files, tool = '.claude') {
  const dir = join(home, tool, 'skills', name);
  mkdirSync(dir, { recursive: true });
  write(dir, files);
  return dir;
}

export function link(target, path) {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

export function skillsLock(home, skills) {
  const entries = Object.fromEntries(Object.entries(skills).map(([name, { repo, folder, tree, ...rest }]) => [name, {
    source: repo.name, sourceType: 'github', sourceUrl: `${repo.url}.git`,
    skillPath: `${folder}/SKILL.md`, skillFolderHash: tree ?? repo.tree(folder),
    installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...rest,
  }]));
  write(home, { '.agents/.skill-lock.json': JSON.stringify({ version: 3, skills: entries }, null, 2) });
}

export const skillMd = (name, body, extra = '') => `---\nname: ${name}\ndescription: Test skill.\n${extra}---\n\n${body}\n`;
