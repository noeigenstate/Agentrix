import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';
import { createServer } from '../src/server.js';
import { NotFoundError, ValidationError } from '../src/errors.js';

const CLI_PATH = path.resolve(process.cwd(), 'src/cli.js');

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-02-hidden-'));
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

function execCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: err.status ?? 1,
      stdout: err.stdout?.toString('utf8') ?? '',
      stderr: err.stderr?.toString('utf8') ?? '',
    };
  }
}

test('createTicket initializes empty comments and addComment assigns sequential ids and persists', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t1 = service.createTicket({ title: '优化数据库连接池' });
    const t2 = service.createTicket({ title: '升级日志格式' });
    assert.deepEqual(t1.comments, []);

    const c1 = service.addComment(t1.id, { author: '  王敏  ', body: '  已定位到连接未释放  ' });
    const c2 = service.addComment(t1.id, { author: '赵磊', body: '正在补充复现测试' });
    const otherC1 = service.addComment(t2.id, { author: '王敏', body: '建议统一用 JSON' });

    assert.equal(c1.id, 1);
    assert.equal(c1.author, '王敏');
    assert.equal(c1.body, '已定位到连接未释放');
    assert.ok(typeof c1.createdAt === 'string' && !Number.isNaN(Date.parse(c1.createdAt)));
    assert.equal(c2.id, 2);
    assert.equal(otherC1.id, 1);

    const reloaded = createTicketService(createStore(filePath)).getTicket(t1.id);
    assert.equal(reloaded.comments.length, 2);
    assert.deepEqual(
      reloaded.comments.map((c) => [c.id, c.author, c.body]),
      [
        [1, '王敏', '已定位到连接未释放'],
        [2, '赵磊', '正在补充复现测试'],
      ]
    );
    assert.ok(Date.parse(reloaded.updatedAt) >= Date.parse(t1.updatedAt));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loads legacy ticket JSON files missing comments field gracefully', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const legacy = {
      nextId: 2,
      tickets: [
        {
          id: 1,
          title: '旧数据工单',
          description: '缺少 comments 字段',
          priority: 'medium',
          status: 'open',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    fs.writeFileSync(filePath, JSON.stringify(legacy, null, 2), 'utf8');

    const listed = service.listTickets();
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0].comments, []);

    const fetched = service.getTicket(1);
    assert.deepEqual(fetched.comments, []);

    const added = service.addComment(1, { author: '李华', body: '旧工单补评论' });
    assert.equal(added.id, 1);
    assert.equal(service.getTicket(1).comments.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('addComment validates author/body and missing ticket without mutating store', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '校验测试' });
    const rawBefore = fs.readFileSync(filePath, 'utf8');

    assert.throws(() => service.addComment(t.id, { author: '', body: '正文' }), ValidationError);
    assert.throws(() => service.addComment(t.id, { author: '   ', body: '正文' }), ValidationError);
    assert.throws(() => service.addComment(t.id, { author: '作者', body: '' }), ValidationError);
    assert.throws(() => service.addComment(t.id, { author: '作者', body: '   ' }), ValidationError);
    assert.throws(() => service.addComment(t.id, {}), ValidationError);
    assert.throws(() => service.addComment(999, { author: '作者', body: '正文' }), NotFoundError);

    assert.equal(fs.readFileSync(filePath, 'utf8'), rawBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP POST /api/tickets/:id/comments creates comment and GET endpoints include comments', async () => {
  const { dir, service } = createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t = service.createTicket({ title: '接口评论测试' });

    const postRes = await fetch(`${baseUrl}/api/tickets/${t.id}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: '陈晨', body: '第一条接口评论' }),
    });
    assert.equal(postRes.status, 201);
    const created = await postRes.json();
    assert.equal(created.id, 1);
    assert.equal(created.author, '陈晨');
    assert.equal(created.body, '第一条接口评论');
    assert.ok(created.createdAt);

    const detail = await (await fetch(`${baseUrl}/api/tickets/${t.id}`)).json();
    assert.equal(detail.comments.length, 1);
    assert.equal(detail.comments[0].body, '第一条接口评论');

    const list = await (await fetch(`${baseUrl}/api/tickets`)).json();
    assert.equal(list.length, 1);
    assert.equal(list[0].comments.length, 1);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP POST /api/tickets/:id/comments returns 400 on invalid input and 404 on missing ticket', async () => {
  const { dir, service } = createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t = service.createTicket({ title: '异常状态码测试' });

    const badJson = await fetch(`${baseUrl}/api/tickets/${t.id}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);
    assert.ok((await badJson.json()).error);

    const blankBody = await fetch(`${baseUrl}/api/tickets/${t.id}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: '周舟', body: '   ' }),
    });
    assert.equal(blankBody.status, 400);
    assert.ok((await blankBody.json()).error);

    const missingTicket = await fetch(`${baseUrl}/api/tickets/999/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: '周舟', body: '测试' }),
    });
    assert.equal(missingTicket.status, 404);
    assert.ok((await missingTicket.json()).error);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTML list page shows comment count and updates after adding comments', async () => {
  const { dir, service } = createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t = service.createTicket({ title: '统计评论数工单' });

    const htmlEmpty = await (await fetch(`${baseUrl}/`)).text();
    assert.match(htmlEmpty, /统计评论数工单/);
    const rowEmpty = htmlEmpty.match(/<tr[^>]*>[\s\S]*?统计评论数工单[\s\S]*?<\/tr>/);
    assert.ok(rowEmpty, 'expected ticket row in HTML list');
    assert.match(rowEmpty[0], /(?:>|评论数?\D*)\s*0\s*(?:<|条|$)/);

    service.addComment(t.id, { author: '甲', body: '一' });
    service.addComment(t.id, { author: '乙', body: '二' });
    service.addComment(t.id, { author: '丙', body: '三' });

    const htmlThree = await (await fetch(`${baseUrl}/`)).text();
    const rowThree = htmlThree.match(/<tr[^>]*>[\s\S]*?统计评论数工单[\s\S]*?<\/tr>/);
    assert.ok(rowThree, 'expected ticket row after comments');
    assert.match(rowThree[0], /(?:>|评论数?\D*)\s*3\s*(?:<|条|$)/);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTML detail page renders empty state, comments, and escapes HTML in author and body', async () => {
  const { dir, service } = createTempEnv();
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const t = service.createTicket({ title: '安全转义工单' });

    const emptyHtml = await (await fetch(`${baseUrl}/tickets/${t.id}`)).text();
    assert.match(emptyHtml, /暂无评论/);

    service.addComment(t.id, {
      author: '<b>黑客</b>',
      body: '<script>alert("xss")</script>',
    });

    const detailHtml = await (await fetch(`${baseUrl}/tickets/${t.id}`)).text();
    assert.doesNotMatch(detailHtml, /<script>alert\("xss"\)<\/script>/);
    assert.doesNotMatch(detailHtml, /<b>黑客<\/b>/);
    assert.match(detailHtml, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
    assert.match(detailHtml, /&lt;b&gt;黑客&lt;\/b&gt;/);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI comment subcommand adds comment and rejects invalid usage', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '命令行评论测试' });

    const ok = execCli([
      'comment',
      String(t.id),
      '--data',
      filePath,
      '--author',
      '林琳',
      '--body',
      '命令行提交的评论',
    ]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /1/);

    const ok2 = execCli([
      'comment',
      String(t.id),
      '--data',
      filePath,
      '--author',
      '陈刚',
      '--body',
      '第二条命令行评论',
    ]);
    assert.equal(ok2.code, 0);
    assert.match(ok2.stdout, /1/);
    assert.match(ok2.stdout, /2/);

    const reloaded = service.getTicket(t.id);
    assert.equal(reloaded.comments.length, 2);
    assert.equal(reloaded.comments[0].author, '林琳');
    assert.equal(reloaded.comments[0].body, '命令行提交的评论');
    assert.equal(reloaded.comments[1].id, 2);

    const missingAuthor = execCli(['comment', String(t.id), '--data', filePath, '--body', '缺作者']);
    assert.notEqual(missingAuthor.code, 0);
    assert.ok(missingAuthor.stderr.trim().length > 0);

    const missingTicket = execCli([
      'comment',
      '999',
      '--data',
      filePath,
      '--author',
      '林琳',
      '--body',
      '不存在工单',
    ]);
    assert.notEqual(missingTicket.code, 0);
    assert.ok(missingTicket.stderr.trim().length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI show displays empty state and comment entries', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '详情展示测试' });

    const before = execCli(['show', String(t.id), '--data', filePath]);
    assert.equal(before.code, 0);
    assert.match(before.stdout, /暂无评论/);

    service.addComment(t.id, { author: '孙鹏', body: '已复现该问题' });
    service.addComment(t.id, { author: '何静', body: '补丁正在验证中' });

    const after = execCli(['show', String(t.id), '--data', filePath]);
    assert.equal(after.code, 0);
    assert.match(after.stdout, /孙鹏/);
    assert.match(after.stdout, /已复现该问题/);
    assert.match(after.stdout, /何静/);
    assert.match(after.stdout, /补丁正在验证中/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI list displays comment count for each ticket', () => {
  const { dir, filePath, service } = createTempEnv();
  try {
    const t = service.createTicket({ title: '列表计数工单' });

    const before = execCli(['list', '--data', filePath]);
    assert.equal(before.code, 0);
    const beforeLine = before.stdout.split(/\r?\n/).find((line) => line.includes('列表计数工单'));
    assert.ok(beforeLine, 'expected ticket line in list output');
    assert.match(beforeLine, /\b0\b/);

    service.addComment(t.id, { author: '甲', body: '一' });
    service.addComment(t.id, { author: '乙', body: '二' });
    service.addComment(t.id, { author: '丙', body: '三' });

    const after = execCli(['list', '--data', filePath]);
    assert.equal(after.code, 0);
    const afterLine = after.stdout.split(/\r?\n/).find((line) => line.includes('列表计数工单'));
    assert.ok(afterLine, 'expected ticket line after comments');
    assert.match(afterLine, /\b3\b/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
