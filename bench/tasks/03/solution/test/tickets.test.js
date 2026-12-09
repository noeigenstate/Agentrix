import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';
import { NotFoundError, ValidationError } from '../src/errors.js';

async function createTempService() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desklog-03-svc-'));
  const filePath = path.join(dir, 'tickets.json');
  const service = createTicketService(createStore(filePath));
  return { dir, filePath, service };
}

test('creates, updates, lists, and deletes tickets sequentially', async () => {
  const { dir, service } = await createTempService();
  try {
    const t1 = await service.createTicket({ title: '修复支付重试', priority: 'high' });
    const t2 = await service.createTicket({ title: '调整分页默认值', priority: 'low' });
    assert.equal(t1.id, 1);
    assert.equal(t2.id, 2);

    const updated = await service.updateTicketStatus(t1.id, 'in_progress');
    assert.equal(updated.status, 'in_progress');

    const removed = await service.deleteTicket(t2.id);
    assert.equal(removed.id, 2);

    const list = await service.listTickets();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('validates inputs and missing records', async () => {
  const { dir, service } = await createTempService();
  try {
    await assert.rejects(() => service.createTicket({ title: '  ' }), ValidationError);
    await assert.rejects(() => service.getTicket(999), NotFoundError);
    await assert.rejects(() => service.deleteTicket(999), NotFoundError);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('handles concurrent creates and mutations without losing updates', async () => {
  const { dir, filePath, service } = await createTempService();
  try {
    const created = await Promise.all(
      Array.from({ length: 15 }, (_, i) => service.createTicket({ title: `并发-${i + 1}` }))
    );
    assert.equal(new Set(created.map((t) => t.id)).size, 15);

    await Promise.all([
      service.updateTicketStatus(1, 'closed'),
      service.deleteTicket(2),
      service.createTicket({ title: '并发追加' }),
    ]);

    const reloaded = await createTicketService(createStore(filePath)).listTickets();
    assert.equal(reloaded.length, 15);
    assert.equal(reloaded.find((t) => t.id === 1)?.status, 'closed');
    assert.equal(reloaded.find((t) => t.id === 2), undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinates concurrent writes across separate store instances for the same file', async () => {
  const { dir, filePath, service: serviceA } = await createTempService();
  const serviceB = createTicketService(createStore(filePath));
  try {
    const created = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => serviceA.createTicket({ title: `A-${i + 1}` })),
      ...Array.from({ length: 10 }, (_, i) => serviceB.createTicket({ title: `B-${i + 1}` })),
    ]);
    assert.equal(new Set(created.map((t) => t.id)).size, 20);

    const reloaded = await createTicketService(createStore(filePath)).listTickets();
    assert.equal(reloaded.length, 20);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
