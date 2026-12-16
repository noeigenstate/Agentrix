#!/usr/bin/env node
// The timelog command line. TIMELOG_URL is the service address.
import { createClient } from '../src/client/apiClient.js';
import { runCli } from '../src/cli/main.js';

const client = createClient(process.env.TIMELOG_URL ?? 'http://127.0.0.1:4300');
process.exitCode = await runCli(process.argv.slice(2), { client, stdout: process.stdout, stderr: process.stderr });
