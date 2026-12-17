#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { openDatabase, VaultError } from '../src/index.js';

const [dir, ...args] = process.argv.slice(2);
const json = args[0] === '--json' || args.at(-1) === '--json';
if (json) args.splice(args[0] === '--json' ? 0 : -1, 1);
const [source, input] = args;

function run() {
  let sql;
  try {
    sql = source === '-c' ? input : readFileSync(source === '-f' ? input : 0, 'utf8');
  } catch (error) {
    throw new VaultError('IO_ERROR', error.message);
  }
  const db = openDatabase(dir);
  try {
    return db.execMany(sql);
  } finally {
    db.close();
  }
}

let results = [];
const validSource = args.length === 0 || (args.length === 2 && (source === '-c' || (source === '-f' && input !== '')));
if (!dir || dir.startsWith('-') || !validSource) {
  console.error('Usage: vaultdb <dir> [--json] [-c sql | -f file]');
  process.exitCode = 2;
} else {
  try {
    results = run();
  } catch (error) {
    if (!(error instanceof VaultError)) throw error;
    console.error(`ERROR [${error.code}]: ${error.message}`);
    process.exitCode = 1;
  }
}

if (json) console.log(JSON.stringify(results));
else if (!process.exitCode) console.log(JSON.stringify(results, null, 2));
