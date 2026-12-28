// Writes the history that the website's wall of frames shows.
//
//   node study/site.mjs
//
// Every update each of these skills received in the last 90 days, by date and
// title, straight from git. One frame on the wall is one line of this file.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Repo, remoteTip, repoUrl } from '../src/git.mjs';
import { short } from '../src/text.mjs';
import { folderNamed } from './folder.mjs';

const DAYS = 90;
const SKILLS = [
  ['find-skills', 'vercel-labs/skills'],
  ['frontend-design', 'anthropics/skills'],
  ['agent-browser', 'vercel-labs/agent-browser'],
  ['emil-design-eng', 'emilkowalski/skills'],
  ['remotion-best-practices', 'remotion-dev/skills'],
  ['stripe-best-practices', 'stripe/ai'],
  ['cloudflare', 'cloudflare/skills'],
  ['impeccable', 'pbakaus/impeccable'],
];
const cache = process.env.STUDY_CACHE ?? join(tmpdir(), 'lockstep-study');
const today = Math.floor(Date.now() / 86_400_000);

const skills = [];
for (const [name, source] of SKILLS) {
  const repo = new Repo(repoUrl(source), cache);
  const commit = await repo.fetch(await remoteTip(repo.url));
  const updates = (await repo.changes(commit, await folderNamed(repo, commit, name)))
    // The commit that first added the skill is not an update to it.
    .filter(({ files }) => !files.some(({ path, before }) => path === 'SKILL.md' && !before))
    .map(({ time, title }) => [today - Math.floor(time / 86_400), short(title, 72)])
    .filter(([ago]) => ago <= DAYS);
  skills.push({ name, source, updates });
  console.log(name, updates.length, updates.slice(0, 3));
}
const day = new Date(today * 86_400_000).toISOString().slice(0, 10);
writeFileSync(fileURLToPath(new URL('../site/skills.js', import.meta.url)),
  `// Written by study/site.mjs. Each update is [days before ${day}, title].\nexport const counted = '${day}';\nexport const skills = ${JSON.stringify(skills, null, 1)};\n`);
