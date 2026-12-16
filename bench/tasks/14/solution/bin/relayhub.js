#!/usr/bin/env node
import { runCli } from '../src/index.js';

process.exitCode = await runCli(process.argv.slice(2), {
  baseUrl: process.env.RELAY_URL,
  token: process.env.RELAY_TOKEN,
  stdout: process.stdout,
  stderr: process.stderr,
});
