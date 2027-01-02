#!/usr/bin/env node
// The splitbook command line: splitbook <book file> <command> [arguments].
import { runCli } from '../src/index.js';

process.exitCode = await runCli(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr });
