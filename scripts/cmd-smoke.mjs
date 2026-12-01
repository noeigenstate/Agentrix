import { guiCodexEnvironment, markStandIn } from './gui-codex-env.mjs';
// Command Prompt terminals: the shell chosen in settings starts, reports its prompt and directory,
// runs codex through the same wrapper as PowerShell, and restores an interrupted session with "继续".
import { testRun } from './test-output.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import { waitFor, terminalsSettled } from './wait.mjs';

const require = createRequire(import.meta.url);
const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = await testRun('cmd');
const dataDir = path.join(output, 'profile'), codexHome = path.join(output, 'codex-home'), bin = path.join(output, 'bin');
const project = { id: randomUUID(), name: '命令提示符项目', path: path.join(output, '命令提示符 项目'), kind: 'local', seenEvents: [] };
const sessionId = randomUUID();
for (const folder of [dataDir, path.join(codexHome, 'sessions'), bin, path.join(project.path, 'sub')]) await fs.mkdir(folder, { recursive: true });
await exec(path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), ['/nologo', '/target:exe', '/reference:System.Web.Extensions.dll', `/out:${path.join(bin, 'codex.exe')}`, path.join(root, 'tests/fixtures/restore-codex.cs')], { windowsHide: true });
await markStandIn(bin);
// An interrupted Codex turn from the last run, owned by this project.
await fs.writeFile(path.join(codexHome, 'sessions', `rollout-${sessionId}.jsonl`), [
  { type: 'session_meta', payload: { id: sessionId, cwd: project.path, source: 'cli' } },
  { type: 'event_msg', payload: { type: 'task_started' } },
].map(value => JSON.stringify(value)).join('\n') + '\n');
// These checks read the terminal's rows as HTML, so the compatible (DOM) renderer draws them; gpu-terminal-smoke covers the GPU one.
await fs.writeFile(path.join(dataDir, 'workspace.json'), JSON.stringify({ version: 2, projects: [{ ...project, restore: { terminal: true, codex: true, cwd: project.path, threadId: sessionId, interrupted: true } }], settings: { terminalRenderer: 'dom', shell: 'cmd', restoreSessions: true, notifications: false, sound: false, announce: false, closeToTray: false } }));
const env = { ...process.env, ...guiCodexEnvironment(), AGENTRIX_DATA_DIR: dataDir, AGENTRIX_TEST_RESTORE: '1', CODEX_HOME: codexHome };
const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path'); env[pathKey] = bin + path.delimiter + env[pathKey];
delete env.ELECTRON_RUN_AS_NODE; delete env.AGENTRIX_DEV_URL;
const packaged = process.argv.includes('--packaged');
let application, page;
const terminal = async () => (await page.evaluate(() => window.agentrix.getState())).value.projects[0].terminals[0];
const receipt = async () => { try { return JSON.parse(await fs.readFile(path.join(project.path, 'resume-receipt.json'), 'utf8')); } catch { return null; } };
try {
  application = await electron.launch({ executablePath: packaged ? path.join(root, 'release/win-unpacked/Agentrix.exe') : require('electron'), args: packaged ? [] : [root], cwd: root, env, timeout: 30000 });
  page = await application.firstWindow();
  await page.waitForSelector('.project-panel');
  await waitFor(receipt, 'the interrupted session is resumed through Command Prompt', 60000);
  await waitFor(async () => (await receipt())?.continued, 'app-server continuation');
  assert.deepEqual((await receipt()).args, ['app-server', '--listen', 'stdio://']);
  assert.equal((await receipt()).threadId, sessionId);
  assert.match((await receipt()).developerInstructions, /^You run inside Agentrix/);
  assert.equal((await terminal()).shell, 'cmd');
  await waitFor(async () => (await terminal()).cliActive, 'the wrapper reports Codex as started');
  const panel = page.locator(`[data-project-id="${project.id}"]`);
  const { id: terminalId } = await terminal(); let shellSession;
  const shell = panel.locator(`[data-terminal-slot="${terminalId}"]`);
  await page.screenshot({ path: path.join(output, 'cmd-codex.png') });
  const snapshot = await page.evaluate(id => window.agentrix.nativeSession.snapshot(id), terminalId);
  await page.evaluate(p => window.agentrix.nativeSession.stop(p.id, p.runtime), { id: terminalId, runtime: snapshot.value.runtimeSessionId });
  await page.evaluate(id => window.agentrix.restartTerminal(id), terminalId);
  await waitFor(async () => (await terminal()).shellReady, 'cmd ready for manual Codex');
  // Codex has no terminal run: typed at the cmd prompt it asks the host for a native session, and its argument is the
  // first prompt. The host starts Codex as an app-server; the shell never runs it with the typed words.
  await page.evaluate(id => window.agentrix.writeTerminal(id, 'codex "中文参数"\r'), terminalId);
  await waitFor(async () => (await receipt())?.input === '中文参数' && (await terminal()).nativeMode === 'codex-app-server', 'manual Codex opens in native mode with its Chinese argument');
  assert.deepEqual((await receipt()).args, ['app-server', '--listen', 'stdio://']);
  assert.notEqual((await receipt()).threadId, sessionId, 'a typed codex starts its own conversation');
  // Stopping it and opening the terminal again brings the cmd prompt back, which reports itself through its invisible marker.
  const manual = await page.evaluate(id => window.agentrix.nativeSession.snapshot(id), terminalId);
  await page.evaluate(p => window.agentrix.nativeSession.stop(p.id, p.runtime), { id: terminalId, runtime: manual.value.runtimeSessionId });
  await page.evaluate(id => window.agentrix.restartTerminal(id), terminalId);
  await waitFor(async () => { const state = await terminal(); return !state.cliActive && state.shellReady; }, 'back at the cmd prompt after Codex stops');
  shellSession = (await terminal()).sessionId;
  assert.equal(await page.locator('.focus-mode').count(), 0, 'exiting Codex keeps the project in the grid');
  await shell.waitFor({ state: 'hidden' });
  await terminalsSettled(page);
  await page.evaluate(id => window.agentrix.writeTerminal(id, 'cd sub\r'), terminalId);
  await waitFor(async () => { const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'workspace.json'), 'utf8')); return saved.projects[0].restore.cwd === path.join(project.path, 'sub'); }, 'the prompt reports the new directory');
  // Plain shells stay running in the grid; reveal one before checking its rendered prompt.
  await panel.locator('.panel-name').click();
  await page.waitForFunction(() => document.querySelector('.focus-mode') && !document.querySelector('[data-focus-motion]'));
  await shell.waitFor({ state: 'visible' });
  await terminalsSettled(page);
  const rows = shell.locator('.xterm-rows');
  await rows.waitFor({ state: 'visible' });
  // A narrow terminal wraps the prompt across physical rows.
  let text;
  await waitFor(async () => {
    text = (await rows.locator(':scope > div').allTextContents()).join('');
    return text.includes(`${path.join(project.path, 'sub')}>`);
  }, 'the cmd prompt shows the new directory').catch(async error => {
    // CI-only failures need the rendered rows and the buffer, not just the timeout.
    await fs.writeFile(path.join(output, 'prompt-rows.json'), JSON.stringify({ expected: `${path.join(project.path, 'sub')}>`, text, rows: await rows.locator(':scope > div').allTextContents(), state: await terminal() }, null, 1));
    await page.screenshot({ path: path.join(output, 'failure-prompt.png') });
    throw error;
  });
  assert.ok(!text.includes('6973') && !text.includes('Agentrix;prompt'), 'the prompt marker stays invisible');
  await page.screenshot({ path: path.join(output, 'cmd-prompt.png') });
  // The title bar's first page button is 总览 (the sidebar has no way back); this fixture does not pin a language.
  await page.locator('.titlebar .home-nav button').first().click();
  await page.waitForFunction(() => !document.querySelector('.focus-mode') && !document.querySelector('[data-focus-motion]'));
  await shell.waitFor({ state: 'hidden' });
  const returned = await terminal();
  assert.equal(returned.sessionId, shellSession, 'returning to the grid preserves the cmd session');
  assert.ok(!returned.cliActive && returned.shellReady, 'the hidden cmd shell stays ready');
  const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'workspace.json'), 'utf8'));
  assert.equal(saved.projects[0].restore.cwd, path.join(project.path, 'sub'), 'returning to the grid preserves the reported directory');
  await page.screenshot({ path: path.join(output, 'cmd-grid.png') });
  console.log('PASS: Command Prompt terminals start from settings, report prompts and directories, run codex through the wrapper and resume interrupted sessions with 继续');
  console.log('PASS: the current cmd prompt is visible on expansion and the hidden shell stays live on return');
} catch (error) {
  console.error(error); process.exitCode = 1;
  if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
} finally { if (application) await application.close(); }
