const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launchRemote, sendSwitchHandoff } = require('../electron/features/native-session/host.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');

// The SSH channel a lead's process opens, as far as its start and the switch handoff reach it.
function deps(opened) {
  class Connection {
    constructor(project, options) {
      Object.assign(this, { project, options, closed: false, requests: [] });
      this.ready = Promise.resolve({ cwd: '/srv/app', context: 'server note', nativeAgent: 'codex' });
      opened.push(this);
    }
    request(op, data) { this.requests.push([op, data]); return Promise.resolve('/tmp/agentrix-handoff-1000/pane.md'); }
    close() { this.closed = true; }
  }
  const project = { id: 'p', kind: 'ssh', path: '/srv/app', ssh: { host: 'server' } };
  return { findProject: () => project, legacyRestoreAgent: 'codex', adapterOf: () => ({ nativePolicy: {} }), RemoteConnection: Connection,
    routing: { launch: () => ({ guide: null, agentSeats: {} }), seatsInfo: () => ({ conductor: false }), dispatchSeats: () => ({}) },
    sessions: new Map(), integrationDir: '/app/integration', sshAuth: {}, prepareAskpass: () => null, path, READING_NOTE: 'Note.', startupNote,
    createRemoteCodexProcess: remote => ({ remote }) };
}

test('an SSH lead taking over from another CLI is told to read the whole handoff, which reaches the server at the commit', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-ssh-takeover-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'lead.md');
  fs.writeFileSync(file, '# Lead switch handoff\nOpen work.');
  const opened = [];
  const spec = { agent: 'codex', kind: 'ssh', terminalId: 'pane', sessionKey: 'k', cwd: '/srv/app', runtimeSessionId: 'staged',
    takeover: { fromAgent: 'claude', fromModel: 'opus' } };
  await launchRemote(deps(opened), spec, {});
  assert.match(opened[0].options.readingNote, /taking over work in progress from .*Before your first reply, read the whole file \{AGENTRIX_HANDOFF\}/);
  await sendSwitchHandoff(spec, file);
  assert.deepEqual(opened[0].requests.at(-1), ['write-handoff', { text: '# Lead switch handoff\nOpen work.' }]);

  // A lead that takes over from no one reads the usual handoff, and has no switch handoff to receive.
  const plain = { ...spec, runtimeSessionId: 'plain', takeover: undefined };
  await launchRemote(deps(opened), plain, {});
  assert.doesNotMatch(opened[1].options.readingNote, /taking over/);
  await assert.rejects(sendSwitchHandoff(plain, file), /switch_target_exited/);
  // A closed channel cannot take it: the switch keeps the old lead.
  opened[0].close();
  await assert.rejects(sendSwitchHandoff(spec, file), /switch_target_exited/);
});
