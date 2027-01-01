// The Codex of scripts/open-latency-smoke.mjs: gui-codex-app-server.cjs with a long history. It answers thread/turns/list from the
// thread's rollout, newest turn first and in pages; every other request, and --version, goes to that stand-in in the same process.
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline'), { PassThrough } = require('node:stream');
const input = process.stdin, others = new PassThrough(), histories = new Map();
Object.defineProperty(process, 'stdin', { value: others });
require('./gui-codex-app-server.cjs');

const ITEMS = {
  user_message: ({ message }, turn) => ({ id: `${turn.id}-question`, type: 'userMessage', content: [{ type: 'text', text: message }] }),
  function_call: row => ({ id: row.call_id, type: 'commandExecution', command: JSON.parse(row.arguments).cmd, cwd: process.cwd(), status: 'completed', exitCode: 0 }),
  agent_message: ({ message }, turn) => ({ id: `${turn.id}-answer`, type: 'agentMessage', text: message }),
};

function readTurns(threadId) {
  const folder = path.join(process.env.CODEX_HOME, 'sessions'), turns = [];
  const file = fs.readdirSync(folder).find(name => name.endsWith(`${threadId}.jsonl`));
  for (const line of file ? fs.readFileSync(path.join(folder, file), 'utf8').split('\n') : []) {
    if (!line) continue;
    const { payload } = JSON.parse(line), turn = turns.at(-1);
    if (payload.type === 'task_started') turns.push({ id: payload.turn_id, status: 'inProgress', items: [] });
    else if (payload.type === 'task_complete') turn.status = 'completed';
    else if (payload.type === 'function_call_output') turn.items.find(item => item.id === payload.call_id).aggregatedOutput = payload.output;
    else if (ITEMS[payload.type]) turn.items.push(ITEMS[payload.type](payload, turn));
  }
  return turns.reverse();
}

function page({ threadId, cursor, limit, itemsView }) {
  if (!histories.has(threadId)) histories.set(threadId, readTurns(threadId));
  const turns = histories.get(threadId), from = Number(cursor ?? 0), data = turns.slice(from, from + limit), next = from + data.length;
  return { data: itemsView === 'notLoaded' ? data.map(turn => ({ ...turn, items: [] })) : data,
    nextCursor: next < turns.length ? String(next) : null, backwardsCursor: null };
}

readline.createInterface({ input }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  // A request without a thread only asks whether this Codex knows the method.
  if (method === 'thread/turns/list' && params?.threadId) process.stdout.write(JSON.stringify({ id, result: page(params) }) + '\n');
  else others.write(line + '\n');
}).on('close', () => others.end());
