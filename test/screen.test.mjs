import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fold } from '../src/screen.mjs';

const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');

test('long lines break between words and keep their indent', () => {
  const line = '  \x1b[32mLockstep is on\x1b[0m for Claude Code. It checks when a session starts and keeps an eye out while you work.';
  const lines = plain(fold(line, 80)).split('\n');
  assert.deepEqual(lines, [
    '  Lockstep is on for Claude Code. It checks when a session starts and keeps an',
    '  eye out while you work.',
  ]);
  assert.ok(fold(line, 80).includes('\x1b[32mLockstep is on\x1b[0m'));
});

test('a command moves to the next line whole', () => {
  const line = '\x1b[2m  It stays like this. To follow its author again:  npx github:bhnsadhu/lockstep unpin break-ui\x1b[0m';
  assert.deepEqual(plain(fold(line, 80)).split('\n'), [
    '  It stays like this. To follow its author again:',
    '  npx github:bhnsadhu/lockstep unpin break-ui',
  ]);
});

test('a point in a list lines up with its first word', () => {
  const line = '  \x1b[33m·\x1b[0m changes code: scripts/impeccable, scripts/impeccable.cmd and scripts/live-browser.js';
  assert.deepEqual(plain(fold(line, 80)).split('\n'), [
    '  · changes code: scripts/impeccable, scripts/impeccable.cmd and',
    '    scripts/live-browser.js',
  ]);
});

test('nothing changes when it fits, when the width is unknown, or when a word is too long to break', () => {
  assert.equal(fold('  short\n\n    also  short', 80), '  short\n\n    also  short');
  assert.equal(fold('x '.repeat(90), undefined), 'x '.repeat(90));
  assert.equal(fold(`  ${'x'.repeat(100)}`, 80), `  ${'x'.repeat(100)}`);
});
