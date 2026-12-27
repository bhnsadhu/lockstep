import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Left behind by tools and operating systems. Never part of a skill.
const LITTER = new Set(['.git', '.DS_Store', 'Thumbs.db', 'node_modules', '__pycache__', '.venv', 'venv']);
const MAX_FILES = 5000;
const MAX_BYTES = 64 * 1024 * 1024;

// Git names a file by the SHA-1 of a short header and its bytes. Hashing local
// files the same way lets one string comparison answer "is this their file?".
export function blobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

export const isText = bytes => !bytes.subarray(0, 8000).includes(0);

function toLf(bytes) {
  return isText(bytes) && bytes.includes('\r\n')
    ? Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
    : null;
}

export const toCrlf = bytes =>
  Buffer.from(bytes.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1');

// A file saved with Windows line endings is still the author's file.
export function fingerprint(bytes) {
  const lf = toLf(bytes);
  return lf ? { sha: blobSha(bytes), lf: blobSha(lf) } : { sha: blobSha(bytes) };
}

export const matches = (file, sha) => Boolean(file) && (file.sha === sha || file.lf === sha);

// Skill folders one level below each root, once each even when several tools
// link to the same folder.
export function findSkills(roots) {
  const found = new Map();
  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const place = join(root, entry.name);
      let dir;
      try {
        dir = realpathSync(place);
        if (!statSync(join(dir, 'SKILL.md')).isFile()) continue;
      } catch {
        continue;
      }
      const seen = found.get(dir);
      if (seen) seen.places.push(place);
      else found.set(dir, { dir, name: entry.name, places: [place] });
    }
  }
  return [...found.values()];
}

// Every file in the folder as path -> fingerprint, with forward slashes.
export function readSkill(dir) {
  const files = new Map();
  let total = 0;
  const walk = (folder, prefix) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (LITTER.has(entry.name) || entry.name.endsWith('.pyc')) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(path, prefix + entry.name + '/');
      } else if (entry.isFile()) {
        total += lstatSync(path).size;
        if (files.size >= MAX_FILES || total > MAX_BYTES) throw new Error('This folder is too big to be a skill.');
        files.set(prefix + entry.name, fingerprint(readFileSync(path)));
      }
    }
  };
  walk(dir, '');
  return files;
}

// A link into a repo you work in is your checkout, not an install.
export function checkoutAround(copy, roots) {
  const inRoot = roots.some(root => {
    try {
      return dirname(copy.dir) === realpathSync(root);
    } catch {
      return false;
    }
  });
  if (inRoot) return null;
  for (let dir = copy.dir; dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
  }
  return null;
}

export const isClone = dir => existsSync(join(dir, '.git'));
export const skillName = copy => basename(copy.places[0]);
