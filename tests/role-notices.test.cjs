const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { randomUUID } = require('node:crypto');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-notices-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const host = { directory, report: error => { throw error; } };
  const file = id => path.join(directory, 'terminal-role-notices', id + '.json');
  return { host, file, notices: () => createRoleNotices(host) };
}

test('a notice is told once across restarts and its journal is written without a flush', t => {
  const { notices, file } = fixture(t);
  const writes = t.mock.method(fs, 'writeFileSync');
  const first = notices();
  first.markRoleNotice('pane-a', { id: 'run-1', kind: 'finished' });
  first.markRoleNotice('pane-a', { id: 'run-1', kind: 'finished' });
  assert.equal(writes.mock.callCount(), 1);
  assert.notEqual(writes.mock.calls[0].arguments[2].flush, true);
  assert.ok(fs.existsSync(file('pane-a')));
  assert.equal(notices().hasRoleNotice('pane-a', { id: 'run-1', kind: 'finished' }), true);
});

test('forgetRoleNotices deletes a closed pane journal but keeps it on quit', t => {
  const { host, notices, file } = fixture(t);
  const roles = notices();
  for (const id of ['closed', 'restored']) roles.markRoleNotice(id, { id: 'run', kind: 'finished' });
  roles.forgetRoleNotices('closed');
  roles.markRoleNotice('closed', { id: 'late', kind: 'finished' });
  assert.equal(fs.existsSync(file('closed')), false);
  assert.equal(roles.hasRoleNotice('closed', { id: 'run', kind: 'finished' }), false);
  host.quitting = true; roles.forgetRoleNotices('restored');
  assert.equal(notices().hasRoleNotice('restored', { id: 'run', kind: 'finished' }), true);
});

test('older typed records still mark their echo as a system message, and leave with their pane', async t => {
  const { notices, file } = fixture(t);
  fs.mkdirSync(path.dirname(file('legacy')), { recursive: true });
  fs.writeFileSync(file('legacy'), JSON.stringify({ version: 1, runs: [], notices: [{ thread: 'thread-1', record: 'r1' }] }));
  const roles = notices(), entry = { role: 'user', id: 'u:r1', text: 'hello' };
  await roles.warmRoleNotices();
  assert.equal(roles.roleNoticeSender('thread-1', entry).internal, true);
  assert.equal(roles.roleNoticeSender('thread-2', entry).internal, undefined);
  roles.forgetRoleNotices('legacy');
  assert.equal(roles.roleNoticeSender('thread-1', entry).internal, undefined);
});

test('the first sender lookup uses loaded panes and notice text while older journals are indexed asynchronously', async t => {
  const { notices, file } = fixture(t), roles = notices();
  fs.mkdirSync(path.dirname(file('open')));
  for (const id of ['open', 'cold']) {
    fs.writeFileSync(file(id), JSON.stringify({ version: 1, runs: [], notices: [{ thread: id, record: 'echo' }] }));
  }
  roles.hasRoleNotice('open', { id: 'run', kind: 'finished' });
  const list = t.mock.method(fs, 'readdirSync'), read = t.mock.method(fs, 'readFileSync');
  const entry = { role: 'user', id: 'u:echo', text: 'wrapped' }, text = roleEndText({ id: randomUUID(), reason: 'exit' });
  const sender = (thread, message = entry) => roles.roleNoticeSender(thread, message).internal;
  assert.deepEqual([sender('open'), sender('cold', { ...entry, text }), list.mock.callCount(), read.mock.callCount()], [true, true, 0, 0]);
  await roles.warmRoleNotices();
  assert.equal(sender('cold'), true);
});

test('only a restored workspace prunes orphan notices, never on quit or for a saved pane without a session', async t => {
  const { host, notices, file } = fixture(t), key = { id: 'run', kind: 'finished' }, saved = notices();
  for (const id of ['live', 'orphan']) saved.markRoleNotice(id, key);
  const roles = notices();
  host.workspaceLoaded = false;
  await roles.pruneOrphanRoleNotices([]);
  host.workspaceLoaded = true;
  host.quitting = true;
  await roles.pruneOrphanRoleNotices([]);
  assert.ok(fs.existsSync(file('orphan')));
  host.quitting = false;
  await roles.pruneOrphanRoleNotices(new Set(['live']));
  roles.markRoleNotice('orphan', key);
  assert.deepEqual([fs.existsSync(file('orphan')), roles.hasRoleNotice('live', key)], [false, true]);
});
