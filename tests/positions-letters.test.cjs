// The letters between a project's Researcher and Engineering Manager, the tools that write them and the rights of each position:
// the real store, desk, control channel and role tools; only the host's delivery and the role engine are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createLetters, createLetterDesk, noticeImages, noticeText, oneNotice } = require('../electron/features/native-session/letters.cjs');
const { createDispatchControl, requestControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { isNoticeText, readLeadPosition, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { updateBootstrapMode, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createRoleTools, TOOLS } = require('../integration/role-tools.cjs');

const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
const WORDS = '把登录页改成深色。\n\n  Keep "this" line, [Agentrix] and all.  ';
const names = tools => tools.map(tool => tool.name);

function folder(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-letters-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}
const task = (title = 'Dark login', more) => ({ from: 'researcher', to: 'manager', kind: 'task', title, text: 'note', ...more });
const change = (no, more) => ({ from: 'researcher', to: 'manager', kind: 'change', task: no, text: 'more', ...more });
const word = (no, more) => ({ from: 'researcher', to: 'manager', kind: 'word', task: no, text: 'advice', ...more });
const report = (no, result = 'done') => ({ from: 'manager', to: 'researcher', kind: 'report', task: no, result, text: 'It works.' });
const ask = (no, kind) => ({ from: 'manager', to: 'researcher', kind, task: no, text: 'But why?' });

test('letters keep their order and state over a restart, and a delivered one never waits again', t => {
  const dir = folder(t), letters = createLetters({ folder: dir });
  const first = letters.add('p', task('One', { owner: [{ text: WORDS, images: [PNG] }] })), second = letters.add('p', task('Two')), urgent = letters.add('p', task('Three', { first: true }));
  assert.deepEqual([first.no, second.no, urgent.no, first.state], [1, 2, 3, 'waiting']);
  const again = createLetters({ folder: dir });
  assert.deepEqual(again.waiting('p', 'manager').map(letter => letter.no), [3, 1, 2]);
  assert.deepEqual(again.ownerWords('p', 1), [{ text: WORDS, images: [PNG] }]);
  again.started('p', [first.id, urgent.id]);
  again.started('p', [first.id]);
  assert.deepEqual(createLetters({ folder: dir }).waiting('p', 'manager').map(letter => letter.id), [second.id]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'letters-p.json')).mode & 0o077, 0);
  again.remove('p');
  assert.deepEqual([fs.readdirSync(dir), again.tasks('p')], [[], []]);
});

test('a task stands where its delivered letters and reports put it', t => {
  const letters = createLetters({ folder: folder(t) }), state = () => letters.tasks('p')[0].state;
  const steps = [];
  const send = (letter, deliver = true) => { const { id } = letters.add('p', letter); steps.push(state()); if (deliver) letters.started('p', [id]); steps.push(state()); return id; };
  send(task());
  send(ask(1, 'question'));
  send(word(1));
  const late = send(change(1), false);
  send(report(1));
  letters.started('p', [late]);
  steps.push(state());
  send(report(1, 'failed'));
  assert.deepEqual(steps, ['waiting', 'working', 'question', 'question', 'question', 'working', 'working', 'working',
    'done', 'done', 'working', 'failed', 'failed'], 'a change that waited through the end of its task opens it again');
  assert.deepEqual({ ...letters.tasks('p')[0].last, at: 0 }, { status: 'failed', text: 'It works.', at: 0 });
});

test('a letter of the wrong kind, receiver or task is refused in words, and so is a second objection after an answer', t => {
  const letters = createLetters({ folder: folder(t) });
  letters.add('p', task());
  assert.throws(() => letters.add('p', { ...report(1), to: 'owner' }), /no letter goes to the owner/);
  assert.throws(() => letters.add('p', { ...task(), from: 'manager', to: 'researcher' }), /only reports to the Researcher/);
  assert.throws(() => letters.add('p', report(7)), /There is no task 7\. Tasks: 1\./);
  assert.throws(() => letters.add('p', task(' ')), /needs a title/);
  assert.throws(() => letters.add('p', ask(undefined, 'objection')), /Name the task\. Tasks: 1\./);
  letters.add('p', ask(1, 'objection'));
  letters.add('p', word(1));
  assert.throws(() => letters.add('p', ask(1, 'objection')), /ask the owner through the Researcher/i);
  assert.equal(letters.add('p', ask(1, 'question')).kind, 'question');
});

test('joining gives the one lead what waited for the Researcher, and finished tasks beyond the newest ten go', t => {
  const letters = createLetters({ folder: folder(t) });
  letters.started('p', [letters.add('p', task()).id]);
  letters.add('p', report(1));
  letters.add('p', word(undefined));
  letters.handOver('p');
  assert.deepEqual([letters.waiting('p', 'researcher').length, letters.waiting('p', 'manager').map(letter => letter.kind)], [0, ['report', 'word']]);
  letters.started('p', letters.waiting('p', 'manager').map(letter => letter.id));
  for (let no = 2; no <= 13; no++) for (const letter of [task(), report(no)]) { const ids = [letters.add('p', letter).id]; letters.started('p', ids); letters.dealt('p', ids); }
  letters.add('p', task('Last'));
  assert.deepEqual(letters.tasks('p').map(row => row.no), [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
});

test('a letter that cannot be saved is refused and leaves nothing; what a live conversation took stays taken', t => {
  const dir = path.join(folder(t), 'letters'), errors = [], letters = createLetters({ folder: dir, report: error => errors.push(error) });
  const { id } = letters.add('p', task());
  fs.renameSync(dir, dir + '-away');
  fs.writeFileSync(dir, 'in the way');
  assert.throws(() => letters.add('p', task('Two')), error => /could not be saved, so nothing was sent/.test(error.refusal));
  assert.equal(letters.waiting('p', 'manager').length, 1);
  assert.throws(() => letters.started('p', [id]));
  assert.deepEqual(letters.waiting('p', 'manager'), []);
  fs.rmSync(dir);
  fs.renameSync(dir + '-away', dir);
  assert.equal(letters.add('p', task('Two')).no, 2);
  assert.equal(errors.length, 1);
  assert.deepEqual(createLetters({ folder: dir }).waiting('p', 'manager').map(letter => letter.no), [2]);
});

test('a delivery the disk did not take is refused until it did; a restart then finds it delivered', t => {
  const dir = path.join(folder(t), 'letters'), letters = createLetters({ folder: dir }), { id } = letters.add('p', task()), other = letters.add('p', task('Two'));
  const away = () => { fs.renameSync(dir, dir + '-away'); fs.writeFileSync(dir, 'in the way'); }, back = () => { fs.rmSync(dir); fs.renameSync(dir + '-away', dir); };
  const waits = store => store.waiting('p', 'manager').map(letter => letter.no);
  away();
  for (const _again of [1, 2]) assert.throws(() => letters.started('p', [id]), 'the notice of an unsaved delivery is not over');
  back();
  assert.deepEqual([waits(letters), waits(createLetters({ folder: dir }))], [[2], [1, 2]]);
  letters.started('p', [id]);
  assert.deepEqual(waits(createLetters({ folder: dir })), [2]);
  away();
  assert.doesNotThrow(() => letters.started('p', [id]), 'what is saved is not saved again');
  assert.throws(() => letters.started('p', [other.id]));
  back();
  letters.remove('p');
  letters.started('p', [id]);
  assert.deepEqual(fs.readdirSync(dir), [], 'a removed project keeps nothing to save');
});

test('a delivery is kept although the letters’ own file cannot be written, and no restart delivers it again', t => {
  const dir = folder(t), errors = [], open = () => createLetters({ folder: dir, report: error => errors.push(error.code) }), letters = open();
  const { id } = letters.add('p', task()), rename = fs.renameSync, waits = store => store.waiting('p', 'manager').map(letter => letter.no);
  letters.add('p', task('Two'));
  const full = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  letters.started('p', [id]);
  assert.deepEqual([waits(letters), waits(open()), errors], [[2], [2], ['ENOSPC', 'ENOSPC']]);
  full.mock.restore();
  assert.deepEqual([waits(open()), waits(open()), fs.readdirSync(dir)], [[2], [2], ['letters-p.json']]);
  fs.writeFileSync(path.join(dir, 'letters-p.json.taken'), '["');
  assert.deepEqual([waits(open()), fs.readdirSync(dir)], [[2], ['letters-p.json']]);
});

test('a split gives the Researcher back what waits for it, also after a join and a restart; what the lead has read stays read', t => {
  const dir = folder(t), letters = createLetters({ folder: dir }), kinds = (store, to) => store.waiting('p', to).map(letter => letter.kind);
  letters.started('p', [letters.add('p', task()).id]);
  const read = letters.add('p', report(1));
  letters.handOver('p');
  letters.started('p', [read.id]);
  letters.add('p', word(1));
  letters.add('p', ask(1, 'question'));
  letters.handOver('p');
  const again = createLetters({ folder: dir });
  assert.deepEqual([kinds(again, 'researcher'), kinds(again, 'manager')], [[], ['word', 'question']]);
  for (const _twice of [1, 2]) again.handOver('p', true);
  for (const store of [again, createLetters({ folder: dir })]) assert.deepEqual([kinds(store, 'researcher'), kinds(store, 'manager')], [['question'], ['word']]);
  again.handOver('p');
  assert.deepEqual(kinds(again, 'manager'), ['word', 'question']);
});

test('a damaged letter file is kept aside whole and the Researcher is told, also after a restart', async t => {
  const dir = folder(t);
  for (const [id, text] of [['cut', '{"format":"agentrix.letters","ver'], ['shape', JSON.stringify({ format: 'agentrix.letters', version: 1, tasks: 1, others: 0, order: 1, letters: [{}] })]]) {
    fs.writeFileSync(path.join(dir, `letters-${id}.json`), text);
    const errors = [];
    assert.deepEqual(createLetters({ folder: dir, report: error => errors.push(error) }).tasks(id), []);
    assert.equal(errors.length, 1);
    const letters = createLetters({ folder: dir }), kept = letters.damaged(id);
    assert.equal(fs.readFileSync(kept, 'utf8'), text);
    const desk = createLetterDesk({ letters, deliverLetters() {}, stopPosition() {} });
    const { warning } = await desk.status({ position: 'researcher', project: { id }, members: async () => [] }, {});
    assert.ok(warning.includes(kept));
  }
});

test('a notice names the letter, carries the words untouched and is known as Agentrix’s own in a history', t => {
  const letters = createLetters({ folder: folder(t) });
  const sent = [task('Say "hi"\nnow', { owner: [{ text: WORDS, images: [PNG] }] }), word(1), word(undefined), change(1), report(1), ask(1, 'objection')].map(letter => letters.add('p', letter));
  assert.equal(noticeText([sent[0]]), `[Agentrix] From the Researcher · task 1 "Say "hi" now"\n\nThe owner's words:\n${WORDS}\n\n(Pictures of the owner: 1.)\n\nNote of the Researcher:\nnote`);
  assert.equal(noticeText([sent[4]]), '[Agentrix] From the Engineering Manager · task 1 done\n\nIt works.');
  for (const letter of sent) assert.ok(isNoticeText(noticeText([letter])), noticeText([letter]));
  assert.ok(isNoticeText(noticeText(sent)));
  assert.ok(isNoticeText(noticeText([letters.add('p', report(undefined))])), 'work from before there was a Researcher');
  const pictured = count => ({ ...sent[0], owner: [{ text: WORDS, images: Array(count).fill(PNG) }] });
  assert.deepEqual([oneNotice([pictured(5), pictured(3), pictured(1)]).length, oneNotice([pictured(9), pictured(1)]).length, noticeImages([pictured(9)]).length], [2, 1, 8]);
  assert.match(noticeText([pictured(9)]), /\(Pictures of the owner: 9\. Only the first 8 are attached\.\)/);
  for (const text of ['From the Researcher · task 1', '[Agentrix] From the Researcher, a question', 'Look: ' + noticeText(sent)]) assert.equal(isNoticeText(text), false, text);
});

// A project with both panes over the real control channel. `started`: what start_role launches with.
async function team(t) {
  const root = folder(t), project = { id: 'p', kind: 'local', path: path.join(root, 'project'), positions: { researcher: 'talk', manager: 'p' }, terminals: [{ id: 'talk' }] };
  fs.mkdirSync(project.path);
  const h = { root, project, sessions: new Map(), started: [], delivered: [], stopped: [], running: [],
    stop: { stopped: true, members: 2, failed: [], kept: true, turnFailed: false } };
  h.letters = createLetters({ folder: path.join(root, 'letters') });
  h.desk = createLetterDesk({ letters: h.letters, deliverLetters: id => { h.delivered.push(id); throw new Error('busy'); }, stopPosition: async (...args) => { h.stopped.push(args); return h.stop; } });
  h.deps = { sessions: h.sessions, store: { findTerminal: id => ['talk', 'p'].includes(id) ? { project } : null }, locateTeam: async () => ({ status: 'outside_git' }),
    routing: { seatsInfo: () => ({ conductor: true, roles: [{ id: 'developer', enabled: true }] }) }, callsOf: () => ({ byId: id => h.running.find(call => call.id === id) }) };
  const control = createDispatchControl({ letters: () => h.desk, resolveRun: registration => resolveRegistration(h.deps, registration) });
  t.after(() => control.close());
  const { address } = await control.listen();
  h.pane = (id, position) => {
    const bootstrap = path.join(root, `${id}.json`), sessionKey = randomUUID(), controlCapability = randomUUID();
    h.sessions.set(id, { terminalId: id, agent: 'claude', cliActive: true, sessionKey, controlCapability, bootstrapFile: bootstrap });
    const endpoint = { projectId: id, projectPath: project.path, sessionKey, controlAddress: address, controlCapability };
    fs.writeFileSync(bootstrap, JSON.stringify(endpoint), { mode: 0o600 });
    updateBootstrapMode(bootstrap, true);
    updateDispatchSeats(bootstrap, { orchestrator: { model: 'opus', effort: 'high' }, developer: { model: 'gpt-6.2-sol', effort: 'high' } });
    const spec = { terminalId: id, sessionKey, position };
    const turn = (state, ...inputs) => writeLeadTurn(bootstrap, { spec, leadTurn: { id: randomUUID(), state, inputs: inputs.map((_, i) => i) },
      ownerInputs: new Map(inputs.map((input, i) => [i, input])), lastOwnerInput: { text: 'old words', images: [] } });
    writeLeadTurn(bootstrap, { spec, leadTurn: null });
    const roles = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: project.path, tempRoot: root, projectFacts: () => '',
      engine: async args => {
        const after = flag => args.flatMap((arg, i) => args[i - 1] === flag ? [arg] : []);
        h.started.push({ args, allow: after('--allow'), brief: fs.readFileSync(after('--brief')[0], 'utf8'), images: after('--image').map(file => fs.readFileSync(file)) });
        throw new Error('engine reached');
      } });
    return { ...roles, bootstrap, endpoint, turn, request: (method, payload) => requestControl(bootstrap, { cwd: project.path, leadControl: true }, method, payload) };
  };
  h.researcher = h.pane('talk', 'researcher');
  h.manager = h.pane('p', 'manager');
  return h;
}

test('the Researcher’s tools write letters and start only members that read', async t => {
  const h = await team(t), { tools, list, turn } = h.researcher;
  assert.deepEqual(names(list()).slice(0, 4), ['hand_over', 'tell_manager', 'stop_manager', 'manager_status']);
  assert.ok(names(list()).includes('edit_team'));
  for (const name of ['plan_task', 'record_commit', 'watch_ci', 'waive_check', 'settle_memory', 'update_task']) {
    assert.equal(names(list()).includes(name), false, name);
    await assert.rejects(tools[name]({}), /Hand it over with hand_over/);
  }
  const start = list().find(tool => tool.name === 'start_role').inputSchema.properties;
  assert.deepEqual([start.allow, start.worktree, start.readOnly, !!start.toOwner], [undefined, undefined, undefined, true]);

  await assert.rejects(tools.hand_over({ title: 'Dark login' }), /no words of the owner/);
  turn('automatic');
  await assert.rejects(tools.hand_over({ title: 'Dark login' }), /no words of the owner/, 'older words are not handed over again');
  turn('owner', { text: WORDS, images: [PNG] }, { text: 'And the footer.', images: [] });
  assert.deepEqual(await tools.hand_over({ title: 'Dark login', first: true }), { saved: true, task: 1 });
  assert.deepEqual(h.letters.ownerWords('p', 1), [{ text: WORDS, images: [PNG] }, { text: 'And the footer.', images: [] }]);
  assert.deepEqual(await tools.hand_over({ title: 'Dark login', note: 'Also the help page.', task: 1 }), { saved: true, task: 1 });
  assert.deepEqual(await tools.tell_manager({ text: 'Mind the old browsers.' }), { saved: true });
  assert.deepEqual(h.letters.waiting('p', 'manager').map(letter => [letter.kind, letter.from]), [['task', 'researcher'], ['change', 'researcher'], ['word', 'researcher']]);
  assert.deepEqual(h.delivered, ['p', 'p', 'p'], 'a delivery that fails does not undo a saved letter');
  await assert.rejects(tools.tell_manager({ text: 'x', to: 'owner' }), /Invalid tell_manager arguments/);

  assert.deepEqual(await tools.stop_manager({ reason: 'The owner said stop.' }), { stopped: true, membersStopped: 2 });
  h.stop = { stopped: false, members: 0, failed: ['Build'], kept: false, turnFailed: true };
  assert.match((await tools.stop_manager({ reason: 'x' })).note, /own turn could not be stopped[^]*"Build"[^]*could not be saved/);
  h.stop = { ...h.stop, failed: [], kept: true, turnFailed: false };
  assert.match((await tools.stop_manager({ reason: 'x' })).reason, /Neither the Engineering Manager nor a member/);
  h.stopped.splice(1);
  assert.deepEqual(h.stopped, [['p', 'manager', 'The owner said stop.']]);
  const status = await tools.manager_status();
  assert.deepEqual([status.tasks, status.members, h.delivered.length], [[{ no: 1, title: 'Dark login', state: 'waiting', last: null }], [], 3]);

  const role = { seat: 'developer', title: 'Look', brief: 'Look at it.' };
  for (const writes of [{ allow: ['src/**'] }, { readOnly: false }, { worktree: 'x' }]) await assert.rejects(tools.start_role({ ...role, ...writes }), /only members that read/);
  await assert.rejects(tools.start_roles({ roles: [role, { ...role, allow: ['**'] }] }), /only members that read/);
  // A call of both forms at once: the rights would look at one of them, and the other would start.
  for (const [name, args] of [['start_role', { ...role, allow: ['**'], roles: [role] }], ['start_role', { ...role, roles: [] }], ['start_roles', { roles: [role], allow: ['**'] }], ['start_roles', role]]) {
    await assert.rejects(tools[name](args), /only members that read|one member with start_role/, name);
  }
  assert.equal(h.started.length, 0);
  await assert.rejects(tools.start_role(role), /engine reached/);
  await tools.start_roles({ roles: [role] });
  assert.deepEqual(h.started.map(run => [run.allow, run.args.includes('investigate')]), [[[], true], [[], true]]);
});

test('the manager reports, hands on the words of its task letter and never turns to the owner', async t => {
  const h = await team(t), { tools, list, turn } = h.manager;
  assert.deepEqual(names(list()), ['report', ...names(TOOLS)]);
  assert.equal(list().find(tool => tool.name === 'start_role').inputSchema.properties.toOwner, undefined);
  const role = { seat: 'developer', title: 'Build', allow: ['src/**'] };
  turn('automatic');
  await assert.rejects(tools.start_role({ ...role, brief: 'x', toOwner: true }), /report to the Researcher/);
  await assert.rejects(tools.start_role({ ...role, ownerMessage: true }), /No task is open/);
  await assert.rejects(tools.report({ task: 1, status: 'done', text: 'x' }), /no task 1/);
  const hand = (title, owner) => { const letter = h.letters.add('p', task(title, { owner })); h.letters.started('p', [letter.id]); };
  hand('Dark login', [{ text: WORDS, images: [PNG] }]);
  await assert.rejects(tools.start_role({ ...role, ownerMessage: true }), /engine reached/);
  assert.equal(h.started[0].brief, WORDS);
  assert.deepEqual(h.started[0].images, [Buffer.from(PNG.split(',')[1], 'base64')]);
  hand('Footer', [{ text: 'The footer.', images: [] }]);
  await assert.rejects(tools.start_role({ ...role, ownerMessage: true }), /Several tasks are open: 1, 2/);
  const { failed } = await tools.start_roles({ roles: [role], ownerMessage: true, ownerTask: 2 });
  assert.deepEqual([failed[0].error, h.started[1].brief], ['engine reached', 'The footer.']);
  hand('No words', undefined);
  await assert.rejects(tools.start_role({ ...role, ownerMessage: true, ownerTask: 3 }), /holds no words of the owner/);
  await assert.rejects(tools.start_role({ ...role, brief: 'x' }), /Several tasks are open: 1, 2, 3/);

  assert.deepEqual(await tools.report({ task: 1, status: 'question', text: 'Which blue?', options: ['Navy', 'Sky'] }), { saved: true, task: 1 });
  assert.deepEqual(await tools.report({ task: 2, status: 'done', text: 'Built.' }), { saved: true, task: 2 });
  assert.deepEqual(h.letters.waiting('p', 'researcher').map(letter => [letter.kind, letter.result, letter.text]),
    [['question', undefined, 'Which blue?\n- Navy\n- Sky'], ['report', 'done', 'Built.']]);
  assert.equal((await tools.report({ status: 'done', text: 'The work from before the split.' })).saved, true);
  const loose = h.letters.waiting('p', 'researcher').at(-1);
  h.letters.add('p', word(1));
  h.letters.started('p', [h.letters.add('p', report(3)).id]);
  assert.deepEqual(await h.manager.request('letters.task', {}), { task: 1 }, 'an answer still on its way leaves its task under way');
  assert.deepEqual([loose.kind, loose.task, h.letters.tasks('p').find(({ no }) => no === 1).state], ['report', undefined, 'question']);
  assert.match(h.letters.noticeText([loose]), /The work from before the split\./);
  assert.doesNotMatch(h.letters.noticeText([loose]), /undefined/);
  updateBootstrapMode(h.manager.bootstrap, false);
  await assert.rejects(tools.report({ task: 1, status: 'done', text: 'x' }), /Conductor mode is off/);
});

test('main goes by the bound pane: no request names its sender, and a forged or stale binding does nothing', async t => {
  const h = await team(t), { researcher, manager } = h;
  assert.match((await manager.request('letters.send', { kind: 'task', title: 'x', text: 'x' })).refused, /only reports/);
  assert.match((await manager.request('letters.stop', { reason: 'x' })).refused, /Only the Researcher/);
  assert.match((await manager.request('letters.status', {})).refused, /Only the Researcher/);
  for (const method of ['letters.words', 'letters.task']) assert.match((await researcher.request(method, {})).refused, /Only the Engineering Manager/);
  for (const [method, payload] of [['ci.watch', {}], ['risk.waive', { runIds: [randomUUID()], reason: 'x' }]]) {
    assert.match((await researcher.request(method, payload)).refused, /hand it to the Engineering Manager/);
  }
  await assert.rejects(manager.request('letters.send', { kind: 'word', text: 'x', from: 'researcher' }), /unsupported_request/);
  fs.writeFileSync(manager.bootstrap, JSON.stringify({ ...manager.endpoint, projectId: 'talk' }), { mode: 0o600 });
  await assert.rejects(manager.request('letters.stop', { reason: 'x' }), /control_unavailable/, 'the other pane’s name without its key');
  h.sessions.get('talk').sessionKey = randomUUID();
  await assert.rejects(researcher.tools.hand_over({ title: 'x', note: 'x' }), /did not accept this conversation.*nothing was done/);
  assert.deepEqual([h.letters.tasks('p'), h.stopped], [[], []]);

  // Joined meanwhile: the manager's pane is the one lead, whose letters nobody reads.
  delete h.project.positions;
  fs.writeFileSync(manager.bootstrap, JSON.stringify(manager.endpoint), { mode: 0o600 });
  await assert.rejects(manager.tools.report({ task: 1, status: 'done', text: 'x' }), /one lead/);
});

test('a writer the Researcher’s pane declares is bound read-only without files; the manager’s keeps its own', async t => {
  const h = await team(t), bind = async (pane, id) => {
    const { sessionKey, controlCapability } = h.sessions.get(pane);
    return (await resolveRegistration(h.deps, { runId: id, projectId: pane, sessionKey, capability: controlCapability, cwd: h.project.path, agent: 'claude', allow: ['src/**'], readOnly: false })).run;
  };
  const [reader, writer] = [await bind('talk', randomUUID()), await bind('p', randomUUID())];
  assert.deepEqual([reader.readOnly, reader.allow, writer.readOnly, writer.allow], [true, [], false, ['src/**']]);
});

test('the pane’s position file chooses the list; without one it is today’s, and one that cannot be read opens nothing', async t => {
  const h = await team(t), file = path.join(h.root, 'position-talk.json'), { bootstrap, endpoint } = h.researcher;
  assert.equal(readLeadPosition(bootstrap), 'researcher');
  fs.writeFileSync(file, '{', { mode: 0o600 });
  assert.throws(() => createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: h.project.path, tempRoot: h.root }), /position of this conversation cannot be read/);
  writeLeadTurn(bootstrap, { spec: { terminalId: 'talk', sessionKey: endpoint.sessionKey }, leadTurn: null });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(names(createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: h.project.path, tempRoot: h.root }).list()), [...names(TOOLS), 'discuss']);
});
