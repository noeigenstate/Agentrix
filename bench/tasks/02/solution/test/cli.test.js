import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';

test('CLI add, comment, list, and show work together', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-02-cli-'));
  const dataPath = path.join(dir, 'tickets.json');
  const out = [];
  const err = [];
  const io = { stdout: (s) => out.push(s), stderr: (s) => err.push(s) };

  try {
    assert.equal(runCli(['add', '--data', dataPath, '--title', '补齐文档', '--priority', 'low'], io), 0);
    assert.equal(runCli(['comment', '1', '--data', dataPath, '--author', '王五', '--body', '草稿已完成'], io), 0);
    assert.equal(runCli(['list', '--data', dataPath], io), 0);
    assert.equal(runCli(['show', '1', '--data', dataPath], io), 0);

    assert.equal(err.length, 0);
    assert.match(out[0], /#1/);
    assert.match(out[1], /#1/);
    assert.match(out[2], /补齐文档/);
    assert.match(out[3], /草稿已完成/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
