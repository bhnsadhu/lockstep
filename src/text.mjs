// Text from other people's repos ends up in your terminal. Control characters
// are dropped so a file name or commit message cannot move the cursor, and
// characters you cannot see are spelled out.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/u;
const JOINER = /[\u200c-\u200f]/;

const code = char => `<U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`;

export const clean = text => String(text).replace(CONTROL, '').replace(new RegExp(INVISIBLE, 'gu'), code);
export const short = (text, max = 72) => {
  const flat = clean(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
};

// What a commit did, in the author's words. "Merge pull request #81 from
// someone/branch" says nothing, but GitHub puts the real title under it.
export function title(subject, body = '') {
  const merge = /^Merge (pull request|branch|remote)\b/.test(subject) && short(body.trim().split('\n')[0]);
  const text = (merge || short(subject))
    .replace(/^(feat|fix|docs?|chore|refactor|style|perf|test|build|ci|revert|release)(\([^)]*\))?!?:\s*/i, '')
    .replace(/\s*\(#\d+\)$/, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function names(list, max = 3) {
  if (list.length <= max) return list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
  return `${list.slice(0, max).join(', ')} and ${list.length - max} more`;
}

export const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Hidden characters with the line they are on. Joiners are normal inside
// emoji and in scripts such as Persian, so those only count between plain
// letters. A byte order mark only counts away from the start of the file.
export function hiddenCharacters(text) {
  const found = [];
  if (!INVISIBLE.test(text)) return found;
  let line = 1;
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    if (char === '\n') line += 1;
    if (!INVISIBLE.test(char) || (char === '\ufeff' && i === 0)) continue;
    const plain = other => other === undefined || other.codePointAt(0) < 0x250;
    if (JOINER.test(char) && !(plain(chars[i - 1]) && plain(chars[i + 1]))) continue;
    found.push({ line, code: code(char) });
  }
  return found;
}
