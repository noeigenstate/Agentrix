#!/usr/bin/env node
// The depotflow command line. DEPOTFLOW_DATA_DIR is the data folder unless --data-dir is given.
import { runCli } from '../src/cli/main.js';

process.exitCode = await runCli(process.argv.slice(2), {
  dataDir: process.env.DEPOTFLOW_DATA_DIR,
  now: () => new Date(),
  stdout: process.stdout,
  stderr: process.stderr,
});
