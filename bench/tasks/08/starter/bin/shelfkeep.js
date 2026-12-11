#!/usr/bin/env node
import { join } from 'node:path';
import { runCli } from '../src/cli/index.js';

process.exitCode = await runCli(process.argv.slice(2), {
  dataDir: process.env.SHELFKEEP_DATA_DIR || join(process.cwd(), '.shelfkeep'),
  stdout: process.stdout,
  stderr: process.stderr,
});
