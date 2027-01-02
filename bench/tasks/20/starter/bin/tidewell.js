#!/usr/bin/env node
import { runCli } from '../src/cli/main.js';

process.exitCode = await runCli(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr });
