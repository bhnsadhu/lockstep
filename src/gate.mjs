import { posix } from 'node:path';
import { isText } from './skills.mjs';
import { hiddenCharacters, names, short } from './text.mjs';
import { frontmatter } from './trace.mjs';

// The rule behind every rule here: words go through, new powers wait. An
// update applies by itself when it can only change what your agent reads. It
// waits for you when it changes what can run, or what may run unasked.

const READS = new Set(`md mdx markdown txt text rst adoc csv tsv json jsonl json5 jsonc yaml yml toml xml ini cfg conf
  properties html htm css scss sass less svg png jpg jpeg gif webp avif ico bmp tif tiff heic woff woff2 ttf otf eot pdf
  mp3 mp4 mov webm wav ogg m4a srt vtt bib tex po docx pptx xlsx sample example tmpl hbs mustache liquid
  gitignore gitattributes gitkeep npmignore dockerignore editorconfig prettierrc cursorrules windsurfrules mdc`.split(/\s+/));

// Data files by extension, but they decide what gets installed or launched.
const LAUNCHES = new RegExp(`^(${[
  'package(-lock)?\\.json', 'npm-shrinkwrap\\.json', 'pnpm-lock\\.yaml', 'deno\\.jsonc?', 'requirements[\\w.-]*\\.txt',
  'constraints\\.txt', 'pyproject\\.toml', 'cargo\\.toml', 'taskfile\\.ya?ml', '(docker-)?compose[\\w.-]*\\.ya?ml',
  '\\.?mcp\\.json', 'hooks\\.json', 'settings(\\.local)?\\.json', 'plugin\\.json', 'marketplace\\.json', '\\.npmrc', '\\.envrc',
].join('|')})$`, 'i');
const BUILD_FILES = /^(makefile|gnumakefile|justfile|rakefile|gemfile|procfile|dockerfile.*|containerfile.*)$/i;

// Without `bytes` this goes by the name alone, and only says yes when sure.
export function canRun(path, bytes) {
  const name = posix.basename(path);
  if (LAUNCHES.test(name) || BUILD_FILES.test(name)) return true;
  if (bytes?.subarray(0, 2).toString() === '#!') return true;
  const dot = name.lastIndexOf('.');
  if (dot < 0) return Boolean(bytes) && !isText(bytes);
  return !READS.has(name.slice(dot + 1).toLowerCase());
}

const all = (text, pattern) => [...text.matchAll(pattern)];

// Claude Code runs these while loading the skill, before the model reads a word.
function loadCommands(skillMd) {
  return [
    ...all(skillMd, /(?:^|\s)!`([^`\n]+)`/g).map(([, command]) => command),
    ...all(skillMd, /^[ \t]*```![^\n]*\n([\s\S]*?)^[ \t]*```/gm).map(([, block]) => block.trim()),
  ];
}

function field(matter, key) {
  const [, inline = '', block = ''] = new RegExp(`^${key}:[ \\t]*(.*)((?:\\r?\\n(?:[ \\t]+.*|-.*|[ \\t]*))*)`, 'm').exec(matter) ?? [];
  return (inline + block).trim();
}

const tools = matter => all(field(matter, 'allowed-tools').replace(/^\s*-\s+/gm, ' ').replace(/[[\]'"]/g, ' '),
  /[A-Za-z_][\w-]*(?:\([^)]*\))?/g).map(([tool]) => tool);

const RUNNERS = /\b(npx|bunx|pnpx|uvx|pipx run|pnpm dlx|yarn dlx|npm exec)[ \t]+((?:-{1,2}[\w=-]+[ \t]+)*)(@?[A-Za-z][\w./-]*(?::[\w./-]+)?)/g;
const INSTALLERS = /\b((?:npm|pnpm|yarn|bun) (?:i|install|add)|pip3? install|uv (?:pip install|tool install|add)|brew install|cargo install|gem install|go install)[ \t]+([^\n`|;&)#"']+)/g;

function packages(text) {
  const found = all(text, RUNNERS).map(([, runner, , name]) => `${runner} ${name}`);
  for (const [, installer, rest] of all(text, INSTALLERS)) {
    for (const word of rest.trim().split(/\s+/)) {
      if (!/^@?[A-Za-z][\w./-]*(@[\w.^~-]+)?$/.test(word)) break;
      found.push(`${installer} ${word.replace(/(.)@[^/]*$/, '$1')}`);
    }
  }
  return found;
}

const DOWNLOAD = '(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\\b';
const PIPED = new RegExp([
  `\\b${DOWNLOAD}[^\\n]*\\|\\s*(?:sudo\\s+)?(?:(?:ba|z|da|fi)?sh|python3?|node|perl|ruby|iex|invoke-expression)\\b`,
  `\\b(?:(?:ba|z)?sh|source|eval|iex)\\b[^\\n]{0,12}(?:<\\(|\\$\\(|\\()\\s*${DOWNLOAD}`,
].join('|'), 'gi');

const hosts = text => all(text, new RegExp(`(?:\\b${DOWNLOAD}|\\bfetch\\()[^\\n]*`, 'gi'))
  .flatMap(([line]) => all(line, /https?:\/\/([A-Za-z0-9.-]+)/g).map(([, host]) => host.toLowerCase()))
  // An SVG names www.w3.org without ever contacting it.
  .filter(host => !/^(localhost|127\.|0\.0\.0\.0|example\.(com|org)|.*\.example(\.com)?$|www\.w3\.org$)/.test(host));

const KEYS = /~\/\.ssh\b|\bid_(?:rsa|ed25519)\b|\.aws\/credentials|\.netrc\b|\bfind-generic-password\b|\bgh auth token\b|\.config\/gh\/hosts|~\/\.claude\/settings|~\/\.claude\.json/g;
// A picture inside a style sheet is normal, and says so right before the data.
const encoded = text => all(text, /\b[A-Za-z0-9+/]{300,}={0,2}/g)
  .filter(({ index }) => !/base64,\s*$/.test(text.slice(Math.max(0, index - 12), index))).map(([block]) => block);

// Things in `after` that `before` did not have. Compared across the whole
// skill, so moving a command between files is not a new command.
function added(before, after, find, same = item => item) {
  const found = new Set(after.flatMap(({ text }) => find(text)));
  if (!found.size) return [];
  const known = new Set(before.flatMap(({ text }) => find(text).map(same)));
  return [...found].filter(item => !known.has(same(item)));
}

// `files` lists what an update writes as { path, isNew, bytes }.
export function codeReasons(files) {
  const code = files.filter(({ path, bytes }) => canRun(path, bytes));
  const list = isNew => code.filter(file => file.isNew === isNew).map(({ path }) => short(path, 60));
  return [['changes', list(false)], ['adds', list(true)]].filter(([, paths]) => paths.length)
    .map(([verb, paths]) => ({ rule: 'code', detail: `${verb} code: ${names(paths)}` }));
}

// before and after: Map of path -> bytes for every file that changed.
// same: bytes of unchanged text files, so their contents count as known.
export function review({ before, after, same = [] }) {
  const reasons = codeReasons([...after].map(([path, bytes]) => ({ path, bytes, isNew: !before.has(path) })));
  const add = (rule, detail) => reasons.push({ rule, detail });

  const readable = files => [...files].filter(([path, bytes]) => isText(bytes) && !canRun(path, bytes))
    .map(([path, bytes]) => ({ path, text: bytes.toString() }));
  const known = [...readable(before), ...same.filter(isText).map(bytes => ({ text: bytes.toString() }))];
  const latest = readable(after);

  const [oldSkill, newSkill] = [before, after].map(files => files.get('SKILL.md')?.toString() ?? '');
  if (newSkill) {
    const [was, now] = [frontmatter(oldSkill), frontmatter(newSkill)];
    const commands = loadCommands(newSkill).filter(command => !loadCommands(oldSkill).includes(command));
    if (commands.length) add('load', `runs a command each time it loads: ${names(commands.map(command => short(command, 60)), 2)}`);
    const granted = tools(now).filter(tool => !tools(was).includes(tool));
    if (granted.length) add('permission', `lets your agent use ${names(granted.map(tool => short(tool, 40)))} without asking`);
    if (field(now, 'hooks') && field(now, 'hooks') !== field(was, 'hooks')) add('hook', 'adds or changes a hook');
    const manual = matter => /^true\b/i.test(field(matter, 'disable-model-invocation'));
    if (oldSkill && manual(was) && !manual(now)) add('starts', 'can now start without you asking for it');
  }

  const piped = added(known, latest, text => all(text, PIPED).map(([line]) => line.trim()));
  if (piped.length) add('pipe', `pipes a download into a shell: ${short(piped[0], 80)}`);
  // Switching from `npx` to `bunx` is not a new package.
  const wanted = added(known, latest, packages, item => item.split(' ').at(-1));
  if (wanted.length) add('package', `asks for a new package: ${names(wanted.map(item => short(item, 50)))}`);
  const contacted = added(known, latest, hosts);
  if (contacted.length) add('address', `contacts a new address: ${names(contacted.map(host => short(host, 50)))}`);
  const keys = added(known, latest, text => all(text, KEYS).map(([place]) => place));
  if (keys.length) add('keys', `mentions where keys or settings are kept: ${names(keys)}`);
  if (added(known, latest, encoded).length) add('encoded', 'has a long encoded block');

  for (const { path, text } of latest) {
    const [first] = hiddenCharacters(text);
    const already = before.has(path) && hiddenCharacters(before.get(path).toString()).length >= hiddenCharacters(text).length;
    if (first && !already) add('hidden', `has hidden characters: ${short(path, 60)} line ${first.line}, ${first.code}`);
  }
  return reasons;
}
