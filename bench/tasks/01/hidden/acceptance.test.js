import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';
import { createServer } from '../src/server.js';
import { runCli } from '../src/cli.js';
import { NotFoundError, ValidationError } from '../src/errors.js';

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-01-hidden-'));
  const filePath = path.join(dir, 'tickets.json');
  const service = createTicketService(createStore(filePath));
  return { dir, filePath, service };
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && value.includes('T');
}

function createCliIo() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
  };
}

test('open -> in_progress -> open keeps closedAt null and appends statusHistory', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '检查权限配置' });
    assert.equal(t.closedAt, null);
    assert.deepEqual(t.statusHistory, []);

    const p1 = service.updateTicketStatus(t.id, 'in_progress');
    assert.equal(p1.status, 'in_progress');
    assert.equal(p1.closedAt, null);
    assert.deepEqual(p1.statusHistory, [{ from: 'open', to: 'in_progress', at: p1.updatedAt }]);

    const p2 = service.updateTicketStatus(t.id, 'open');
    assert.equal(p2.status, 'open');
    assert.equal(p2.closedAt, null);
    assert.deepEqual(p2.statusHistory, [
      { from: 'open', to: 'in_progress', at: p1.updatedAt },
      { from: 'in_progress', to: 'open', at: p2.updatedAt },
    ]);

    const reloaded = createTicketService(createStore(filePath)).getTicket(t.id);
    assert.equal(reloaded.status, 'open');
    assert.equal(reloaded.closedAt, null);
    assert.deepEqual(reloaded.statusHistory, p2.statusHistory);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('open -> closed sets closedAt equal to updatedAt, appends statusHistory, and persists', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '清理过期日志' });
    const closed = service.updateTicketStatus(t.id, 'closed');

    assert.equal(closed.status, 'closed');
    assert.equal(isIsoTimestamp(closed.closedAt), true);
    assert.equal(closed.closedAt, closed.updatedAt);
    assert.deepEqual(closed.statusHistory, [{ from: 'open', to: 'closed', at: closed.updatedAt }]);

    const reloaded = createTicketService(createStore(filePath)).getTicket(t.id);
    assert.equal(reloaded.status, 'closed');
    assert.equal(reloaded.closedAt, closed.closedAt);
    assert.deepEqual(reloaded.statusHistory, closed.statusHistory);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('in_progress -> closed -> open resets closedAt to null while preserving statusHistory', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '修复缓存失效' });
    const p1 = service.updateTicketStatus(t.id, 'in_progress');
    const closed = service.updateTicketStatus(t.id, 'closed');
    assert.equal(isIsoTimestamp(closed.closedAt), true);
    assert.equal(closed.closedAt, closed.updatedAt);

    const reopened = service.updateTicketStatus(t.id, 'open');
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.closedAt, null);
    assert.deepEqual(reopened.statusHistory, [
      { from: 'open', to: 'in_progress', at: p1.updatedAt },
      { from: 'in_progress', to: 'closed', at: closed.updatedAt },
      { from: 'closed', to: 'open', at: reopened.updatedAt },
    ]);

    const reloaded = createTicketService(createStore(filePath)).getTicket(t.id);
    assert.equal(reloaded.status, 'open');
    assert.equal(reloaded.closedAt, null);
    assert.deepEqual(reloaded.statusHistory, reopened.statusHistory);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closed -> in_progress throws ValidationError without mutating stored ticket or history', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '归档工单' });
    const closed = service.updateTicketStatus(t.id, 'closed');
    const rawBefore = fs.readFileSync(filePath, 'utf8');

    assert.throws(() => service.updateTicketStatus(t.id, 'in_progress'), ValidationError);

    const after = service.getTicket(t.id);
    assert.equal(after.status, 'closed');
    assert.equal(after.closedAt, closed.closedAt);
    assert.equal(after.updatedAt, closed.updatedAt);
    assert.deepEqual(after.statusHistory, closed.statusHistory);
    assert.equal(fs.readFileSync(filePath, 'utf8'), rawBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('same-status transitions throw ValidationError and leave data unchanged', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '验证重复状态' });

    const openRaw = fs.readFileSync(filePath, 'utf8');
    assert.throws(() => service.updateTicketStatus(t.id, 'open'), ValidationError);
    assert.equal(fs.readFileSync(filePath, 'utf8'), openRaw);

    service.updateTicketStatus(t.id, 'in_progress');
    const progRaw = fs.readFileSync(filePath, 'utf8');
    assert.throws(() => service.updateTicketStatus(t.id, 'in_progress'), ValidationError);
    assert.equal(fs.readFileSync(filePath, 'utf8'), progRaw);

    service.updateTicketStatus(t.id, 'closed');
    const closedRaw = fs.readFileSync(filePath, 'utf8');
    assert.throws(() => service.updateTicketStatus(t.id, 'closed'), ValidationError);
    assert.equal(fs.readFileSync(filePath, 'utf8'), closedRaw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid status names and missing ticket throw expected errors', () => {
  const { dir, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '边界校验' });

    for (const badStatus of ['archived', '', null, undefined, 123]) {
      assert.throws(() => service.updateTicketStatus(t.id, badStatus), ValidationError);
    }
    assert.throws(() => service.updateTicketStatus(999, 'closed'), NotFoundError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy tickets without closedAt or statusHistory normalize on service and HTTP reads', async () => {
  const { dir, filePath, service } = createTempEnv();
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        nextId: 5,
        tickets: [
          {
            id: 1,
            title: '旧关闭无字段',
            description: '',
            priority: 'medium',
            status: 'closed',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-02T03:04:05.000Z',
          },
          {
            id: 2,
            title: '旧关闭空字段',
            description: '',
            priority: 'low',
            status: 'closed',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-03T06:07:08.000Z',
            closedAt: null,
          },
          {
            id: 3,
            title: '旧关闭保留原值',
            description: '',
            priority: 'high',
            status: 'closed',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-04T09:10:11.000Z',
            closedAt: '2026-01-04T08:00:00.000Z',
          },
          {
            id: 4,
            title: '旧进行中',
            description: '',
            priority: 'medium',
            status: 'in_progress',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-05T00:00:00.000Z',
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t1 = service.getTicket(1);
    assert.equal(t1.closedAt, '2026-01-02T03:04:05.000Z');
    assert.deepEqual(t1.statusHistory, []);

    const t2 = service.getTicket(2);
    assert.equal(t2.closedAt, '2026-01-03T06:07:08.000Z');
    assert.deepEqual(t2.statusHistory, []);

    const t3 = service.getTicket(3);
    assert.equal(t3.closedAt, '2026-01-04T08:00:00.000Z');
    assert.deepEqual(t3.statusHistory, []);

    const t4 = service.getTicket(4);
    assert.equal(t4.closedAt, null);
    assert.deepEqual(t4.statusHistory, []);

    const listed = service.listTickets();
    assert.equal(listed[0].closedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(listed[1].closedAt, '2026-01-03T06:07:08.000Z');
    assert.equal(listed[2].closedAt, '2026-01-04T08:00:00.000Z');
    assert.equal(listed[3].closedAt, null);

    const httpDetail = await (await fetch(`${baseUrl}/api/tickets/1`)).json();
    assert.equal(httpDetail.closedAt, '2026-01-02T03:04:05.000Z');
    assert.deepEqual(httpDetail.statusHistory, []);

    const httpList = await (await fetch(`${baseUrl}/api/tickets`)).json();
    assert.equal(httpList.find((item) => item.id === 2).closedAt, '2026-01-03T06:07:08.000Z');
    assert.deepEqual(httpList.find((item) => item.id === 4).statusHistory, []);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updating a legacy closed ticket starts statusHistory cleanly and enforces rules', () => {
  const { dir, filePath, service } = createTempEnv();
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      nextId: 2,
      tickets: [
        {
          id: 1,
          title: '历史关闭工单',
          description: '',
          priority: 'high',
          status: 'closed',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    }),
    'utf8'
  );

  try {
    assert.throws(() => service.updateTicketStatus(1, 'in_progress'), ValidationError);

    const reopened = service.updateTicketStatus(1, 'open');
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.closedAt, null);
    assert.deepEqual(reopened.statusHistory, [{ from: 'closed', to: 'open', at: reopened.updatedAt }]);

    const reloaded = createTicketService(createStore(filePath)).getTicket(1);
    assert.equal(reloaded.closedAt, null);
    assert.deepEqual(reloaded.statusHistory, reopened.statusHistory);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP PATCH /api/tickets/:id/status returns 200 and updates closedAt and statusHistory', async () => {
  const { dir, service } = createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t = service.createTicket({ title: '接口流转验证' });

    const closeRes = await fetch(`${baseUrl}/api/tickets/${t.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    });
    assert.equal(closeRes.status, 200);
    const closedBody = await closeRes.json();
    assert.equal(closedBody.status, 'closed');
    assert.equal(isIsoTimestamp(closedBody.closedAt), true);
    assert.equal(closedBody.closedAt, closedBody.updatedAt);
    assert.deepEqual(closedBody.statusHistory, [
      { from: 'open', to: 'closed', at: closedBody.updatedAt },
    ]);

    const reopenRes = await fetch(`${baseUrl}/api/tickets/${t.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'open' }),
    });
    assert.equal(reopenRes.status, 200);
    const reopenedBody = await reopenRes.json();
    assert.equal(reopenedBody.status, 'open');
    assert.equal(reopenedBody.closedAt, null);
    assert.deepEqual(reopenedBody.statusHistory, [
      { from: 'open', to: 'closed', at: closedBody.updatedAt },
      { from: 'closed', to: 'open', at: reopenedBody.updatedAt },
    ]);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP PATCH returns 400 on invalid transitions and 404 on missing ticket', async () => {
  const { dir, service } = createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t = service.createTicket({ title: '接口错误码验证' });

    const sameOpen = await fetch(`${baseUrl}/api/tickets/${t.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'open' }),
    });
    assert.equal(sameOpen.status, 400);
    assert.deepEqual(service.getTicket(t.id).statusHistory, []);

    const closed = service.updateTicketStatus(t.id, 'closed');
    const closedToProg = await fetch(`${baseUrl}/api/tickets/${t.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'in_progress' }),
    });
    assert.equal(closedToProg.status, 400);
    assert.equal(service.getTicket(t.id).status, 'closed');
    assert.deepEqual(service.getTicket(t.id).statusHistory, closed.statusHistory);

    const missingRes = await fetch(`${baseUrl}/api/tickets/404/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    });
    assert.equal(missingRes.status, 404);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI status command updates closedAt, records statusHistory, and handles reopen', () => {
  const { dir, filePath, service } = createTempEnv();
  const { err, io } = createCliIo();
  try {
    const t = service.createTicket({ title: '命令行流转' });

    assert.equal(runCli(['status', String(t.id), 'in_progress', '--data', filePath], io), 0);
    const afterProg = service.getTicket(t.id);
    assert.equal(afterProg.status, 'in_progress');
    assert.equal(afterProg.closedAt, null);
    assert.deepEqual(afterProg.statusHistory, [
      { from: 'open', to: 'in_progress', at: afterProg.updatedAt },
    ]);

    assert.equal(runCli(['status', String(t.id), 'closed', '--data', filePath], io), 0);
    const afterClose = service.getTicket(t.id);
    assert.equal(afterClose.status, 'closed');
    assert.equal(isIsoTimestamp(afterClose.closedAt), true);
    assert.equal(afterClose.closedAt, afterClose.updatedAt);
    assert.equal(afterClose.statusHistory.length, 2);
    assert.deepEqual(afterClose.statusHistory[1], {
      from: 'in_progress',
      to: 'closed',
      at: afterClose.updatedAt,
    });

    assert.equal(runCli(['status', String(t.id), 'open', '--data', filePath], io), 0);
    const afterReopen = service.getTicket(t.id);
    assert.equal(afterReopen.status, 'open');
    assert.equal(afterReopen.closedAt, null);
    assert.equal(afterReopen.statusHistory.length, 3);
    assert.equal(err.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI status rejects invalid transitions with non-zero exit without touching file', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '命令行非法流转' });

    const rawOpen = fs.readFileSync(filePath, 'utf8');
    const c1 = createCliIo();
    assert.notEqual(runCli(['status', String(t.id), 'open', '--data', filePath], c1.io), 0);
    assert.ok(c1.err.length > 0);
    assert.equal(fs.readFileSync(filePath, 'utf8'), rawOpen);

    service.updateTicketStatus(t.id, 'closed');
    const rawClosed = fs.readFileSync(filePath, 'utf8');
    const c2 = createCliIo();
    assert.notEqual(runCli(['status', String(t.id), 'in_progress', '--data', filePath], c2.io), 0);
    assert.ok(c2.err.length > 0);
    assert.equal(fs.readFileSync(filePath, 'utf8'), rawClosed);

    const c3 = createCliIo();
    assert.notEqual(runCli(['status', '999', 'closed', '--data', filePath], c3.io), 0);
    assert.ok(c3.err.length > 0);
    assert.equal(fs.readFileSync(filePath, 'utf8'), rawClosed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
