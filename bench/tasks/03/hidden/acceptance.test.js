import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';
import { createServer } from '../src/server.js';
import { NotFoundError, ValidationError } from '../src/errors.js';

async function createTempEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desklog-03-hidden-'));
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

async function runMidWriteKillTrial({ dir, filePath, initialSize, payloadBytes }) {
  const storeUrl = new URL('../src/store.js', import.meta.url).href;
  const ticketsUrl = new URL('../src/tickets.js', import.meta.url).href;
  const childScript = `
    import { createStore } from ${JSON.stringify(storeUrl)};
    import { createTicketService } from ${JSON.stringify(ticketsUrl)};
    const service = createTicketService(createStore(process.argv[1]));
    const description = 'x'.repeat(${payloadBytes});
    process.stdout.write('START\\n');
    await service.createTicket({ title: '大载荷工单', description });
  `;

  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, filePath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve) => {
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('START')) {
        resolve();
      }
    });
    child.once('exit', resolve);
  });

  let truncatedInPlace = false;
  const startedAt = Date.now();
  await new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (!finished) {
        finished = true;
        resolve();
      }
    };
    child.once('exit', done);

    const poll = () => {
      if (finished) {
        return;
      }
      try {
        const targetStat = fsSync.statSync(filePath);
        if (targetStat.size !== initialSize && targetStat.size < payloadBytes) {
          truncatedInPlace = true;
          child.kill('SIGKILL');
          return;
        }
        const targetName = path.basename(filePath);
        for (const entry of fsSync.readdirSync(dir)) {
          if (entry !== targetName) {
            const entryStat = fsSync.statSync(path.join(dir, entry));
            if (entryStat.size > 0) {
              child.kill('SIGKILL');
              return;
            }
          }
        }
      } catch {
        // Ignore transient ENOENT while a file is being created or renamed.
      }
      if (Date.now() - startedAt > 15000) {
        child.kill('SIGKILL');
        return;
      }
      setImmediate(poll);
    };
    setImmediate(poll);
  });

  return { truncatedInPlace };
}

test('25 concurrent service createTicket calls lose no tickets and assign unique ids', async () => {
  const { dir, filePath, service } = await createTempEnv();
  try {
    const count = 25;
    const created = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        service.createTicket({ title: `并发工单-${i + 1}`, priority: i % 2 === 0 ? 'high' : 'low' })
      )
    );

    const ids = new Set(created.map((t) => t.id));
    assert.equal(ids.size, count);

    const listed = await service.listTickets();
    assert.equal(listed.length, count);

    const reloaded = await createTicketService(createStore(filePath)).listTickets();
    assert.equal(reloaded.length, count);
    assert.deepEqual(
      reloaded.map((t) => t.id),
      Array.from({ length: count }, (_, i) => i + 1)
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('20 concurrent HTTP POST /api/tickets requests all persist with unique ids', async () => {
  const { dir, filePath, service } = await createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const count = 20;
    const responses = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        fetch(`${baseUrl}/api/tickets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: `HTTP并发-${i + 1}` }),
        })
      )
    );

    const tickets = [];
    for (const res of responses) {
      assert.equal(res.status, 201);
      tickets.push(await res.json());
    }

    assert.equal(new Set(tickets.map((t) => t.id)).size, count);

    const listRes = await fetch(`${baseUrl}/api/tickets`);
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.length, count);

    const reloaded = await createTicketService(createStore(filePath)).listTickets();
    assert.equal(reloaded.length, count);
  } finally {
    await closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('concurrent create, status update, and delete on service do not overwrite each other', async () => {
  const { dir, filePath, service } = await createTempEnv();
  try {
    const seed = [];
    for (let i = 1; i <= 10; i += 1) {
      seed.push(await service.createTicket({ title: `基础工单-${i}` }));
    }

    const toUpdate = seed.slice(0, 5);
    const toDelete = seed.slice(5, 10);

    await Promise.all([
      ...toUpdate.map((t) => service.updateTicketStatus(t.id, 'closed')),
      ...toDelete.map((t) => service.deleteTicket(t.id)),
      ...Array.from({ length: 10 }, (_, i) => service.createTicket({ title: `新增工单-${i + 1}` })),
    ]);

    const reloaded = await createTicketService(createStore(filePath)).listTickets();
    assert.equal(reloaded.length, 15);

    for (const t of toUpdate) {
      const found = reloaded.find((item) => item.id === t.id);
      assert.ok(found, `expected updated ticket #${t.id} to remain`);
      assert.equal(found.status, 'closed');
    }
    for (const t of toDelete) {
      assert.equal(
        reloaded.find((item) => item.id === t.id),
        undefined,
        `expected deleted ticket #${t.id} to be removed`
      );
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('concurrent HTTP POST, PATCH, and DELETE keep exact final state', async () => {
  const { dir, service } = await createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    for (let i = 1; i <= 6; i += 1) {
      await service.createTicket({ title: `初始-${i}` });
    }

    const ops = [
      ...[1, 2, 3].map((id) =>
        fetch(`${baseUrl}/api/tickets/${id}/status`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'in_progress' }),
        })
      ),
      ...[4, 5, 6].map((id) => fetch(`${baseUrl}/api/tickets/${id}`, { method: 'DELETE' })),
      ...Array.from({ length: 8 }, (_, i) =>
        fetch(`${baseUrl}/api/tickets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: `新单-${i + 1}` }),
        })
      ),
    ];

    const responses = await Promise.all(ops);
    for (const res of responses) {
      assert.ok(res.status === 200 || res.status === 201, `unexpected status ${res.status}`);
    }

    const finalList = await (await fetch(`${baseUrl}/api/tickets`)).json();
    assert.equal(finalList.length, 11);
    for (const id of [1, 2, 3]) {
      assert.equal(finalList.find((t) => t.id === id)?.status, 'in_progress');
    }
    for (const id of [4, 5, 6]) {
      assert.equal(finalList.find((t) => t.id === id), undefined);
    }
  } finally {
    await closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('heavy concurrent reads interleaved with writes return zero 500 or JSON parse errors', async () => {
  const { dir, service } = await createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await service.createTicket({ title: '预热工单' });

    const writers = Array.from({ length: 18 }, (_, i) =>
      fetch(`${baseUrl}/api/tickets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: `写入-${i + 1}` }),
      })
    );
    const readers = Array.from({ length: 30 }, () => fetch(`${baseUrl}/api/tickets`));

    const results = await Promise.all([...writers, ...readers]);
    for (const res of results) {
      assert.ok(res.status === 200 || res.status === 201, `unexpected status ${res.status}`);
      const payload = await res.json();
      assert.ok(payload !== null && typeof payload === 'object');
    }

    const finalList = await service.listTickets();
    assert.equal(finalList.length, 19);
  } finally {
    await closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('two store instances sharing the same file path write concurrently without data loss', async () => {
  const { dir, filePath, service: serviceA } = await createTempEnv();
  const serviceB = createTicketService(createStore(filePath));
  try {
    const created = await Promise.all([
      ...Array.from({ length: 15 }, (_, i) => serviceA.createTicket({ title: `实例A-${i + 1}` })),
      ...Array.from({ length: 15 }, (_, i) => serviceB.createTicket({ title: `实例B-${i + 1}` })),
    ]);

    assert.equal(new Set(created.map((t) => t.id)).size, 30);

    await Promise.all([
      serviceA.updateTicketStatus(1, 'closed'),
      serviceB.updateTicketStatus(2, 'in_progress'),
      serviceA.deleteTicket(3),
      serviceB.deleteTicket(4),
      serviceA.createTicket({ title: '实例A追加' }),
      serviceB.createTicket({ title: '实例B追加' }),
    ]);

    const reloaded = await createTicketService(createStore(filePath)).listTickets();
    assert.equal(reloaded.length, 30);
    assert.equal(reloaded.find((t) => t.id === 1)?.status, 'closed');
    assert.equal(reloaded.find((t) => t.id === 2)?.status, 'in_progress');
    assert.equal(reloaded.find((t) => t.id === 3), undefined);
    assert.equal(reloaded.find((t) => t.id === 4), undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('killing a child process mid-write leaves the data file valid and parseable', async () => {
  const { dir, filePath, service } = await createTempEnv();
  try {
    await service.createTicket({ title: '种子工单', description: 's'.repeat(4096) });
    const initialSize = (await fs.stat(filePath)).size;
    const payloadBytes = 16 * 1024 * 1024;

    const { truncatedInPlace } = await runMidWriteKillTrial({
      dir,
      filePath,
      initialSize,
      payloadBytes,
    });

    assert.equal(
      truncatedInPlace,
      false,
      'data file was truncated in place during write instead of being replaced atomically'
    );

    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.ok(Array.isArray(parsed.tickets));
    assert.ok(parsed.tickets.some((t) => t.id === 1 && t.title === '种子工单'));

    const freshService = createTicketService(createStore(filePath));
    const listed = await freshService.listTickets();
    assert.ok(listed.some((t) => t.id === 1 && t.title === '种子工单'));
    const nextTicket = await freshService.createTicket({ title: '崩溃恢复后新单' });
    assert.ok(nextTicket.id > 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('failing operations inside a concurrent burst do not poison subsequent operations', async () => {
  const { dir, service } = await createTempEnv();
  try {
    const settled = await Promise.allSettled([
      service.createTicket({ title: '正常-1' }),
      service.createTicket({ title: '   ' }),
      service.updateTicketStatus(999, 'closed'),
      service.deleteTicket(888),
      service.createTicket({ title: '正常-2' }),
      service.createTicket({ title: '正常-3', priority: 'invalid' }),
      service.createTicket({ title: '正常-4' }),
    ]);

    assert.equal(settled[0].status, 'fulfilled');
    assert.equal(settled[1].status, 'rejected');
    assert.ok(settled[1].reason instanceof ValidationError);
    assert.equal(settled[2].status, 'rejected');
    assert.ok(settled[2].reason instanceof NotFoundError);
    assert.equal(settled[3].status, 'rejected');
    assert.ok(settled[3].reason instanceof NotFoundError);
    assert.equal(settled[4].status, 'fulfilled');
    assert.equal(settled[5].status, 'rejected');
    assert.ok(settled[5].reason instanceof ValidationError);
    assert.equal(settled[6].status, 'fulfilled');

    const followUp = await service.createTicket({ title: '恢复后正常创建' });
    assert.equal(followUp.title, '恢复后正常创建');

    const all = await service.listTickets();
    assert.equal(all.length, 4);
    assert.equal(new Set(all.map((t) => t.id)).size, 4);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('restarted service keeps nextId monotonic after concurrent writes and deletes', async () => {
  const { dir, filePath, service } = await createTempEnv();
  try {
    const created = await Promise.all(
      Array.from({ length: 12 }, (_, i) => service.createTicket({ title: `单-${i + 1}` }))
    );
    const maxBefore = Math.max(...created.map((t) => t.id));

    await service.deleteTicket(maxBefore);

    const freshService = createTicketService(createStore(filePath));
    const afterRestart = await freshService.createTicket({ title: '重启后新单' });
    assert.ok(afterRestart.id > maxBefore);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('preserves basic filtering and HTTP error responses', async () => {
  const { dir, service } = await createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t1 = await service.createTicket({ title: '高优单', priority: 'high' });
    await service.createTicket({ title: '低优单', priority: 'low' });
    await service.updateTicketStatus(t1.id, 'closed');

    const filtered = await (await fetch(`${baseUrl}/api/tickets?status=closed&priority=high`)).json();
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, t1.id);

    const notFound = await fetch(`${baseUrl}/api/tickets/999`);
    assert.equal(notFound.status, 404);

    const badReq = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '' }),
    });
    assert.equal(badReq.status, 400);
  } finally {
    await closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
