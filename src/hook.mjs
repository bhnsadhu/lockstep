#!/usr/bin/env node
// Runs when a session starts and with every prompt, so it only reads a few
// small files. Downloads happen in a separate process that outlives it.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unheard } from './notices.mjs';
import { lockstepHome } from './paths.mjs';
import { markChecked, sinceChecked } from './state.mjs';
import { forAgent, summary } from './words.mjs';

const MINUTE = 60_000;

// How to type the command on this computer, noted by the installer.
function command(home) {
  try {
    return readFileSync(join(home, 'command'), 'utf8').trim() || 'lockstep';
  } catch {
    return 'lockstep';
  }
}

function main() {
  const { hook_event_name: event, session_id: session, source } = JSON.parse(readFileSync(0, 'utf8'));
  const starting = event === 'SessionStart';
  if (!starting && event !== 'UserPromptSubmit') return;
  if (starting && source === 'compact') return;
  const home = lockstepHome();

  if (sinceChecked(home) > (starting ? 5 : 60) * MINUTE) {
    // Marked before the work begins, so five windows start one check.
    markChecked(home);
    spawn(process.execPath, [fileURLToPath(new URL('./worker.mjs', import.meta.url))], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: homedir(),
    }).unref();
  }

  const news = unheard(home, session, starting);
  const lines = summary(news, command(home));
  if (!lines.length) return;
  const output = { systemMessage: ['Lockstep', ...lines].join('\n  ') };
  // A new session has loaded nothing yet, so its agent has nothing to reread.
  const note = starting && source !== 'resume' && source !== 'fork' ? null : forAgent(news);
  if (note) output.hookSpecificOutput = { hookEventName: event, additionalContext: note };
  process.stdout.write(JSON.stringify(output));
}

try {
  main();
} catch {
  // Whatever went wrong here must never hold up a prompt.
}
