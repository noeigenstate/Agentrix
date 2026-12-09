import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';
import { NotFoundError, ValidationError } from '../src/errors.js';

function createTempService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-02-svc-'));
  const filePath = path.join(dir, 'tickets.json');
  const service = createTicketService(createStore(filePath));
  return { dir, filePath, service };
}

test('creates, lists, and updates tickets', () => {
  const { dir, service } = createTempService();
  try {
    const t = service.createTicket({ title: '完善监控告警', priority: 'high' });
    assert.equal(t.id, 1);
    assert.equal(t.status, 'open');
    assert.deepEqual(t.comments, []);

    const updated = service.updateTicketStatus(t.id, 'in_progress');
    assert.equal(updated.status, 'in_progress');
    assert.equal(service.listTickets({ status: 'in_progress' }).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adds comments and validates input', () => {
  const { dir, service } = createTempService();
  try {
    const t = service.createTicket({ title: '评论测试' });
    const c1 = service.addComment(t.id, { author: '张三', body: '已确认' });
    assert.equal(c1.id, 1);
    assert.equal(service.getTicket(t.id).comments.length, 1);
    assert.throws(() => service.addComment(t.id, { author: '', body: '空作者' }), ValidationError);
    assert.throws(() => service.addComment(42, { author: '张三', body: '无工单' }), NotFoundError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('throws NotFoundError when ticket does not exist', () => {
  const { dir, service } = createTempService();
  try {
    assert.throws(() => service.getTicket(42), NotFoundError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
