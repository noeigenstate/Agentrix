// Whether an owner's message arrived in a live Codex session is read from its newest saved turns on, and the conversation view pages as if nobody had looked.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { savedIds } = require('../electron/features/native-session/arrivals.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');

const THREAD = 'arrival-thread', NOTHING_HELD = { evicted: false, items: [] };
// Newest first, as Codex lists them; the message of turn n was sent under the id `sent-n`.
const saved = count => Array.from({ length: count }, (_, index) => count - index).map(n => ({ id: `turn-${n}`, status: 'completed', items: [
  { id: `ask-${n}`, type: 'userMessage', clientId: `sent-${n}`, content: [{ type: 'text', text: `ask ${n}` }] },
  { id: `picture-${n}`, type: 'imageGeneration', status: 'completed', result: '', savedPath: `/pictures/${n}.png` },
  { id: `answer-${n}`, type: 'agentMessage', text: `answer ${n}` }] }));

function codex(t, turns) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-arrival-'))), asked = [], pictures = [];
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const answers = {
    initialize: () => ({ userAgent: 'codex/0.180.0', platformFamily: 'unix' }),
    'thread/resume': () => ({ thread: { id: THREAD, status: { type: 'idle' } }, cwd, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' }),
    'thread/turns/list'(params) {
      asked.push(params);
      const start = Number(params.cursor ?? 0), end = start + params.limit;
      return { data: turns.slice(start, end), nextCursor: end < turns.length ? String(end) : null };
    },
  };
  function spawnProcess() {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        // Agentrix asks what this Codex can do by calls that name no thread.
        const reply = /^(thread\/resume|turn\/)/.test(method) && !params?.threadId ? { error: { code: -32602, message: 'missing threadId' } } : { result: answers[method]?.(params) ?? {} };
        if (id !== undefined) child.stdout.write(`${JSON.stringify({ id, ...reply })}\n`);
      }
      done();
    } });
    return child;
  }
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess, stopChild: async () => {},
    renderImage: (image, _spec, mode) => { pictures.push(mode); return null; } });
  return { factory, asked, pictures, spec: { owner: 'gui', kind: 'local', cwd, providerSessionId: THREAD, initialReplayLimit: 6, env: { CODEX_HOME: cwd } } };
}
async function opened(t, turns) {
  const made = codex(t, turns), runtime = made.factory.create(made.spec, () => {});
  t.after(() => runtime.close());
  await runtime.resume();
  return { ...made, runtime };
}
async function shownFrom(runtime, start) {
  const pages = [];
  for (let cursor = start; cursor;) {
    const { events, nextCursor } = await runtime.loadOlderHistory({ cursor, limit: 20 });
    pages.push(events.map(({ itemId }) => itemId));
    cursor = nextCursor;
  }
  return pages;
}

test('a message in the newest turns is found, also where the replay took the whole conversation, and one that is not there is not', async t => {
  for (const count of [1, 60]) {
    const { runtime } = await opened(t, saved(count));
    assert.deepEqual(await savedIds(runtime, [`sent-${count}`, 'sent-1', 'sent-never']), new Set([`sent-${count}`, 'sent-1']), `${count} turns`);
  }
});

test('the lookup starts at the newest page and ends after ten', async t => {
  const { runtime, asked } = await opened(t, saved(1500)), replayed = asked.length;
  assert.deepEqual(await savedIds(runtime, ['sent-1500', 'sent-1']), new Set(['sent-1500']));
  // A page holds a hundred messages, pictures and answers: two requests of twenty turns.
  assert.deepEqual([asked[replayed].cursor, asked.length - replayed], [null, 20]);
});

test('the conversation view loads the same pages after a lookup, a page whose place was forgotten included', async t => {
  const plain = await opened(t, saved(60)), looked = await opened(t, saved(60)), before = looked.pictures.length;
  await savedIds(looked.runtime, ['sent-never']);
  assert.equal(looked.pictures.length, before, 'no picture is prepared for a reader');
  assert.equal(looked.runtime.historyCursor(NOTHING_HELD), plain.runtime.historyCursor(NOTHING_HELD));
  // The forgotten place first: it goes on after what the reader was given, which reading on changes.
  const forgotten = await shownFrom(plain.runtime, 'page:forgotten');
  assert.ok(forgotten.flat().includes('ask-1'));
  assert.deepEqual(await shownFrom(looked.runtime, 'page:forgotten'), forgotten);
  const next = await opened(t, saved(60)), nextLooked = await opened(t, saved(60));
  await savedIds(nextLooked.runtime, ['sent-never']);
  assert.deepEqual(await shownFrom(nextLooked.runtime, nextLooked.runtime.historyCursor(NOTHING_HELD)), await shownFrom(next.runtime, next.runtime.historyCursor(NOTHING_HELD)));
});

test('the router tells a message saved after the session opened, which the replay did not have', async t => {
  const turns = saved(3), { factory, spec } = codex(t, turns);
  const router = createRouter({ claude: factory, codex: factory, agy: factory, settings: { get: () => ({}) }, emit() {},
    resolveSpec: id => ({ ...spec, projectId: 'p', terminalId: id, agent: 'codex' }) });
  t.after(() => router.close());
  await router.start('p', { agent: 'codex', resume: true });
  turns.unshift(...saved(4).slice(0, 1));
  assert.deepEqual(await router.savedInputs('p', ['sent-4', 'sent-never']), new Set(['sent-4']));
});
