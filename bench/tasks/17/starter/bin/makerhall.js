#!/usr/bin/env node
// The makerhall command line: makerhall <data folder> <command> [arguments].
import { runCli } from '../src/index.js';

process.exitCode = await runCli(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr });
