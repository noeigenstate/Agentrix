import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';
import { createServer } from '../src/server.js';
import { NotFoundError, ValidationError } from '../src/errors.js';

function createTempService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-01-'));
  const filePath = path.join(dir, 'tickets.json');
  const service = createTicketService(createStore(filePath));
  return { dir, filePath, service };
}

test('creates and lists tickets with filters', () => {
  const { dir, service } = createTempService();
  try {
    const t1 = service.createTicket({ title: '登录页样式错位', priority: 'high' });
    const t2 = service.createTicket({ title: '导出报表缺少表头', priority: 'low' });

    assert.equal(t1.id, 1);
    assert.equal(t1.status, 'open');
    assert.equal(t1.closedAt, null);
    assert.equal(t2.id, 2);

    const highOnly = service.listTickets({ priority: 'high' });
    assert.equal(highOnly.length, 1);
    assert.equal(highOnly[0].id, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getTicket throws NotFoundError for missing id', () => {
  const { dir, service } = createTempService();
  try {
    assert.throws(() => service.getTicket(999), NotFoundError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updates ticket status via service and HTTP API', async () => {
  const { dir, service } = createTempService();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const created = service.createTicket({ title: '修复回调超时' });
    const inProgress = service.updateTicketStatus(created.id, 'in_progress');
    assert.equal(inProgress.status, 'in_progress');

    const res = await fetch(`${baseUrl}/api/tickets/${created.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'closed');

    assert.throws(() => service.updateTicketStatus(created.id, 'unknown'), ValidationError);
  } finally {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
