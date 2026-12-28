import { posix } from 'node:path';
import { frontmatter } from '../src/trace.mjs';

// The folder of a skill today, found by the name in its SKILL.md.
export async function folderNamed(repo, commit, name) {
  const found = [];
  for (const [path, { sha }] of await repo.files(`${commit}^{tree}`)) {
    if (posix.basename(path) === 'SKILL.md') found.push({ folder: path === 'SKILL.md' ? '' : posix.dirname(path), sha });
  }
  const contents = await repo.read(found.map(({ sha }) => sha));
  const named = found.filter(({ folder, sha }) => posix.basename(folder) === name ||
    /^name:[ \t]*['"]?([^'"\r\n]+?)['"]?[ \t]*$/m.exec(frontmatter(contents.get(sha).toString()))?.[1] === name);
  // Repos often ship one skill in several tool folders. Follow the shortest.
  return named.sort((a, b) => a.folder.length - b.folder.length)[0]?.folder;
}
