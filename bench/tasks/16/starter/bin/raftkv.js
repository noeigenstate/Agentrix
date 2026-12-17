#!/usr/bin/env node
import { runCli } from '../src/cli/commands.js';

process.exitCode = await runCli(process.argv.slice(2));
