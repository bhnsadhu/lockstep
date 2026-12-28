import { names, plural, short } from './text.mjs';

// How results read to a person. The hook, the worker and the commands all say
// things the same way because they all say them from here.

const newest = items => [...new Map(items.map(item => [`${item.kind} ${item.name}`, item])).values()];

export function why({ reasons, conflicts }) {
  if (conflicts?.length) return `you and its author changed the same lines of ${names(conflicts.map(path => short(path, 40)), 2)}`;
  const [first, ...rest] = reasons ?? [];
  if (!first) return 'needs a look';
  return `${first.detail}${rest.length ? `, and ${plural(rest.length, 'more reason')}` : ''}`;
}

// One to four short lines for the top of a session. Commit messages come from
// strangers, so they are shown to you and never handed to your agent.
export function summary(notices, command = 'lockstep') {
  const list = newest(notices);
  const of = kind => list.filter(item => item.kind === kind);
  const lines = [];
  const updated = of('updated');
  const edits = item => (item.kept?.length ? ', your edits kept' : '');
  if (updated.length === 1) {
    const [item] = updated;
    const log = (item.log ?? []).slice(0, 3).map(title => short(title, 60)).join(' · ');
    lines.push(`Lockstep updated ${item.name} (${item.behind ? plural(item.behind, 'change') : 'latest version'}${edits(item)})${log ? `: ${log}` : ''}`);
  } else if (updated.length) {
    lines.push(`Lockstep updated ${plural(updated.length, 'skill')}: ${names(updated.map(item => item.name + (item.kept?.length ? ' (your edits kept)' : '')), 6)}`);
  }
  const waiting = [...of('held'), ...of('conflict')];
  if (waiting.length === 1) lines.push(`An update to the ${waiting[0].name} skill is waiting for you: ${why(waiting[0])}. Run ${command} review`);
  else if (waiting.length) lines.push(`${waiting.length} skill updates are waiting for you: ${names(waiting.map(({ name }) => name), 6)}. Run ${command} review`);
  for (const { name, into } of of('retired').slice(0, 3)) {
    lines.push(`The ${name} skill was ${into ? `made part of ${into}` : 'removed'} by its author. Your copy still works`);
  }
  for (const { version } of of('self')) lines.push(`Lockstep ${version} is out. Get it with: npx github:bhnsadhu/lockstep on`);
  return lines;
}

// The only thing ever said to the agent: which skills it read earlier have
// changed since. Folder names that are not plain are left out, so nothing an
// author wrote can get in here.
export function forAgent(notices, wasLoaded = () => true) {
  const changed = newest(notices.filter(({ kind }) => kind === 'updated')).map(({ name }) => name)
    .filter(name => /^[\w.-]{1,64}$/.test(name) && wasLoaded(name));
  if (!changed.length) return null;
  return `Skills loaded earlier in this conversation have changed on disk since: ${changed.join(', ')}. ` +
    'What you read before is out of date. Load a skill again before using it.';
}
