import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { applyPlan, pruneHistory } from './apply.mjs';
import { fastForward, head } from './clone.mjs';
import { codeReasons, review } from './gate.mjs';
import { Repo } from './git.mjs';
import { recordInstalled } from './lockfile.mjs';
import { lockstepHome, skillRoots } from './paths.mjs';
import { outline, planUpdate } from './plan.mjs';
import { checkoutAround, findSkills, readSkill } from './skills.mjs';
import { loadState, saveState } from './state.mjs';
import { names, short } from './text.mjs';
import { evidence, locate, sourceTip, successor } from './trace.mjs';

const RETRY_UNKNOWN = 7 * 24 * 60 * 60_000;
const AT_ONCE = 6;
// Trusting a repo lets its code through. These two are never wanted.
const ALWAYS_ASK = new Set(['hidden', 'unsafe']);

const fingerprintOf = local => createHash('sha1')
  .update([...local].map(([path, { sha }]) => `${sha} ${path}`).sort().join('\n')).digest('hex');

// One connection for each repo, however many skills came from it.
class Remote {
  constructor(home) {
    this.home = home;
    this.tips = new Map();
    this.repos = new Map();
  }

  tip(source) {
    const key = JSON.stringify([source.url, source.ref, source.releases]);
    if (!this.tips.has(key)) this.tips.set(key, sourceTip(source));
    return this.tips.get(key);
  }

  async ready(source) {
    const tip = await this.tip(source);
    if (!this.repos.has(source.url)) {
      this.repos.set(source.url, { repo: new Repo(source.url, this.home), turn: Promise.resolve() });
    }
    const entry = this.repos.get(source.url);
    // Two downloads into one folder would trip over each other.
    const turn = entry.turn.then(() => entry.repo.fetch(tip));
    entry.turn = turn.catch(() => {});
    return { repo: entry.repo, tip: { name: tip.name, commit: await turn } };
  }
}

async function inClone(repo, tip, copy) {
  const commit = await head(copy.dir);
  if (!(await repo.contains(commit, tip.commit))) return null;
  const changes = await repo.changes(tip.commit, '');
  const behind = changes.findIndex(change => change.commit === commit);
  const files = new Map([...await repo.files(commit)].map(([path, { sha }]) => [path, sha]));
  return { files, folder: '', commit, changes, behind: behind < 0 ? null : behind };
}

// Tries each place a skill may have come from until its files turn up there.
async function findSource(ctx, copy, local, record, edited) {
  const onRecord = record.source ? [{ ...record.source, tree: record.base?.tree, sure: Boolean(record.base?.tree) }] : [];
  let best = null;
  let failure = null;
  for (const source of [...onRecord, ...await evidence(copy, local, ctx.user)]) {
    try {
      const { repo, tip } = await ctx.remote.ready(source);
      if (source.clone) {
        const found = await inClone(repo, tip, copy);
        return found ? { source, repo, tip, found } : { ahead: true };
      }
      const found = await locate(repo, tip.commit, copy, local, source);
      if (!found) continue;
      const hit = { source: { ...source, folder: found.folder }, repo, tip, found };
      // Edited files match no version exactly, so a skill replaced with
      // another author's could pass for an edit. Check the other leads first.
      if (found.exact || (source.sure && !edited)) return hit;
      best ??= hit;
    } catch (error) {
      failure ??= error;
    }
  }
  // Being offline says nothing about where a skill came from.
  if (!best && failure) throw failure;
  return best;
}

function reasonsFor(copy, local, plan) {
  const read = path => readFileSync(join(copy.dir, path));
  const touched = new Set([...plan.writes, ...plan.deletes].map(({ path }) => path));
  const reasons = review({
    before: new Map([...touched].filter(path => local.has(path)).map(path => [path, read(path)])),
    after: new Map(plan.writes.map(({ path, bytes }) => [path, bytes])),
    same: [...local.keys()].filter(path => !touched.has(path)).map(read),
  });
  if (plan.unsafe.length) {
    reasons.push({ rule: 'unsafe', detail: `has a file name that could land outside the skill: ${names(plan.unsafe.map(path => short(path, 40)))}` });
  }
  return reasons;
}

async function follow(ctx, copy) {
  const record = ctx.state.copies[copy.dir] ?? {};
  const around = checkoutAround(copy, ctx.roots);
  if (around) return { status: 'linked', around };
  if (record.pinned) return { status: 'pinned', source: record.source };

  const local = readSkill(copy.dir);
  const print = fingerprintOf(local);
  const edited = record.print !== print;
  const remember = fields => {
    const { name, source, base, seen, skip, told } = record;
    ctx.state.copies[copy.dir] = { name: name ?? copy.name, source, base, seen, skip, told, print, checked: Date.now(), ...fields };
    return fields;
  };

  if (!ctx.fresh && !edited) {
    const again = ({ status, source, behind, kept, reasons, conflicts, into }) => ({ status, source, behind, kept, reasons, conflicts, into });
    if (record.status === 'unknown' && Date.now() - record.checked < RETRY_UNKNOWN) return again(record);
    const open = ['behind', 'held', 'conflict'].includes(record.status);
    const settled = record.seen && !(open && (ctx.full || (ctx.apply && record.status === 'behind'))) && !ctx.decided.has(copy.dir);
    const moved = settled && record.source.clone && await head(copy.dir) !== record.base.commit;
    if (settled && !moved && (await ctx.remote.tip(record.source)).commit === record.seen) return again(record);
  }

  const hit = await findSource(ctx, copy, local, record, edited);
  if (!hit) return remember({ status: 'unknown', source: undefined, base: undefined, seen: undefined });
  if (hit.ahead) return { status: 'linked', around: copy.dir };

  const { repo, tip, found } = hit;
  const { url, ref, releases, how, clone, pinned } = hit.source;
  let folder = found.folder;
  let behind = found.behind;
  let tree = await repo.treeAt(tip.commit, folder);
  let next = tree ? await repo.files(tree) : new Map();
  const base = { commit: found.commit, tree: found.commit ? await repo.treeAt(found.commit, folder) : hit.source.tree };
  const seen = { source: { url, ref, releases, how, clone, folder }, base, seen: tip.commit };
  if (pinned) return remember({ ...seen, status: 'pinned', behind });

  if (!next.has('SKILL.md')) {
    const heir = await successor(repo, tip.commit, copy, found);
    if (!heir?.moved) return remember({ ...seen, status: 'retired', behind, into: heir ? posix.basename(heir.folder) : null });
    const since = await repo.changes(tip.commit, heir.folder);
    const move = since.findIndex(({ commit }) => commit === found.changes[0]?.commit);
    if (behind !== null) behind += move < 0 ? 0 : move;
    folder = heir.folder;
    tree = await repo.treeAt(tip.commit, folder);
    next = await repo.files(tree);
  }

  const sketch = outline({ local, next, base: new Map([...found.files].map(([path, sha]) => [path, { sha }])) });
  const arrived = { ...seen, source: { ...seen.source, folder }, base: { commit: tip.commit, tree } };
  const details = { behind, tree, tip: tip.commit, from: base.commit, kept: sketch.kept,
    log: found.changes.slice(0, found.behind ?? 0).map(({ commit, time, title }) => ({ commit, time, title })) };
  const upToDate = async () => {
    if (ctx.apply) await recordInstalled(ctx.user, copy, { url, folder, tree, commit: tip.commit });
    return { ...details, ...remember({ ...arrived, status: 'current', behind: 0 }) };
  };
  const nothingIn = (...lists) => lists.every(list => !list.length) && !(clone && base.commit !== tip.commit);
  if (nothingIn(sketch.writes, sketch.deletes, sketch.both, sketch.unsafe)) return upToDate();

  const trusted = ctx.state.trusted.includes(url);
  // Approval covers the version you looked at, not one pushed since.
  const asks = reasons => (ctx.approved.get(copy.dir) === tree ? [] : reasons.filter(({ rule }) => !trusted || ALWAYS_ASK.has(rule)));
  const report = fields => ({ ...details, ...remember({ ...seen, behind, kept: details.kept, ...fields }) });
  if (record.skip === tree && !ctx.decided.has(copy.dir)) return report({ status: 'skipped' });

  // An update that has to wait is not downloaded until you look at it. Some
  // are a hundred megabytes, and file names alone show that they carry code.
  const obvious = asks(codeReasons(sketch.writes.map(({ path }) => ({ path, isNew: !local.has(path) }))));
  if (obvious.length && !ctx.full) return report({ status: 'held', reasons: obvious, tree });

  const plan = await planUpdate({ repo, copy, plan: sketch, tree, side: ctx.side.get(copy.dir), ref: releases ? tip.name : null });
  // Git will not merge into a file with uncommitted edits.
  if (clone) plan.conflicts = sketch.both.map(({ path }) => path);
  Object.assign(details, { plan, kept: plan.kept });
  if (nothingIn(plan.writes, plan.deletes, plan.conflicts, plan.unsafe)) return upToDate();
  const reasons = asks(reasonsFor(copy, local, plan));
  if (plan.conflicts.length) return report({ status: 'conflict', reasons, conflicts: plan.conflicts, tree });
  if (reasons.length) return report({ status: 'held', reasons, tree });
  if (!ctx.apply) return report({ status: 'behind' });

  const step = { home: ctx.home, copy, from: base, to: { commit: tip.commit, tree }, log: details.log };
  const entry = clone
    ? await fastForward({ ...step, from: base.commit, to: tip.commit, name: tip.name })
    : applyPlan({ ...step, plan, local });
  await recordInstalled(ctx.user, copy, { url, folder, tree, commit: tip.commit });
  const result = remember({ ...arrived, status: 'current', behind: 0, skip: undefined, print: fingerprintOf(readSkill(copy.dir)) });
  saveState(ctx.home, ctx.state);
  return { ...details, ...result, behind, status: 'updated', entry: entry.id };
}

async function inTurns(items, work) {
  const queue = items.map((item, i) => [item, i]);
  const results = [];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results[next[1]] = await work(next[0]);
  }));
  return results;
}

// Looks at every skill once. With `apply`, brings the ones that can move by
// themselves up to date. Everything it learns is kept for the next time, so a
// check where nothing changed is one small question to each repo. `full`
// downloads updates that have to wait as well, for someone about to read them.
export async function check({
  user = homedir(), home = lockstepHome(user), apply = false, fresh = false, full = false, only = null,
  approved = new Map(), side = new Map(), onResult = () => {},
} = {}) {
  const roots = skillRoots(user);
  const state = loadState(home);
  const copies = findSkills(roots);
  const decided = new Set([...approved.keys(), ...side.keys()]);
  const ctx = { user, home, apply, fresh, full, approved, side, decided, state, roots, remote: new Remote(home) };
  const results = await inTurns(copies.filter(copy => !only || only.has(copy.dir)), async copy => {
    let result;
    try {
      result = await follow(ctx, copy);
    } catch (error) {
      const { source, behind } = state.copies[copy.dir] ?? {};
      result = { status: 'error', source, behind, error: short(error.message, 160) };
    }
    result = { ...result, copy, name: copy.name };
    onResult(result, copies.length);
    return result;
  });
  // Forget skills that are gone.
  const here = new Set(copies.map(({ dir }) => dir));
  for (const dir of Object.keys(state.copies)) if (!here.has(dir)) delete state.copies[dir];
  saveState(home, state);
  if (apply) pruneHistory(home);
  return results;
}
