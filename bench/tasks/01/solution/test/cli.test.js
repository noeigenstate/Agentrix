import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';

test('CLI add, list, show, and status enforce transition rules', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-01-cli-'));
  const dataPath = path.join(dir, 'tickets.json');
  const out = [];
  const err = [];
  const io = { stdout: (s) => out.push(s), stderr: (s) => err.push(s) };

  try {
    assert.equal(runCli(['add', '--data', dataPath, '--title', '核对配置', '--priority', 'high'], io), 0);
    assert.equal(runCli(['list', '--data', dataPath], io), 0);
    assert.equal(runCli(['show', '1', '--data', dataPath], io), 0);
    assert.equal(runCli(['status', '1', 'closed', '--data', dataPath], io), 0);

    const closed = createTicketService(createStore(dataPath)).getTicket(1);
    assert.equal(closed.closedAt, closed.updatedAt);
    assert.equal(closed.statusHistory.length, 1);

    assert.equal(runCli(['status', '1', 'in_progress', '--data', dataPath], io), 1);
    assert.equal(err.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
