const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createLocator } = require('../electron/features/claude-runtime/locator.cjs');
const { createCodexLocator } = require('../electron/features/codex-runtime/locator.cjs');
const { createAgyInspector, supportedExecutable } = require('../electron/features/agy-acp/locator.cjs');
const { inspectClaudeExecutable, resolveClaudeExecutable } = require('../electron/features/claude-sdk/executable.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCliChecks } = require('../electron/features/agents/usage-host.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { claudeState } = require('../electron/agents.cjs');
const { fakeFiles, fakeProbe, NATIVE } = require('./helpers/claude-files.cjs');

// Named layouts on a fake file system with a fake probe and a fake stored PATH: no real program, profile or registry.
const MISSING = { message: '未找到原生 Claude Code，无法通过 API 运行', code: 'native_cli_required' };
const TOOLS = 'D:\\Tools', options = { platform: 'win32', arch: 'x64', home: 'D:\\Users\\u', env: { PATH: 'D:\\bin' } };
const programs = { claude: [createLocator, 'claude.exe', found => found.native?.file], codex: [createCodexLocator, 'codex.exe', found => found.file] };

// A locator bound to `options`. The program's folder is on the stored PATH alone; `reads` counts the searches that read it.
function located(id, entries = {}) {
  const [create, name, fileOf] = programs[id], file = `${TOOLS}\\${name}`, state = { reads: 0, gate: null };
  const files = Object.assign(fakeFiles(entries), { readdir: async () => [] }), { probe, runs } = fakeProbe({}, id === 'codex' ? 'codex-cli 0.166.0' : undefined);
  const bare = create({ files, probe, registry: async () => null, storedPath: async () => { state.reads++; await state.gate; return [TOOLS]; } });
  const locator = { peek: bare.peek, start: () => bare.start(options), locate: () => bare.locate(options), refresh: (_, mode) => bare.refresh(options, mode) };
  return { locator, file, fileOf, files, runs, state, install: mtimeMs => files.put(file, { size: NATIVE, mtimeMs }) };
}

// The host's own wiring of the providers over these locators; `told` counts what the settings were told.
function hostOf(t, { claude = located('claude'), codex = located('codex') } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'first-days-start-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const counts = { told: 0 }, agents = { changed: () => { counts.told++; } };
  const deps = { agents, claudeLocator: claude.locator, codexLocator: codex.locator, resolveClaudeExecutable, inspectClaudeExecutable, claudeState,
    codexExecutable: () => codex.locator.locate().then(found => found.file), app: { isPackaged: false }, t: text => text, generatedImages: {},
    safeStorage: { isEncryptionAvailable: () => false }, createSdkLoader: () => async () => ({}), netRequest: () => () => {}, store: {}, sessions: new Map() };
  Object.assign(deps, createCliChecks(deps));
  const host = createNativeHost(deps), runtime = deps.claudeRuntime = host.createClaudeProvider(directory, createClaudeRuntime);
  t.after(() => runtime.close());
  let codexOptions;
  host.createCodexProvider(given => { codexOptions = given; return {}; });
  const start = id => runtime.create({ runtimeSessionId: id, terminalId: id, projectId: 'p', owner: 'gui', cwd: directory, env: {} }, () => {}).start();
  return { deps, runtime, counts, start, codexFile: () => codexOptions.resolveExecutable() };
}

test('the first start after Claude Code was reinstalled finds it, and a missing one is refused in the same words', async t => {
  const claude = located('claude'), { deps, runtime, counts, start } = hostOf(t, { claude });
  await deps.checkClaude('refresh');
  await assert.rejects(start('gone'), MISSING);
  claude.install();
  counts.told = 0;
  assert.deepEqual(await start('back'), { runtimeSessionId: 'back' });
  assert.equal(claude.locator.peek().native.file, claude.file);
  assert.deepEqual(runtime.facts('p'), [], 'the usage view no longer calls it missing');
  assert.equal(counts.told, 1, 'the settings are told');
});

test('the first start after Codex was reinstalled finds it, and a missing one is still refused', async t => {
  const codex = located('codex'), { counts, codexFile } = hostOf(t, { codex });
  await codex.locator.refresh();
  assert.equal(await codexFile(), null);
  codex.install();
  counts.told = 0;
  assert.equal(await codexFile(), codex.file);
  assert.equal(counts.told, 1);
});

test('an Antigravity start looks anew each time, so the first one after a reinstall finds it', async () => {
  let file = null;
  const inspect = createAgyInspector({ locate: () => file, probe: async () => ({ stdout: '99.0.0' }) });
  assert.equal(await supportedExecutable({}, inspect), null);
  file = 'D:\\agy\\bin\\agy.exe';
  assert.equal(await supportedExecutable({}, inspect), file);
});

for (const id of Object.keys(programs)) {
  test(`a start with ${id} present reads no stored PATH, its updated file included`, async () => {
    const { locator, fileOf, file, runs, state, install } = located(id);
    install(1); await locator.refresh();
    assert.equal(fileOf(await locator.start()), file); assert.deepEqual([state.reads, runs.length], [1, 1]);
    install(2);
    assert.equal(fileOf(await locator.start()), file); assert.deepEqual([state.reads, runs.length], [1, 2]);
  });

  test(`${id} starts share the search that runs, and not an answer held from before`, async () => {
    const { locator, fileOf, file, state, install } = located(id), gate = Promise.withResolvers();
    await locator.refresh();
    state.gate = gate.promise;
    const answers = [locator.refresh(), locator.start(), locator.start()];
    install(); gate.resolve();
    assert.deepEqual((await Promise.all(answers)).map(fileOf), [file, file, file]);
    assert.equal(state.reads, 2);
    // A locate under way gives the held answer: the start beside it still searches.
    const other = located(id);
    await other.locator.refresh(); other.install();
    const [held, found] = await Promise.all([other.locator.locate(), other.locator.start()]);
    assert.deepEqual([fileOf(held) ?? null, fileOf(found), other.state.reads], [null, other.file, 2]);
  });
}
