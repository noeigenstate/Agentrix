const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');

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
  assert.equal(fs.existsSync(file('closed')), false);
  assert.equal(roles.hasRoleNotice('closed', { id: 'run', kind: 'finished' }), false);
  host.quitting = true; roles.forgetRoleNotices('restored');
  assert.equal(notices().hasRoleNotice('restored', { id: 'run', kind: 'finished' }), true);
});

test('older typed records still mark their echo as a system message, and leave with their pane', t => {
  const { notices, file } = fixture(t);
  fs.mkdirSync(path.dirname(file('legacy')), { recursive: true });
  fs.writeFileSync(file('legacy'), JSON.stringify({ version: 1, runs: [], notices: [{ thread: 'thread-1', record: 'r1' }] }));
  const roles = notices(), entry = { role: 'user', id: 'u:r1', text: 'hello' };
  assert.equal(roles.roleNoticeSender('thread-1', entry).internal, true);
  assert.equal(roles.roleNoticeSender('thread-2', entry).internal, undefined);
  roles.forgetRoleNotices('legacy');
  assert.equal(roles.roleNoticeSender('thread-1', entry).internal, undefined);
});
