import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { hookText, sendHook } = createRequire(import.meta.url)('./claude-hook-client.cjs');

// One of Claude Code's hooks, as a PowerShell statement for an Agentrix terminal (tests/helpers/claude-hook-client.cjs):
// the terminal's own session decides whether it goes over HTTP or through the hook script.
export const claudeHook = (kind, payload) => hookText(kind, payload);

// A terminal's own session file (its pipe, its key and the hook script), from the profile's runtime folder: the one
// bootstrap whose projectId names the terminal, so the smokes do not depend on what main calls the file.
export async function terminalBootstrap(dataDir, terminalId) {
  const runtime = path.join(dataDir, (await fs.readdir(dataDir)).find(name => name.startsWith('runtime-')));
  const read = async entry => { try { return JSON.parse(await fs.readFile(path.join(runtime, entry.name), 'utf8')); } catch { return null; } };
  const entries = (await fs.readdir(runtime, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith('.json'));
  const found = (await Promise.all(entries.map(read))).filter(value => value?.projectId === terminalId && value.pipeName);
  assert.equal(found.length, 1, `one bootstrap names terminal ${terminalId}`);
  return found[0];
}

// The same hook from outside the terminal, for an agent that occupies its shell: sent over the channel the terminal's
// bootstrap names, as Claude Code sends it.
export const sendClaudeHook = (bootstrap, kind, payload) => sendHook(bootstrap, kind, payload);

const projectOf = async (page, id) => (await page.evaluate(() => window.agentrix.getState())).value.projects.find(item => item.id === id);

// A conversation pane of the project, its orchestrator's native session started on the offline Claude CLI the smokes put
// on PATH (tests/fixtures/claude-sdk-cli.cjs). Since beta.8 an agent runs in the app, never in a terminal.
export async function startConversation(page, projectId, waitFor) {
  const terminalId = await page.evaluate(async projectId => {
    const api = window.agentrix, added = await api.addTerminal(projectId, false);
    if (!added.ok) throw new Error(added.error);
    const started = await api.nativeSession.start(added.value, { agent: 'claude' });
    if (!started.ok) throw new Error(started.error);
    return added.value;
  }, projectId);
  await waitFor(async () => {
    const pane = (await projectOf(page, projectId)).terminals.find(item => item.id === terminalId);
    return pane?.cliActive && pane.agent === 'claude' && !!pane.nativeMode && !!pane.nativeRuntimeSessionId;
  }, 'the conversation runs on the offline Claude CLI');
  return terminalId;
}

// One owner round in the project's conversation (started first when it has none): the message is sent as the reading
// view sends it, the offline CLI answers, and the round lights the card once. Nothing after the round completes it again.
export async function runDesktopTask(page, project, turn, waitFor) {
  const previous = (await projectOf(page, project.id)).lastCompletedAt;
  const open = (await projectOf(page, project.id)).terminals.find(item => item.cliActive && item.nativeRuntimeSessionId);
  const terminalId = open?.id ?? await startConversation(page, project.id, waitFor);
  const sent = await page.evaluate(async ({ terminalId, text }) => {
    const pane = (await window.agentrix.getState()).value.projects.flatMap(item => item.terminals).find(item => item.id === terminalId);
    return window.agentrix.nativeSession.send(terminalId, pane.nativeRuntimeSessionId, crypto.randomUUID(), text);
  }, { terminalId, text: `Run desktop test task ${turn}.` });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await waitFor(async () => (await projectOf(page, project.id)).lastCompletedAt !== previous, 'interactive parent task completion');
  const completed = await projectOf(page, project.id);
  await new Promise(resolve => setTimeout(resolve, 300));
  const quiet = await projectOf(page, project.id);
  assert.deepEqual([quiet.lastCompletedAt, quiet.unread], [completed.lastCompletedAt, completed.unread], 'nothing after the round completes it again');
  return terminalId;
}
