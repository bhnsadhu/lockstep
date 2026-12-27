import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Everything Lockstep writes for itself lives in this one folder.
export function lockstepHome(home = homedir()) {
  const custom = process.env.LOCKSTEP_HOME;
  return custom && isAbsolute(custom) ? custom : join(home, '.lockstep');
}

function configDir(variable, fallback, home) {
  const custom = process.env[variable];
  return custom && isAbsolute(custom) ? custom : join(home, fallback);
}

export const claudeDir = (home = homedir()) => configDir('CLAUDE_CONFIG_DIR', '.claude', home);
export const codexDir = (home = homedir()) => configDir('CODEX_HOME', '.codex', home);

// The personal skill folders of the tools that read SKILL.md. Project folders
// are left out on purpose: those files are committed and change by pull request.
export function skillRoots(home = homedir()) {
  return [
    join(claudeDir(home), 'skills'),
    join(home, '.agents', 'skills'),
    join(codexDir(home), 'skills'),
    join(home, '.cursor', 'skills'),
    join(home, '.gemini', 'skills'),
    join(home, '.copilot', 'skills'),
    join(configDir('XDG_CONFIG_HOME', '.config', home), 'opencode', 'skills'),
    join(home, '.codeium', 'windsurf', 'skills'),
  ];
}

// The `skills` CLI and `gh skill` record what they installed in the same file.
export function skillsLockPath(home = homedir()) {
  const state = process.env.XDG_STATE_HOME;
  return state ? join(state, 'skills', '.skill-lock.json') : join(home, '.agents', '.skill-lock.json');
}
