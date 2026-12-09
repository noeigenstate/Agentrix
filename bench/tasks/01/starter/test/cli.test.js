import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';

test('CLI add, list, show, and status work together', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-01-cli-'));
  const dataPath = path.join(dir, 'tickets.json');
  const out = [];
  const err = [];
  const io = { stdout: (s) => out.push(s), stderr: (s) => err.push(s) };

  try {
    assert.equal(runCli(['add', '--data', dataPath, '--title', '核对配置', '--priority', 'high'], io), 0);
    assert.equal(runCli(['list', '--data', dataPath], io), 0);
    assert.equal(runCli(['show', '1', '--data', dataPath], io), 0);
    assert.equal(runCli(['status', '1', 'in_progress', '--data', dataPath], io), 0);

    assert.equal(err.length, 0);
    assert.match(out[0], /#1/);
    assert.match(out[1], /核对配置/);
    assert.match(out[2], /工单 #1/);
    assert.match(out[3], /in_progress/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
