import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';

const NETWORK_TIMEOUT = 60_000;
const LOCAL_TIMEOUT = 30_000;

// These point git at some other repo or config. A hook can run inside a git
// command, so they are dropped instead of inherited.
const INHERITED = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|EXTERNAL_DIFF|CONFIG|CONFIG_(?:PARAMETERS|COUNT|KEY_.*|VALUE_.*))$/;

// Repos here belong to strangers. Nothing in one gets to run a program, and
// only encrypted transports are used. Tests swap in `file` to stay offline.
const SAFE_CONFIG = [
  `core.hooksPath=${devNull}`,
  'core.fsmonitor=false',
  'core.autocrlf=false',
  'core.quotePath=false',
  'gc.auto=0',
  'maintenance.auto=false',
].flatMap(entry => ['-c', entry]);

function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !INHERITED.test(name)));
  return {
    ...env,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || 'ssh -oBatchMode=yes -oConnectTimeout=10',
    GIT_ALLOW_PROTOCOL: process.env.LOCKSTEP_TEST_FILE_PROTOCOL ? 'file' : 'https:ssh',
  };
}

export class GitError extends Error {
  constructor(args, code, stderr) {
    const reason = stderr.trim().split('\n').at(-1) || `git exited with ${code}`;
    super(reason);
    this.command = args[0];
    this.code = code;
    this.stderr = stderr;
  }
}

export function git(args, { cwd, input, timeout = LOCAL_TIMEOUT, okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...SAFE_CONFIG, ...args], {
      cwd, env: gitEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      err.push(Buffer.from(`\ntimed out after ${timeout / 1000}s`));
      child.kill('SIGKILL');
    }, timeout);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.stdin.on('error', () => {}); // git may exit before reading everything
    child.on('error', error => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new Error('Lockstep needs git, and it is not installed.') : error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      if (okCodes.includes(code)) resolve({ code, stdout, text: stdout.toString() });
      else reject(new GitError(args, code, Buffer.concat(err).toString()));
    });
    child.stdin.end(input);
  });
}

// Accepts what people paste and what installers record. Returns null for
// anything that is not an encrypted git address.
export function repoUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/^git\+/, '');
  if (/[\s\\\u0000-\u001f\u007f]/.test(text) || text.startsWith('-')) return null;
  const short = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/.exec(text);
  if (short) return `https://github.com/${short[1]}/${short[2].replace(/\.git$/, '')}`;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^:]+$/.test(text)) return text.replace(/\.git$/, '');
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!['https:', 'ssh:'].includes(url.protocol) || url.pathname.length < 2) return null;
  // A token in the address belongs to git's credential store, not to our notes.
  if (url.protocol === 'https:') url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '').replace(/\.git$/, '');
}

// "owner/repo" for the common hosts, otherwise the address without its scheme.
export function repoLabel(url) {
  const path = url.replace(/^[a-z]+:\/\/(?:[^/@]+@)?/, '').replace(/^[^/@]+@([^:]+):/, '$1/');
  return path.replace(/^(?:github|gitlab)\.com\//, '');
}

const slug = url => repoLabel(url).replace(/[^A-Za-z0-9._-]+/g, '-').slice(-120) + '-' +
  Buffer.from(url).reduce((sum, byte) => (sum * 31 + byte) >>> 0, 7).toString(36);

// Where a branch points now, without downloading anything.
export async function remoteTip(url, ref) {
  const wanted = ref ? [`refs/heads/${ref}`, `refs/tags/${ref}`] : ['HEAD'];
  const { text } = await git(['ls-remote', '--', url, ...wanted], { timeout: 20_000 });
  const lines = text.trim().split('\n').filter(Boolean).map(line => line.split('\t'));
  if (!lines.length) throw new Error(ref ? `The branch ${ref} is gone.` : 'The repo is empty.');
  const branch = lines.find(([, name]) => name === 'HEAD' || name.startsWith('refs/heads/'));
  return branch ? { commit: branch[0] } : { commit: lines[0][0], tag: true };
}

// A bare copy of someone's repo holding commits and folder listings. File
// contents are left on the server and fetched only for the files that matter.
export class Repo {
  constructor(url, home) {
    this.url = url;
    this.dir = join(home, 'repos', slug(url));
  }

  git(args, options) {
    return git(['--git-dir', this.dir, ...args], options);
  }

  async open() {
    if (existsSync(join(this.dir, 'HEAD'))) return;
    mkdirSync(this.dir, { recursive: true });
    await git(['init', '--quiet', '--bare', '--template=', this.dir]);
    await this.git(['config', 'remote.origin.url', this.url]);
    await this.git(['config', 'remote.origin.promisor', 'true']);
    await this.git(['config', 'remote.origin.partialclonefilter', 'blob:none']);
  }

  get shallow() {
    return existsSync(join(this.dir, 'shallow'));
  }

  async has(commit) {
    const { text } = await this.git(['for-each-ref', '--format=%(objectname)', 'refs/lockstep/']);
    return text.split('\n').includes(commit);
  }

  // The whole history without file contents is small for almost every skill
  // repo. When it is not, the newest commit alone is enough to update from.
  async fetch(ref, commit) {
    await this.open();
    if (await this.has(commit)) return;
    const spec = `+${ref ? `refs/heads/${ref}` : 'HEAD'}:refs/lockstep/${ref ?? 'HEAD'}`;
    const fetch = extra => this.git([
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
      '--filter=blob:none', ...extra, 'origin', spec,
    ], { timeout: NETWORK_TIMEOUT });
    if (this.shallow) return fetch(['--depth=1']);
    try {
      await fetch([]);
    } catch (error) {
      if (!/timed out/.test(error.stderr ?? '')) throw error;
      rmSync(this.dir, { recursive: true, force: true });
      await this.open();
      await fetch(['--depth=1']);
    }
  }

  async tip(ref) {
    return (await this.git(['rev-parse', '--verify', `refs/lockstep/${ref ?? 'HEAD'}`])).text.trim();
  }

  // The hash of a folder at a commit, or null when it is not there.
  async treeAt(commit, folder) {
    try {
      const { text } = await this.git(['rev-parse', '--verify', '--quiet', `${commit}:${folder}`]);
      return text.trim();
    } catch {
      return null;
    }
  }

  // Files in a folder as path -> { sha, mode }. Links and submodules are
  // skipped: following them could write outside the skill.
  async files(tree) {
    const { text } = await this.git(['ls-tree', '-r', '-z', '--full-tree', tree], { timeout: NETWORK_TIMEOUT });
    const files = new Map();
    for (const line of text.split('\0')) {
      const [, mode, sha, path] = /^(\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(line) ?? [];
      if (path && mode !== '120000') files.set(path, { sha, mode });
    }
    return files;
  }

  async download(shas) {
    const wanted = new Set(shas);
    if (!wanted.size) return;
    const { text } = await this.git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname)', '--unordered']);
    for (const line of text.split('\n')) wanted.delete(line);
    if (!wanted.size) return;
    await this.git([
      '-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head',
      '--no-recurse-submodules', '--filter=blob:none', '--stdin', 'origin',
    ], { input: [...wanted].join('\n') + '\n', timeout: NETWORK_TIMEOUT });
  }

  // File contents by hash, fetched together so a big update is one request.
  async read(shas) {
    const list = [...new Set(shas)];
    const contents = new Map();
    if (!list.length) return contents;
    await this.download(list);
    const { stdout } = await this.git(['cat-file', '--batch'], { input: list.join('\n') + '\n', timeout: NETWORK_TIMEOUT });
    for (let at = 0; at < stdout.length;) {
      const end = stdout.indexOf(10, at);
      const [sha, type, size] = stdout.subarray(at, end).toString().split(' ');
      if (type === 'missing') throw new Error('A file in this version could not be downloaded.');
      contents.set(sha, stdout.subarray(end + 1, end + 1 + Number(size)));
      at = end + 1 + Number(size) + 1;
    }
    return contents;
  }

  // Changes to a folder on the main line, newest first. First-parent history
  // is the list of versions people could actually have installed.
  async changes(commit, folder, limit = 4000) {
    const { text } = await this.git([
      'log', '--first-parent', '-m', '--raw', '-z', '--no-abbrev', '--no-renames',
      `--max-count=${limit}`, '--format=%x01%H%x02%ct%x02%s', commit, '--', folder || '.',
    ], { timeout: NETWORK_TIMEOUT });
    const changes = [];
    const prefix = folder ? folder + '/' : '';
    const tokens = text.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i].replace(/^\n/, '');
      if (token.startsWith('\x01')) {
        const [sha, time, subject] = token.slice(1).split('\x02');
        changes.push({ commit: sha, time: Number(time), subject, files: [] });
      } else if (token.startsWith(':')) {
        const [oldMode, newMode, before, after] = token.slice(1).split(' ');
        const path = tokens[i += 1];
        if (!path.startsWith(prefix)) continue;
        const real = (mode, sha) => (/^100/.test(mode) ? sha : null);
        changes.at(-1).files.push({
          path: path.slice(prefix.length), before: real(oldMode, before), after: real(newMode, after),
        });
      }
    }
    return changes;
  }

  // Every SKILL.md the main line ever had, as content hash -> folders. Asking
  // git to search by content would download each file. Reading the listing
  // and searching here costs a third of a second for 2,000 commits.
  skillFolders(commit) {
    this.folders ??= new Map();
    if (!this.folders.has(commit)) this.folders.set(commit, this.#listSkillFolders(commit));
    return this.folders.get(commit);
  }

  async #listSkillFolders(commit) {
    const { text } = await this.git([
      'log', '--first-parent', '-m', '--raw', '-z', '--no-abbrev', '--no-renames', '--format=',
      commit, '--', ':(glob)**/SKILL.md',
    ], { timeout: NETWORK_TIMEOUT });
    const folders = new Map();
    const tokens = text.split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      const token = tokens[i].trimStart();
      if (!token.startsWith(':')) continue;
      const [, mode, , sha] = token.split(' ');
      const path = tokens[i += 1];
      if (!/^100/.test(mode)) continue;
      if (!folders.has(sha)) folders.set(sha, new Set());
      folders.get(sha).add(path.slice(0, -'SKILL.md'.length).replace(/\/$/, ''));
    }
    return folders;
  }

  async contains(older, newer) {
    const { code } = await this.git(['merge-base', '--is-ancestor', older, newer], { okCodes: [0, 1, 128] });
    return code === 0;
  }
}
