#!/usr/bin/env node
// Starts the timelog service. TIMELOG_FILE is the data file, PORT the port.
import { startServer } from '../src/server.js';

const file = process.env.TIMELOG_FILE ?? 'data/timelog.json';
const server = await startServer({ file, port: Number(process.env.PORT ?? 4300) });
console.log(`timelog listening on http://127.0.0.1:${server.address().port}`);
