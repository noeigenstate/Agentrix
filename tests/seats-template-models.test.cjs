// 我的默认模板 belongs to this computer: beside an SSH project it is read, edited and saved against this computer's models, never the server's.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { baselineFor, cleanDraft, infoFor, runningFast, savedDigest, withTemplate } = require('../src/features/agents/routing-seats.ts');

const DEEP = ['low', 'medium', 'high', 'xhigh', 'max'];
const SAVED = { conductor: true, roles: { developer: { enabled: true, model: 'claude-opus-5-5', effort: 'xhigh', fast: true },
  architect: { enabled: true, model: 'gpt-6.2-sol', effort: 'xhigh', fast: 'ultrafast' } } };
const available = info => info.catalog.filter(row => row.available).map(row => row.model);

async function opened(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-template-')), reads = [];
  const ssh = { id: 'ssh', name: 'Remote', kind: 'ssh', path: '/srv/app' };
  const store = new RoutingStore({ dataDir: root, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => [ssh],
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), report: error => { throw error; },
    readRemoteModels: async (_id, family) => {
      reads.push(family);
      if (family === 'codex') return [{ model: 'gpt-6.1-mini', supportedReasoningEfforts: ['low', 'medium'], isDefault: true }];
      throw Object.assign(new Error('none on the server'), { code: `${family}_cli_required` });
    },
    checkRemote: async () => { throw Object.assign(new Error('no claude on the server'), { code: 'claude_cli_required' }); } });
  t.after(async () => { store.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  store.observeModels('claude', [{ model: 'claude-opus-5-5', supportedEffortLevels: DEEP, supportsFastMode: true }]);
  store.observeModels('codex', [{ model: 'gpt-6.2-sol', supportedReasoningEfforts: DEEP.slice(0, 4), serviceTiers: ['priority', 'ultrafast'], isDefault: true }]);
  await store.refreshSeats(ssh.id);
  assert.equal(store.setRouting('template', null, SAVED).ok, true);
  return { store, reads, info: store.seatsInfo(ssh.id, null, true) };
}

test('beside an SSH project the template is edited against this computer and the project against its server', async t => {
  const { store, info } = await opened(t), template = infoFor(info, 'template'), alone = store.seatsInfo(null, null, true);
  assert.equal(infoFor(info, 'project'), info);
  assert.ok(!available(info).includes('claude-opus-5-5') && info.remoteRefusals.claude);
  for (const key of ['catalog', 'roles', 'defaults', 'template', 'cliStates']) assert.deepEqual(template[key], alone[key], key);
  assert.ok(available(template).includes('claude-opus-5-5') && available(template).includes('gpt-6.2-sol'));
  assert.deepEqual([template.remoteRefusals, template.issues, template.installed.claude], [{}, [], true]);
  assert.deepEqual(baselineFor(template, 'template'), baselineFor(alone, 'template'));
  assert.equal(runningFast(template, baselineFor(template, 'template').architect), 'ultrafast');
  assert.equal(store.setRouting('template', null, cleanDraft(template, template.template), savedDigest(info, 'template')).ok, true, 'and what it holds is what a save takes');
  const next = { ...SAVED, conductor: false };
  assert.deepEqual([withTemplate(info, next).template, infoFor(withTemplate(info, next), 'template').template], [next, next]);
});

test('this computer’s part comes from what was read already, for the window only', async t => {
  const { store, reads, info } = await opened(t), before = reads.length;
  store.modelCatalog.refresh = () => assert.fail('no list is read again');
  store.observeModels('claude', [{ model: 'claude-opus-6', supportedEffortLevels: DEEP }]);
  assert.ok(available(store.seatsInfo('ssh', null, true).thisComputer).includes('claude-opus-6'), 'a list read later shows in the next answer');
  assert.equal(reads.length, before);
  assert.ok(info.thisComputer);
  assert.equal(store.seatsInfo('ssh').thisComputer, undefined, 'a start is not given it');
  assert.equal(store.seatsInfo(null, null, true).thisComputer, undefined);
});
