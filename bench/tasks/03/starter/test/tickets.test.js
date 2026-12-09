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
