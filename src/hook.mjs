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

// Whether this conversation has read a skill, going by its transcript. When
// that cannot be told, assume it has.
function reader(transcript, tool) {
  let text = null;
  return name => {
    if (tool !== 'claude') return true;
    try {
      text ??= readFileSync(transcript, 'utf8');
    } catch {
      return true;
    }
    const plain = name.replace(/[.]/g, '\\$&');
    return new RegExp(`"skill":\\s*"${plain}"|<command-name>/${plain}<|[\\\\/]skills[\\\\/]+${plain}(\\\\n|[\\\\/]+SKILL\\.md)`).test(text);
  };
}

function main() {
  const { hook_event_name: event, session_id: session, source, transcript_path: transcript } = JSON.parse(readFileSync(0, 'utf8'));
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
  const note = forAgent(news, reader(transcript, process.argv[2]));
  if (note) output.hookSpecificOutput = { hookEventName: event, additionalContext: note };
  process.stdout.write(JSON.stringify(output));
}

try {
  main();
} catch {
  // Whatever went wrong here must never hold up a prompt.
}
