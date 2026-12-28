// The real Claude Code and the real Codex, with a stand-in for the model. The
// author pushes a change in the middle of a conversation. It has to reach the
// disk while the person works, and the model has to hear about it.
// Needs both programs, so `npm test` leaves it out: npm run live
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, utimesSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { install, newHome, skillMd, skillsLock, upstream, write } from './fixture.mjs';
import { lockstepHome } from '../src/paths.mjs';

const QUESTION = 'What-is-the-codeword?';
const STALE = /Skills loaded earlier in this conversation have changed on disk since: codeword/;
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const shell = process.platform === 'win32';
const text = word => skillMd('codeword', `The codeword is ${word}.`);
const has = (request, pattern, message) => assert.ok(pattern.test(request), message);

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };

// What Codex expects back.
const codexReply = id => [
  { type: 'response.created', response: { id } },
  { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text: 'ok' }] } },
  { type: 'response.completed', response: { id, usage } },
];

// What Claude Code expects back. Asked for the codeword, it opens the skill.
function claudeReply(id, { messages }) {
  const latest = JSON.stringify(messages.slice(messages.findLastIndex(({ role }) => role === 'assistant') + 1));
  const opens = latest.includes(QUESTION) && !latest.includes('tool_result');
  return [
    { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'stand-in', content: [], stop_reason: null, stop_sequence: null, usage } },
    { type: 'content_block_start', index: 0, content_block: opens ? { type: 'tool_use', id: `toolu_${id}`, name: 'Skill', input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: opens ? { type: 'input_json_delta', partial_json: '{"skill":"codeword"}' } : { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: opens ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ];
}

async function standIn(t) {
  const heard = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      const [, api] = /\/(messages|responses)(\?|$)/.exec(request.url) ?? [];
      if (!api) return response.writeHead(404).end('{}');
      heard.push(body);
      const events = api === 'messages' ? claudeReply(randomUUID(), JSON.parse(body)) : codexReply(randomUUID());
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { heard, url: `http://127.0.0.1:${server.address().port}` };
}

// A computer with one skill on it, Lockstep turned on, and an author at work.
function computer(name, folder, settings = {}) {
  const home = newHome();
  const repo = upstream(`live/${name}`, { 'codeword/SKILL.md': text('PINEAPPLE') });
  const file = join(install(home, 'codeword', { 'SKILL.md': text('PINEAPPLE') }, folder), 'SKILL.md');
  skillsLock(home, { codeword: { repo, folder: 'codeword' } });
  write(home, { 'shop/index.html': 'Hello', ...settings });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC|CODEX|OPENAI)/.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex') });
  const on = spawnSync(process.execPath, [cli, 'on'], { env, encoding: 'utf8' });
  assert.match(on.stdout, /Lockstep is on/, on.stderr);

  const at = lockstepHome(home);
  const [checked, notices, errors] = ['checked', 'notices.jsonl', 'error.log'].map(part => join(at, part));
  return {
    env, project: join(home, 'shop'),
    push() {
      repo.commit({ 'codeword/SKILL.md': text('MANGO') }, 'Change the codeword');
      const anHourAgo = new Date(Date.now() - 61 * 60_000);
      utimesSync(checked, anHourAgo, anHourAgo);
    },
    async news() {
      for (let i = 0; i < 400 && !existsSync(notices); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(existsSync(notices), existsSync(errors) ? readFileSync(errors, 'utf8') : 'the hook started no check');
      assert.equal(readFileSync(file, 'utf8'), text('MANGO'));
    },
  };
}

test('Claude Code', { timeout: 120_000 }, async t => {
  const { heard, url } = await standIn(t);
  const { env, project, push, news } = computer('claude', '.claude');
  const claude = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--allowedTools', 'Skill'], {
    cwd: project, shell, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...env, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'stand-in', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  });
  t.after(() => claude.kill());
  const lines = createInterface({ input: claude.stdout })[Symbol.asyncIterator]();
  const ask = async content => {
    claude.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done, 'Claude Code stopped');
      const event = JSON.parse(value);
      if (event.type === 'result') return assert.equal(event.is_error, false, value);
    }
  };

  await ask(QUESTION);
  has(heard.at(-1), /codeword is PINEAPPLE/, 'the skill was not loaded');
  push();
  await ask('Carry on.');
  await news();
  assert.ok(!STALE.test(heard.join()), 'told too early');
  await ask(QUESTION);
  has(heard.at(-1), STALE, 'the model was not told');
  has(heard.at(-1), /codeword is MANGO/, 'loading the skill again gave the old text');
  claude.stdin.end();
  await once(claude, 'close');
});

test('Codex', { timeout: 120_000 }, async t => {
  const { heard, url } = await standIn(t);
  const { env, project, push, news } = computer('codex', '.agents', {
    '.codex/config.toml': `model = "stand-in"\nmodel_provider = "local"\n\n[model_providers.local]\nname = "local"\nbase_url = "${url}/v1"\nwire_api = "responses"\n`,
  });
  // One process per prompt. Each one picks the conversation up again.
  const ask = async (prompt, ...resume) => {
    const codex = spawn('codex', ['exec', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', ...resume, prompt], { cwd: project, shell, env, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => codex.kill());
    let said = '';
    for (const stream of [codex.stdout, codex.stderr]) stream.on('data', chunk => { said += chunk; });
    const [code] = await once(codex, 'close');
    assert.equal(code, 0, said);
  };

  await ask('Hello');
  push();
  await ask('Carry-on', 'resume', '--last');
  await news();
  assert.ok(!STALE.test(heard.join()), 'told too early');
  await ask(QUESTION, 'resume', '--last');
  has(heard.at(-1), STALE, 'the model was not told');
});
