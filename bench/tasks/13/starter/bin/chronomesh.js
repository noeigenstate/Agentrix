#!/usr/bin/env node
// The chronomesh command line. CHRONOMESH_DATA_DIR is the data folder unless --data-dir is given;
// CHRONOMESH_KEYS holds the signing keys as `kid=secret,kid2=secret2` and CHRONOMESH_ACTIVE_KID picks the one to sign with.
import { runCli } from '../src/cli/main.js';
import { systemClock } from '../src/core/clock.js';

const masterKeys = {};
for (const pair of (process.env.CHRONOMESH_KEYS ?? '').split(',')) {
  const at = pair.indexOf('=');
  if (at > 0) masterKeys[pair.slice(0, at).trim()] = pair.slice(at + 1);
}

process.exitCode = await runCli(process.argv.slice(2), {
  dataDir: process.env.CHRONOMESH_DATA_DIR,
  masterKeys,
  activeKid: process.env.CHRONOMESH_ACTIVE_KID ?? Object.keys(masterKeys)[0],
  clock: systemClock,
  stdout: process.stdout,
  stderr: process.stderr,
});
