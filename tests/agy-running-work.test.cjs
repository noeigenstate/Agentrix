const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TurnQueue } = require('../electron/features/agy-acp/turns.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387', OTHER = '11111111-2222-3333-4444-555555555555';
const RUNNING = `Tool is running as a background task with task id: ${SESSION}/task-1\nTask Description: npm test`;
const AGENT = `Created the following subagent:\n${JSON.stringify({ conversationId: OTHER })}`;
const HEADER = 'Created At: 2026-01-01T00:00:00Z\n';
const planned = (...names) => ({ type: 'PLANNER_RESPONSE', tool_calls: names.map(name => ({ name, args: {} })) });
const result = (status, content) => ({ type: 'GENERIC', status, content });

// What one process is known to run after these ACP calls and these rows of its log: [the process is kept, commands counted].
function work({ calls = [], rows = [] }) {
  const turns = new TurnQueue({}), log = [...rows];
  turns.bind({ sessionId: SESSION, openTaskLog: () => visit => { for (const row of log.splice(0)) visit(row); return false; } });
  for (const [index, { output, ...call }] of calls.entries()) {
    turns.update({ sessionUpdate: 'tool_call', toolCallId: `c${index}`, status: 'in_progress', ...call });
    turns.update({ sessionUpdate: 'tool_call_update', toolCallId: `c${index}`, status: 'completed', rawOutput: output });
  }
  return [turns.running.unfinished(), turns.running.background()];
}

for (const [name, seen] of Object.entries({
  'a command that prints the phrase inside its output': { calls: [{ name: 'run_command', kind: 'execute', output: `x.cjs:30: "${RUNNING}"` }] },
  'a command that prints the task of another session': { calls: [{ name: 'run_command', output: RUNNING.replace(SESSION, OTHER) }] },
  'a command that prints a made-up task': { calls: [{ name: 'run_command', output: RUNNING.replace(SESSION, 'example') }] },
  'a file that starts with the phrase': { calls: [{ name: 'view_file', kind: 'read', output: RUNNING }] },
  'a task list that names a task': { calls: [{ name: 'manage_task', rawInput: { Action: 'list' }, output: RUNNING }] },
  'a file that starts with the sub-agent phrase': { calls: [{ name: 'view_file', output: AGENT }], rows: [planned('view_file'), result('DONE', HEADER + AGENT)] },
  'a logged command that prints the sub-agent phrase': { rows: [planned('run_command'), result('DONE', `x.cjs:200: ${AGENT}`)] },
  'a printed sub-agent phrase whose call was not logged': { rows: [result('DONE', `x.cjs:200: ${AGENT}`)] },
  'a logged command that prints the task phrase': { rows: [planned('run_command'), result('DONE', `${HEADER}Output:\n${RUNNING}`)] },
})) test('nothing is running after ' + name, () => assert.deepEqual(work(seen), [false, 0]));

for (const [name, seen, count] of [
  ['a command agy moved to the background', { calls: [{ name: 'run_command', output: HEADER + RUNNING }] }, 1],
  ['a workflow agy moved to the background', { calls: [{ name: 'run_workflow', output: RUNNING }] }, 1],
  ['a command whose frames name no tool', { calls: [{ kind: 'execute', output: RUNNING }] }, 1],
  ['a command only the log tells of', { rows: [planned('view_file', 'run_command'), result('DONE', 'file'), result('RUNNING', HEADER + RUNNING)] }, 1],
  ['a sub-agent only the log tells of', { rows: [planned('invoke_subagent'), result('DONE', HEADER + AGENT)] }, 0],
  // Unclear results keep the process, and are no known command that a new conversation would be refused for.
  ['a sub-agent call without its conversation', { calls: [{ name: 'invoke_subagent', output: 'ok' }] }, 0],
  ['a start tool that told nothing', { calls: [{ name: 'schedule' }] }, 0],
  ['a result logged as running without a task of this session', { rows: [planned('run_command'), result('RUNNING', RUNNING.replace(SESSION, OTHER))] }, 0],
]) test('the process is kept after ' + name, () => assert.deepEqual(work(seen), [true, count]));
