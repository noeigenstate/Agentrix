#!/usr/bin/env node
import { runCli } from '../src/cli.js';

process.exitCode = await runCli(process.argv.slice(2), { out: process.stdout, err: process.stderr });
