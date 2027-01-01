// Real Electron, renderer, shell integration and project Git record. Every CLI and account is a fixture.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { desktopEnvironment } from './native-session-smoke.mjs';
import { markStandIn } from './gui-codex-env.mjs';
import { withGuiLock } from './gui-lock.mjs';
import { testRun } from './test-output.mjs';
import { timeoutScale, waitFor } from './wait.mjs';

const require = createRequire(import.meta.url), root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const { createSmokeStages, closeSmokeApplication } = require('../tests/fixtures/claude-sdk-smoke.cjs');
const { initMemoryTestGit } = require('../tests/helpers/memory-test-repo.cjs');
const { assertLatency } = require('../tests/helpers/latency-budget.cjs');
const cli = path.join(root, 'tests/fixtures/lead-switch-cli.mjs');
const ownerMessages = ['Keep this owner message in the handoff', 'Keep the second owner message', 'Keep the third owner message'];
const heldTurn = 'Hold this owner turn';
const draftText = 'Unsent reading draft with its picture';
const stages = createSmokeStages({ timeoutMs: 30000 * timeoutScale, totalMs: 240000 * timeoutScale });

async function providers(runtime) {
  const bin = path.join(runtime, 'bin');
  await fs.mkdir(bin);
  if (process.platform === 'win32') {
    const system = process.env.SystemRoot || 'C:/Windows';
    const compiler = path.join(system, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
    const launcher = path.join(bin, 'claude.exe');
    const source = path.join(root, 'tests/fixtures/lead-switch-launcher.cs');
    execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + launcher, source], { windowsHide: true, timeout: 25000 });
    for (const name of ['codex.exe', 'agy.exe']) await fs.copyFile(launcher, path.join(bin, name));
    await markStandIn(bin);
    const found = execFileSync(path.join(system, 'System32/where.exe'), ['git.exe'], { encoding: 'utf8', windowsHide: true }).trim();
    const git = found.includes('\n') ? found.slice(0, found.indexOf('\n')).replace(/\r$/, '') : found;
    return [bin, path.dirname(git), path.join(system, 'System32')].join(path.delimiter);
  }
  for (const name of ['claude', 'codex', 'agy']) {
    await fs.writeFile(path.join(bin, name), '#!/bin/sh\nexec "$AGENTRIX_FAKE_NODE" "$AGENTRIX_FAKE_CLI" ' + name + ' "$@"\n', { mode: 0o755 });
  }
  return [bin, '/usr/bin', '/bin'].join(path.delimiter);
}

async function open(env) {
  const app = await electron.launch({ executablePath: require('electron'), cwd: root,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost', root], env, timeout: 25000 * timeoutScale });
  stages.attach(app);
  assert.equal(path.relative(env.AGENTRIX_DATA_DIR, await app.evaluate(({ app }) => app.getPath('userData'))), '');
  return app;
}

const workspace = async page => (await page.evaluate(() => window.agentrix.getState())).value.projects[0];
const pane = async page => (await workspace(page)).terminals[0];
const trace = async (output, name) => (await fs.readFile(path.join(output, name), 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return '';
})).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

// The state of the pane's conversation in the app: running during a turn, idle between turns.
const sourceState = async (page, id) => (await page.evaluate(paneId => window.agentrix.nativeSession.snapshot(paneId), id)).value?.state ?? null;

async function runningClaude(page, id) {
  await waitFor(async () => {
    const terminal = await pane(page);
    return terminal.id === id && terminal.agent === 'claude' && !!terminal.nativeMode && await sourceState(page, id) === 'idle';
  }, 'the Claude conversation is idle');
  const card = page.locator('[data-terminal-id="' + id + '"]');
  await card.locator('.reading-view textarea').waitFor();
  return card;
}

async function startSource(page, projectId, paneId, withRole) {
  await waitFor(async () => {
    const { value } = await page.evaluate(() => window.agentrix.getAgents());
    return value?.claude?.version === '2.1.317' && value?.agy?.version === '1.5.18';
  }, 'discover the installed fixture providers');
  await page.evaluate(async ({ projectId, paneId, withRole }) => {
    const current = await window.agentrix.routingSeats(projectId, paneId);
    const saved = await window.agentrix.saveRouting('project', projectId, { conductor: true, roles: {
      orchestrator: { model: 'claude-opus-5-5', effort: 'high' },
      // The owner adds team members; the independent role runs as the developer, on Codex.
      ...(withRole && { developer: { enabled: true, model: 'gpt-6.2-sol', effort: 'high' } }),
    } }, current.routing.digest ?? null);
    if (!saved.ok) throw new Error(JSON.stringify(saved));
  }, { projectId, paneId, withRole });
  // The small card is the conversation: the owner's first message starts the orchestrator seat's CLI (Claude Code, saved above) in the
  // app and goes to it.
  const first = page.locator('.lead-start textarea');
  await first.fill('Start the conversation'); await first.press('Enter');
  // The session is idle before it takes the first message: the reply marks the end of that first turn.
  await page.locator('[data-terminal-id="' + paneId + '"] .reading-assistant').getByText('Fixture reply to Start the conversation', { exact: true }).waitFor();
  return runningClaude(page, paneId);
}

async function submitOwner(card, text) {
  const composer = card.locator('.reading-view textarea');
  await composer.fill(text);
  await composer.press('Enter');
}

async function sendOwner(page, card, text) {
  await submitOwner(card, text);
  await card.locator('.reading-assistant').getByText('Fixture reply to ' + text, { exact: true }).waitFor();
  await waitFor(async () => await sourceState(page, (await pane(page)).id) === 'idle', 'owner turn is idle');
}

// The conversation in the app draws a switch's notes in its own feed.
async function waitInOldPane(card, text) {
  await card.getByText(text).first().waitFor();
  assert.equal((await pane(card.page())).agent, 'claude', 'the Claude conversation still holds the pane');
}

// Saving a new lead stops a busy conversation at once: the fixture's held turn or background task never ends, nobody is
// asked about them, and the same pane runs on the chosen Antigravity model.
async function switchesAtOnce(page, output, id) {
  await waitFor(async () => (await pane(page)).agent === 'agy', 'the busy Claude conversation stops and Antigravity takes over');
  const { phases } = await page.evaluate(() => window.leadSwitchTiming);
  assert.ok(!phases.some(phase => ['awaiting-choice', 'waiting-background'].includes(phase)), 'no background question: ' + phases.join());
  const state = (await page.evaluate(paneId => window.agentrix.nativeSession.snapshot(paneId), id)).value?.switchState;
  assert.deepEqual([state?.outcome, state?.fromAgent, state?.toAgent, state?.toModel], ['switched', 'claude', 'agy', 'gemini-4-neon']);
  const claude = await trace(output, 'claude-trace.jsonl');
  assert.ok(!claude.some(event => event.backgroundFinished || event.turnFinished === heldTurn), 'the switch did not wait for the held work');
}

async function watchSwitch(page, id) {
  await page.evaluate(id => {
    const timing = window.leadSwitchTiming = { phases: [] };
    document.addEventListener('click', event => {
      if (event.target.closest?.('[data-save]')) timing.savedAt = Date.now();
    }, true);
    window.agentrix.nativeSession.onEvent(event => {
      if (event.terminalId !== id || event.type !== 'switch.updated') return;
      timing.phases.push(event.payload.phase);
      if (event.payload.phase === 'preparing') timing.preparingAt ??= event.receivedAtMs;
    });
    const watch = new MutationObserver(() => {
      const body = document.querySelector('[data-terminal-id="' + id + '"]');
      if (!body?.querySelector('[data-native-session][data-agent="agy"] textarea:not([disabled])')) return;
      timing.inputAt = Date.now();
      watch.disconnect();
    });
    watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled'] });
  }, id);
}

async function measureSwitch(page, output, name) {
  const timing = await page.evaluate(() => window.leadSwitchTiming);
  const agy = await trace(output, 'agy-trace.jsonl'), warm = agy.findLast(event => event.ready).at;
  // The save is the start for a busy conversation too: it stops the turn at once instead of waiting for it.
  const ready = timing.inputAt, begin = timing.savedAt;
  const metrics = { timeToInputMs: ready - begin, readyAndIdleToInputMs: ready - Math.max(warm, begin), preparingToInputMs: ready - timing.preparingAt };
  assert.ok(Object.values(metrics).every(value => Number.isFinite(value) && value >= 0), JSON.stringify({ timing, warm }));
  await fs.writeFile(path.join(output, 'latency.json'), JSON.stringify({ ...metrics, targetStartupMs: warm - timing.savedAt, timeline: { ...timing, warm } }, null, 2));
  const t = { diagnostic: line => console.log(line) };
  assertLatency(t, (name === 'fresh' ? 'busy' : 'idle') + ' routing save to input', metrics.timeToInputMs, Math.max(0, warm - begin) + 300);
  assertLatency(t, name + ' ready and idle to input', metrics.readyAndIdleToInputMs, 300);
  assertLatency(t, name + ' commit and draft to input', metrics.preparingToInputMs, 300);
}

async function attachDraft(card) {
  const box = card.locator('[data-native-session] textarea');
  await box.fill(draftText);
  await box.evaluate(node => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNZkAAAAASUVORK5CYII=';
    const data = new DataTransfer(), bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
    data.items.add(new File([bytes], 'fixture.png', { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: data }));
  });
  const picture = card.locator('.reading-attachments img');
  await picture.waitFor();
  return picture.getAttribute('src');
}
// The routing dialog opens from 团队与模型 at the bottom of the expanded project's Agent tab (and from 完整设置 in the right column's
// settings). Opened by keyboard: a key pressed at once on a slow machine goes where focus is when the dialog is attached.
async function openRouting(page, projectId) {
  if (!(await page.locator('.app-shell.focus-mode').count())) await page.locator('[data-project-id="' + projectId + '"] .panel-name').click();
  // While the project opens its sidebar is not drawn yet and the message box takes the focus: the key is for the opened project.
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  const config = page.locator('.focus-sidebar:visible .team-config');
  await config.focus();
  const focusAtOpen = await page.evaluateHandle(() => {
    const record = { inside: null };
    const watch = new MutationObserver(() => {
      const dialog = document.querySelector('.seats-dialog');
      if (dialog) { watch.disconnect(); record.inside = dialog.contains(document.activeElement); }
    });
    watch.observe(document.body, { childList: true });
    return record;
  });
  await page.keyboard.press('Enter');
  const dialog = page.locator('.seats-dialog');
  await dialog.waitFor();
  assert.equal(await focusAtOpen.evaluate(record => record.inside), true, 'the routing dialog holds focus from the moment it is attached');
  return dialog;
}

async function saveTarget(page, projectId, paneId, beforeSave, model = 'gemini-4-neon') {
  const dialog = await openRouting(page, projectId);
  await dialog.locator('[data-scope="project"]').click();
  await dialog.locator('[data-pick="orchestrator"]').click();
  await dialog.locator('[data-assign="' + model + '"]').click();
  await beforeSave?.();
  await dialog.locator('[data-save]').click();
  await waitFor(async () => (await page.evaluate(({ projectId, paneId }) => window.agentrix.routingSeats(projectId, paneId), { projectId, paneId }))
    ?.effective.orchestrator?.model === model, 'the model routing dialog saved ' + model);
  await dialog.getByRole('button', { name: '关闭', exact: true }).first().click();
}

async function verifySignedOut(page, card, output, id) {
  const note = card;
  await note.getByText(/Antigravity.*(没有登录|登录)/).first().waitFor();
  const source = await pane(page);
  assert.equal(source.id, id);
  assert.equal(source.agent, 'claude');
  const snapshot = (await page.evaluate(paneId => window.agentrix.nativeSession.snapshot(paneId), id)).value;
  await fs.writeFile(path.join(output, 'signed-out-state.json'), JSON.stringify({ source, snapshot }, null, 2));
  assert.equal(source.switchState?.cause, 'agy_auth_required');
  assert.equal(snapshot.switchState?.cause, 'agy_auth_required');
  await sendOwner(page, card, 'Continue on the original Claude session');
  const rows = await trace(output, 'claude-trace.jsonl');
  assert.doesNotMatch(rows.map(event => event.prompt ?? '').join('\n'), /<agentrix-handoff>/);
  await page.reload();
  await note.getByText(/Antigravity 没有登录/).first().waitFor();
  await page.screenshot({ path: path.join(output, 'signed-out.png') });
  await fs.unlink(path.join(output, 'agy-signed-out'));
  await note.getByRole('button', { name: '重试切换', exact: true }).click();
}

async function verifyHandoff(profile, output, card, id, roleId) {
  await waitFor(async () => (await pane(card.page())).agent === 'agy', 'Antigravity takes over the pane');
  await card.locator('.reading-view[data-native-session]').waitFor();
  const target = await pane(card.page());
  assert.equal(target.id, id);
  assert.equal(target.agent, 'agy');
  const folder = path.join(profile, 'handoff', 'lead-switch');
  const [name, ...others] = await fs.readdir(folder);
  assert.ok(name.startsWith(id + '-') && !others.length);
  const handoff = await fs.readFile(path.join(folder, name), 'utf8');
  await fs.writeFile(path.join(output, 'handoff.md'), handoff);
  for (const message of ownerMessages) assert.ok(handoff.includes('> ' + message) && handoff.includes('> Fixture reply to ' + message), message);
  for (const text of ['gemini-4-neon', 'Previous', 'node:sqlite']) {
    assert.ok(handoff.toLowerCase().includes(text.toLowerCase()), text);
  }
  if (path.basename(output) === 'fresh') assert.match(handoff, /^- Branch: \S/m);
  else assert.match(handoff, /^(?:- Branch: \S|- Omitted: Repository \(Git state unavailable\); find it with git status\.)/m);
  if (roleId) {
    assert.ok(handoff.includes(roleId) && handoff.includes('Independent Codex fixture'));
    assert.ok(!(await trace(output, 'codex-trace.jsonl')).some(event => event.finished === roleId));
  }
  assert.doesNotMatch((await trace(output, 'claude-trace.jsonl')).map(event => event.prompt ?? '').join('\n'), /<agentrix-handoff>/);
  const agy = await trace(output, 'agy-trace.jsonl');
  assert.ok(agy.some(event => event.method === 'session/new' && event.ownerStart && event.hasHandoff), 'the new lead received a reference to the handoff file');
  assert.equal(agy.findLast(event => event.ready)?.model, 'gemini-4-neon', 'the new lead runs on the chosen model');
  assert.ok(!agy.some(event => event.method === 'session/prompt'), 'the new lead received no owner message');
}

async function verifyPreviousHistory(page, card, output, id) {
  const before = (await trace(output, 'claude-trace.jsonl')).length;
  const history = card.locator('.room-history');
  await card.locator('.reading-scroll').evaluate(node => { node.scrollTop = 0; });
  await history.locator('.room-seam').filter({ hasText: /Antigravity|Gemini/i }).waitFor();
  for (const message of ownerMessages) await history.getByText('Fixture reply to ' + message, { exact: true }).waitFor();
  assert.equal((await pane(page)).id, id);
  assert.equal((await pane(page)).agent, 'agy');
  assert.equal((await trace(output, 'claude-trace.jsonl')).length, before, 'reading history starts no Claude session');
}

async function verifyPictureHandoff(page, card, output, projectId, id) {
  const draftImage = await attachDraft(card);
  const before = (await trace(output, 'claude-trace.jsonl')).filter(event => event.prompt).length;
  await saveTarget(page, projectId, id, null, 'opus');
  const conversation = await runningClaude(page, id);
  await conversation.locator('.reading-attachments').getByText('已附加 1 张图片，随下一条消息发送').waitFor({ timeout: 5000 * timeoutScale });
  assert.equal(await conversation.locator('.reading-view textarea').inputValue(), draftText);
  // Between conversations in the app the picture travels as its data, so the same picture comes back.
  assert.equal(await conversation.locator('.reading-attachments img').getAttribute('src'), draftImage, 'the carried picture is the pasted one');
  assert.equal((await trace(output, 'claude-trace.jsonl')).filter(event => event.prompt).length, before);
}

async function exerciseSwitch(name, { page, card, evidence, profile, projectId, id, roleId }) {
  // A busy conversation: a held turn that would go on to leave a background task running (gates). The hold marks stay: the
  // switch waits for neither and asks nothing about them.
  if (['fresh', 'gates', 'signed-out'].includes(name)) {
    await fs.writeFile(path.join(evidence, 'hold-turn'), '');
    if (name === 'gates') await fs.writeFile(path.join(evidence, 'hold-background'), '');
    await submitOwner(card, heldTurn);
    await waitFor(async () => await sourceState(page, id) === 'running', 'Claude started the held turn');
  }
  if (name === 'fresh') await card.locator('.reading-view textarea').fill(draftText);
  if (['fresh', 'gates', 'restored'].includes(name)) await watchSwitch(page, id);
  const beforeSave = name === 'signed-out' ? () => fs.writeFile(path.join(evidence, 'agy-signed-out'), '') : null;
  await stages.run(name + ': save the Antigravity seat in the routing dialog', () => saveTarget(page, projectId, id, beforeSave));
  if (['fresh', 'gates'].includes(name)) await stages.run(name + ': the save stops the busy conversation and switches at once',
    () => switchesAtOnce(page, evidence, id));
  if (name === 'signed-out') await stages.run(name + ': stop the old turn at once, show the failed login, then retry', async () => {
    await waitInOldPane(card, /Antigravity 没有登录/);
    // The held turn never ends in the fixture: an idle conversation here is the one the save stopped and kept.
    await runningClaude(page, id);
    await verifySignedOut(page, card, evidence, id);
  });
  await stages.run(name + ': read the handoff after the same pane takes over', () => verifyHandoff(profile, evidence, card, id, roleId));
  if (['fresh', 'restored'].includes(name)) await measureSwitch(page, evidence, name);
  if (name === 'fresh') {
    const view = card.locator('[data-native-session]');
    assert.equal(await view.locator('textarea').inputValue(), draftText);
  }
  await page.screenshot({ path: path.join(evidence, 'switched.png') });
  if (['fresh', 'restored'].includes(name)) await stages.run(name + ': read the original conversation in the same pane', () => verifyPreviousHistory(page, card, evidence, id));
  if (name === 'picture') await stages.run(name + ': carry a pasted picture back to the Claude conversation',
    () => verifyPictureHandoff(page, card, evidence, projectId, id));
}

async function scenario(runtime, searchPath, output, name) {
  const home = path.join(runtime, name), profile = path.join(home, 'profile'), project = path.join(home, 'project');
  const evidence = path.join(output, name), projectId = randomUUID();
  for (const folder of [profile, project, evidence]) await fs.mkdir(folder, { recursive: true });
  initMemoryTestGit(project);
  const env = { ...desktopEnvironment(home), CODEX_HOME: path.join(home, 'codex'), PATH: searchPath, AGENTRIX_DATA_DIR: profile, AGENTRIX_TEST_RESTORE: '1', AGENTRIX_TEST_AGENTS: '1',
    AGENTRIX_FAKE_NODE: process.execPath, AGENTRIX_FAKE_CLI: cli, AGENTRIX_FAKE_OUTPUT: evidence, TEMP: home, TMP: home,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: home };
  if (process.platform === 'win32') delete env.Path;
  await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, projects: [
    { id: projectId, name: 'Lead switch fixture', path: project, kind: 'local', restore: { terminal: false, codex: false } },
  ], settings: { language: 'zh', restoreSessions: true, closeToTray: false, notifications: false } }));
  let app, page, roleId;
  try {
    app = await stages.run(name + ': open isolated application', () => open(env));
    page = await app.firstWindow();
    const { id } = await pane(page);
    let card = await stages.run(name + ': start Claude Code in conductor mode', () => startSource(page, projectId, id, name === 'independent-role'));
    await stages.run(name + ': record three owner turns', async () => {
      for (const message of ownerMessages) await sendOwner(page, card, message);
    });
    if (name === 'independent-role') {
      await fs.writeFile(path.join(evidence, 'hold-role'), '');
      await stages.run(name + ': start a detached fake Codex role', async () => {
        await submitOwner(card, 'Start the independent role');
        await waitFor(async () => {
          const records = await trace(evidence, 'claude-trace.jsonl');
          const failure = records.findLast(record => record.error);
          if (failure) throw new Error(failure.error);
          return records.some(record => record.role);
        }, 'fixture Claude started the independent role');
        await waitFor(async () => (roleId = (await trace(evidence, 'codex-trace.jsonl')).find(event => event.running)?.running), 'fake Codex has a running turn');
        const roleSetup = (await trace(evidence, 'codex-trace.jsonl')).find(event => event.roleSandbox);
        assert.equal(roleSetup?.roleSandbox, 'read-only');
        assert.equal(roleSetup?.approvalPolicy, 'never');
        await waitFor(async () => await sourceState(page, id) === 'idle', 'Claude was ready while the role ran');
      });
      await stages.run(name + ': ask the running fake role', async () => {
        const text = 'Is the independent role still working?';
        const sent = await page.evaluate(({ projectId, paneId, roleId, text }) =>
          window.agentrix.room.send(projectId, paneId, { text, images: [], targets: [{ runId: roleId }] }), { projectId, paneId: id, roleId, text });
        assert.ok(sent.ok, JSON.stringify(sent));
        assert.ok(['queued', 'delivered'].includes(sent.value.deliveries[0]?.status), JSON.stringify(sent.value.deliveries));
        await waitFor(async () => {
          const history = await page.evaluate(({ projectId, paneId }) => window.agentrix.room.entries(projectId, paneId), { projectId, paneId: id });
          return history.value?.entries.some(entry => entry.replyTo?.entryId === sent.value.messageId
            && entry.replyTo.excerpt === text && entry.blocks.some(block => block.text === 'Fixture role answered while working.'));
        }, 'the role reply quotes the owner message in the same pane');
      });
    }
    if (name === 'restored' || name === 'signed-out') {
      await closeSmokeApplication(app, stages);
      app = await open(env);
      page = await app.firstWindow();
      card = await stages.run(name + ': restore the original Claude session', () => runningClaude(page, id));
      // The restored conversation starts its CLI on the next message, resuming the same Claude session.
      await stages.run(name + ': continue the restored conversation', () => sendOwner(page, card, 'Continue after the restart'));
      await waitFor(async () => (await trace(evidence, 'claude-trace.jsonl')).some(event => event.resume), 'Claude confirmed its resume id');
      const records = await trace(evidence, 'claude-trace.jsonl');
      const started = records.find(event => event.resume === null), resumed = records.findLast(event => event.resume);
      assert.equal(resumed.resume, started.sessionId);
      // No switch is under way: an app conversation keeps only its stable run-mode record.
      assert.equal((await page.evaluate(paneId => window.agentrix.nativeSession.snapshot(paneId), id)).value?.switchState?.phase ?? 'stable', 'stable');
    }
    await exerciseSwitch(name, { page, card, evidence, profile, projectId, id, roleId });
  } catch (error) {
    if (page) {
      await page.screenshot({ path: path.join(evidence, 'failure.png'), timeout: 2000 }).catch(() => {});
      const state = await pane(page).catch(() => null);
      const snapshot = state && await page.evaluate(id => window.agentrix.nativeSession.snapshot(id), state.id).catch(() => null);
      const failure = { pane: state, switchState: snapshot?.value?.switchState };
      await fs.writeFile(path.join(evidence, 'failure.json'), JSON.stringify(failure, null, 2));
      console.error('Last pane state:', state?.agent, state?.cliState?.state, failure.switchState);
    }
    throw error;
  } finally {
    try {
      if (name === 'independent-role') {
        await fs.rm(path.join(evidence, 'hold-role'), { force: true });
        if (roleId) await waitFor(async () => (await trace(evidence, 'codex-trace.jsonl')).some(event => event.finished === roleId), 'isolated Codex role finished');
      }
    } finally { await closeSmokeApplication(app, stages); }
  }
}

const temporary = await fs.realpath(os.tmpdir());
const runtime = await fs.mkdtemp(path.join(temporary, 'agx-lead-'));
try {
  const output = await testRun('lead-switch', { root, keep: 8 });
  stages.output(output);
  const requested = process.argv[2];
  const scenarios = ['fresh', 'restored', 'gates', 'independent-role', 'signed-out', 'picture'];
  assert.ok(!requested || scenarios.includes(requested), 'unknown fixture case');
  await withGuiLock('lead-switch', async () => {
    const searchPath = await stages.run('prepare the executable CLI fixtures', () => providers(runtime));
    for (const name of requested ? [requested] : scenarios) await scenario(runtime, searchPath, output, name);
  });
  console.log('PASS: lead switch smoke. Evidence: ' + output);
} catch (error) {
  console.error(error);
  stages.force();
  process.exitCode = 1;
} finally {
  stages.dispose();
  assert.equal(path.dirname(await fs.realpath(runtime)), temporary);
  await fs.rm(runtime, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
