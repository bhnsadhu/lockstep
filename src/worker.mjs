#!/usr/bin/env node
// The real work, started by the hook and left to run on its own.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lockstepHome } from './paths.mjs';
import { inBackground } from './background.mjs';

const home = lockstepHome();
try {
  await inBackground({ home });
} catch (error) {
  // Nobody is watching this process, so leave a note for `lockstep`.
  writeFileSync(join(home, 'error.log'), `${new Date().toISOString()} ${error.stack}\n`);
}
