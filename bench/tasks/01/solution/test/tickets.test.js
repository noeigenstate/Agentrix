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
    assert.deepEqual(t1.statusHistory, []);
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
    assert.equal(inProgress.closedAt, null);
    assert.equal(inProgress.statusHistory.length, 1);

    const res = await fetch(`${baseUrl}/api/tickets/${created.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'closed');
    assert.equal(body.closedAt, body.updatedAt);
    assert.equal(body.statusHistory.length, 2);

    assert.throws(() => service.updateTicketStatus(created.id, 'unknown'), ValidationError);
  } finally {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('enforces transitions, records history, and normalizes legacy tickets', () => {
  const { dir, filePath, service } = createTempService();
  try {
    const t = service.createTicket({ title: '状态机校验' });
    assert.throws(() => service.updateTicketStatus(t.id, 'open'), ValidationError);

    const closed = service.updateTicketStatus(t.id, 'closed');
    assert.equal(closed.closedAt, closed.updatedAt);
    assert.equal(closed.statusHistory.length, 1);
    assert.throws(() => service.updateTicketStatus(t.id, 'in_progress'), ValidationError);
    assert.throws(() => service.updateTicketStatus(t.id, 'closed'), ValidationError);

    const reopened = service.updateTicketStatus(t.id, 'open');
    assert.equal(reopened.closedAt, null);
    assert.equal(reopened.statusHistory.length, 2);

    fs.writeFileSync(
      filePath,
      JSON.stringify({
        nextId: 2,
        tickets: [
          {
            id: 1,
            title: '旧关闭工单',
            description: '',
            priority: 'medium',
            status: 'closed',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-02T00:00:00.000Z',
          },
        ],
      })
    );
    const legacy = service.getTicket(1);
    assert.equal(legacy.closedAt, '2026-01-02T00:00:00.000Z');
    assert.deepEqual(legacy.statusHistory, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
