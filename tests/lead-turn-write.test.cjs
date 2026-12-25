// writeLeadTurn keeps the session-only turn note atomic, ordered and private without forcing a disk flush,
// while durable role-delivery files written through the same helper keep their flush.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const {
  bindRoleConversation,
  retireRoleConversation,
  writeLeadTurn,
  readLeadTurn,
  leadTurnFile,
} = require('../electron/features/agents/lead-runs.cjs');

const SESSION_KEY = 'lead-turn-write-session-key';
const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');

function setupPane(t, sessionKey = SESSION_KEY) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-lead-turn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const runtime = path.join(root, 'runtime-1');
  fs.mkdirSync(project, { mode: 0o700 });
  fs.mkdirSync(runtime, { mode: 0o700 });
  const bootstrap = path.join(runtime, 'pane.json');
  fs.writeFileSync(bootstrap, JSON.stringify({
    format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath: project,
    sessionKey, pipeName: 'pipe', controlAddress: 'addr', controlCapability: 'cap',
  }), { mode: 0o600 });
  return { root, project, runtime, bootstrap };
}

function makeRecord(state, entries, opts = {}) {
  const sessionKey = 'sessionKey' in opts ? opts.sessionKey : SESSION_KEY;
  const id = opts.id ?? randomUUID();
  const ownerRound = opts.ownerRound ?? id;
  const lastOwnerInput = opts.lastOwnerInput ?? null;
  const ownerInputs = new Map(entries.map((entry, index) => [
    `m${index}`,
    typeof entry === 'string' ? { text: entry, images: [] } : entry,
  ]));
  const inputs = state === 'owner' ? [...ownerInputs.keys()] : [];
  return {
    spec: sessionKey === undefined ? {} : { sessionKey },
    ownerRound,
    lastOwnerInput,
    ownerInputs,
    leadTurn: state ? { id, state, inputs } : null,
  };
}

function tmpFilesIn(directory) {
  return fs.readdirSync(directory).filter(name => name.endsWith('.tmp'));
}

test('writeLeadTurn skips flush while keeping private atomic writes, and durable callers keep flush', t => {
  const { root, runtime, bootstrap } = setupPane(t);
  const turnPath = leadTurnFile(bootstrap);
  const writes = [];
  const renames = [];
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  t.mock.method(fs, 'writeFileSync', (file, data, options) => {
    writes.push({ file: String(file), options });
    return realWrite(file, data, options);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    renames.push({ from: String(from), to: String(to) });
    return realRename(from, to);
  });

  const record = makeRecord('owner', ['Ship the fix']);
  writeLeadTurn(bootstrap, record);

  assert.equal(writes.length, 1);
  assert.notEqual(writes[0].file, turnPath, 'writes to a temporary sibling, never the target in place');
  assert.equal(writes[0].options?.flag, 'wx');
  assert.equal(writes[0].options?.mode, 0o600);
  assert.equal(writes[0].options?.flush, false, 'session-only turn note skips forced disk flush');
  assert.deepEqual(renames, [{ from: writes[0].file, to: turnPath }]);
  assert.deepEqual(tmpFilesIn(runtime), []);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(turnPath).mode & 0o777, 0o600);
  }
  assert.equal(readLeadTurn(bootstrap)?.id, record.leadTurn.id);

  writes.length = 0;
  const bound = bindRoleConversation(bootstrap, 'claude', 'thread-1');
  assert.ok(bound?.id);
  retireRoleConversation(root, 'pane');
  const durableWrites = writes.filter(entry => entry.file.endsWith('.tmp'));
  assert.ok(durableWrites.length >= 4, 'durable role-delivery metadata still uses writePrivateJson');
  for (const entry of durableWrites) {
    assert.equal(entry.options?.flush, true, `durable write keeps flush: ${entry.file}`);
    assert.equal(entry.options?.mode, 0o600);
    assert.equal(entry.options?.flag, 'wx');
  }
});

test('a reader never sees a half or old note mid-write, across turns or from another process', t => {
  const { runtime, bootstrap } = setupPane(t);
  const turnPath = leadTurnFile(bootstrap);
  const first = makeRecord('owner', ['First turn']);
  writeLeadTurn(bootstrap, first);
  assert.deepEqual(readLeadTurn(bootstrap)?.inputs, [{ text: 'First turn', images: [] }]);

  const second = makeRecord('owner', ['Second turn', { text: 'With screenshot ' + 'x'.repeat(8192), images: [PNG] }]);
  let observedMidWrite = null;
  let tempValidBeforeRename = false;
  const realRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to) === turnPath) {
      observedMidWrite = readLeadTurn(bootstrap);
      const staged = JSON.parse(fs.readFileSync(from, 'utf8'));
      tempValidBeforeRename = staged.turn === second.leadTurn.id && staged.inputs.length === 2;
    }
    return realRename(from, to);
  });

  writeLeadTurn(bootstrap, second);
  assert.equal(tempValidBeforeRename, true, 'temp file is complete JSON before rename');
  assert.equal(observedMidWrite?.id, first.leadTurn.id, 'reader sees complete previous note before rename');
  assert.deepEqual(observedMidWrite?.inputs, [{ text: 'First turn', images: [] }]);

  const after = readLeadTurn(bootstrap);
  assert.equal(after?.id, second.leadTurn.id, 'reader sees new note immediately after synchronous return');
  assert.equal(after?.inputs.length, 2);
  assert.equal(after?.inputs[1].images[0], PNG);

  // A separate process reads the new note immediately without fsync (coherent OS page cache).
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AGENTRIX_')));
  const helper = 'const { readLeadTurn } = require(process.argv[1]); console.log(JSON.stringify(readLeadTurn(process.argv[2])));';
  const childOut = execFileSync(process.execPath, ['-e', helper, path.resolve(__dirname, '../electron/features/agents/lead-runs.cjs'), bootstrap], {
    env: cleanEnv, encoding: 'utf8',
  });
  const childTurn = JSON.parse(childOut);
  assert.equal(childTurn?.id, second.leadTurn.id);
  assert.equal(childTurn?.inputs.length, 2);

  // Ordered sequence: automatic -> unknown -> cleared -> repeat clear.
  const auto = makeRecord('automatic', [], { ownerRound: second.ownerRound, lastOwnerInput: { text: 'Carry', images: [] } });
  writeLeadTurn(bootstrap, auto);
  assert.deepEqual([readLeadTurn(bootstrap)?.id, readLeadTurn(bootstrap)?.state, readLeadTurn(bootstrap)?.inputs],
    [auto.leadTurn.id, 'automatic', [{ text: 'Carry', images: [] }]]);

  const unknown = makeRecord('unknown', [], { ownerRound: second.ownerRound });
  writeLeadTurn(bootstrap, unknown);
  assert.deepEqual([readLeadTurn(bootstrap)?.id, readLeadTurn(bootstrap)?.state, readLeadTurn(bootstrap)?.inputs],
    [unknown.leadTurn.id, 'unknown', []]);

  writeLeadTurn(bootstrap, makeRecord(null, []));
  assert.equal(readLeadTurn(bootstrap), null);
  assert.equal(fs.existsSync(turnPath), false);
  writeLeadTurn(bootstrap, makeRecord(null, []));
  assert.equal(fs.existsSync(turnPath), false);
  assert.deepEqual(tmpFilesIn(runtime), []);
});

test('write failures and invalid session states never leave an old note or stray temp file', t => {
  const { runtime, bootstrap } = setupPane(t);
  const turnPath = leadTurnFile(bootstrap);
  const first = makeRecord('owner', ['Original']);
  writeLeadTurn(bootstrap, first);
  assert.equal(readLeadTurn(bootstrap)?.id, first.leadTurn.id);

  // Repeat call with identical turn keeps a clean readable note.
  writeLeadTurn(bootstrap, first);
  assert.equal(readLeadTurn(bootstrap)?.id, first.leadTurn.id);
  assert.deepEqual(tmpFilesIn(runtime), []);

  // Rename failure clears stale turn and temp file so readers see null, never the old turn.
  const renameMock = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  });
  writeLeadTurn(bootstrap, makeRecord('owner', ['Replacement']));
  renameMock.mock.restore();
  assert.equal(readLeadTurn(bootstrap), null);
  assert.equal(fs.existsSync(turnPath), false);
  assert.deepEqual(tmpFilesIn(runtime), []);

  // Partial write failure also cleans up and leaves no stale turn.
  writeLeadTurn(bootstrap, first);
  const writeMock = t.mock.method(fs, 'writeFileSync', () => {
    throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
  });
  writeLeadTurn(bootstrap, makeRecord('owner', ['Another']));
  writeMock.mock.restore();
  assert.equal(readLeadTurn(bootstrap), null);
  assert.equal(fs.existsSync(turnPath), false);
  assert.deepEqual(tmpFilesIn(runtime), []);

  // Missing or empty sessionKey removes the turn file and refuses to write.
  writeLeadTurn(bootstrap, first);
  writeLeadTurn(bootstrap, makeRecord('owner', ['No key'], { sessionKey: '' }));
  assert.equal(fs.existsSync(turnPath), false);
  writeLeadTurn(bootstrap, makeRecord('owner', ['Undefined key'], { sessionKey: undefined }));
  assert.equal(fs.existsSync(turnPath), false);
});
