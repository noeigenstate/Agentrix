const { test } = require('node:test');
const assert = require('node:assert/strict');

test('dispatch holds keep an ended main turn working and expire without completing it', () => {
  const { CompletionWork, LOST_WORK_TIMEOUT } = require('../electron/completion-work.cjs');
  let now = 1000;
  const work = new CompletionWork({ now: () => now }), snapshot = { state: 'complete', updatedAt: now };
  const held = { count: 1, deadline: now + LOST_WORK_TIMEOUT };
  assert.equal(work.state(snapshot, { held }), 'working');
  assert.equal(snapshot.state, 'complete');
  now = held.deadline;
  assert.equal(work.state(snapshot, { held: { count: 0, deadline: null } }), 'interrupted');
  assert.equal(work.state(snapshot), 'interrupted');
  work.begin();
  assert.equal(work.state({ state: 'working', updatedAt: now }), 'working');
  assert.equal(work.state({ state: 'complete', updatedAt: now + 1 }, { held }), 'complete', 'an already lapsed run cannot expire a new round');
  const fresh = { count: 1, deadline: now + LOST_WORK_TIMEOUT };
  assert.equal(work.state(snapshot, { held: fresh }), 'working');
  assert.equal(work.state(snapshot), 'complete');
  now = fresh.deadline;
  assert.equal(work.state(snapshot), 'complete', 'a run released before its deadline cannot expire that completed round');
});
const { CompletionWork, LOST_WORK_TIMEOUT, isServiceCommand } = require('../electron/completion-work.cjs');

const stamp = at => new Date(at).toISOString();
const complete = { state: 'complete', updatedAt: 2000, turnId: 'turn' };
function fixture(t) {
  let now = 2000;
  const work = new CompletionWork({ now: () => now });
  t.after(() => work.reset());
  return { work, now: at => { now = at; },
    claude: (record, at = now) => work.record({ timestamp: stamp(at), ...record }, 'claude'),
    codex: (payload, at = now) => work.record({ type: 'response_item', timestamp: stamp(at), payload }, 'codex'),
  };
}
const tool = (name, id, input = {}) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, id, input }] } });
const result = (id, toolUseResult = {}, is_error = false) => ({ type: 'user', toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } });
const notice = (id, operation = 'enqueue', status = 'completed') => ({ type: 'queue-operation', operation, content: `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>` });
const call = (name, call_id, args) => ({ type: 'function_call', name, call_id, arguments: JSON.stringify(args) });
const output = (call_id, value) => ({ type: 'function_call_output', call_id, output: JSON.stringify(value) });

test('pending work keeps the project working after main interruption without changing the main round', t => {
  for (const pending of ['task', 'notification', 'review', 'reading', 'queue']) {
    const { work } = fixture(t), interrupted = { state: 'interrupted', updatedAt: 2100 };
    if (pending === 'task') work.start('child', 2000);
    if (pending === 'notification') work.notifications.add('child');
    if (pending === 'review') work.reviewAt = 2000;
    if (pending === 'reading') work.reading = true;
    assert.equal(work.state(interrupted, { queued: pending === 'queue' }), 'working', pending);
    assert.equal(work.mainTurn(interrupted).state, 'interrupted', pending);
    work.reset(); assert.equal(work.state(interrupted), 'interrupted');
  }
});

test('a running CLI with no activity record publishes no main-round time, never 0', t => {
  const { work } = fixture(t);
  assert.deepEqual(work.mainTurn(null), { state: 'unknown', updatedAt: null, background: null });
  assert.equal(work.mainTurn().updatedAt, null);
  assert.equal(work.mainTurn(complete).updatedAt, 2000);
});

test('service command table excludes persistent servers and watchers but retains finite jobs', () => {
  const services = [
    ...['npm', 'pnpm', 'yarn', 'bun'].flatMap(manager => ['dev', 'start', 'serve', 'preview', 'watch']
      .flatMap(script => [`${manager} ${script}`, `${manager} run ${script} -- --port 5173`])),
    'vite', 'vite --host 0.0.0.0', 'vite preview', 'next dev', 'next start -p 3000', 'nuxt dev', 'astro dev',
    'webpack serve', 'webpack-dev-server --port 8080', 'electron-vite dev', 'nodemon server.js',
    'tsc -w', 'tsc -p tsconfig.json -w', 'tsc --watch', 'node watcher.js --watch', 'vitest --watch',
    'python -m http.server 8000', 'python3 -m http.server', 'uvicorn app:app --reload', 'flask run',
    'rails s', 'rails server', 'docker compose up', 'docker compose -f dev.yml up --build',
    'tail -f app.log', 'tail -n 20 -f app.log', 'jupyter notebook', 'jupyter lab', 'hugo server', 'jekyll serve',
    'S="/scratch" && node "$S/gray-preview.mjs"', 'node tools/preview.mjs', 'node scripts/dev-server.cjs',
    'npx vite --host', 'npx --yes next dev', 'pnpm exec tsc -w', 'bunx astro dev',
    'cd "/work/my app" && env NODE_ENV=development PORT=5173 npm run dev',
    "env -i FLAG='two words' cd '/work/app' && env --unset OLD tsc -w",
    'cd /d "C:\\work\\app" && NODE_ENV=development pnpm run preview',
  ];
  const jobs = [
    'npm run build', 'npm test', 'npm run test:desktop', 'pnpm run build', 'yarn test', 'bun test',
    'vite build', 'codex exec "check npm run dev"', 'node scripts/completion-smoke.mjs', 'pytest', 'cargo test',
    'tsc', 'docker compose up -d', 'docker compose -f dev.yml up --detach', 'tail -n 20 app.log',
    'cd /work/app && env CI=true npm run build', 'env CI=true vite build',
    'S=/scratch && npm run build', 'node scripts/completion-smoke.mjs --output /tmp/preview.mjs',
    'npx vite build', 'pnpm exec vite build',
    'npm run development', 'node -e "console.log(\'--watch\')"', '', undefined,
    'cd /work/app\nnode -e ' + '"quoted text" '.repeat(40),
  ];
  for (const [commands, expected] of [[services, true], [jobs, false]]) for (const command of commands) {
    assert.equal(isServiceCommand(command), expected, String(command));
  }
});

test('Claude services never become pending work, including automatic backgrounding and SDK task receipts', t => {
  for (const run_in_background of [true, false]) {
    const h = fixture(t), { work } = h;
    h.claude(tool('Bash', 'dev', { command: 'cd /work/app && env PORT=5173 npm run dev', run_in_background }));
    work.native({ type: 'system', subtype: 'task_started', tool_use_id: 'dev', task_id: 'server' }, 'claude', 2050);
    h.claude(result('dev', { backgroundTaskId: 'server' }));
    assert.equal(work.tasks.size, 0);
    assert.equal(work.state(complete), 'complete', 'a still-running server cannot hold an ended parent');
    h.now(2000 + 2 * LOST_WORK_TIMEOUT); assert.equal(work.state(complete), 'complete');
    h.claude(notice('server')); h.claude(notice('server', 'remove'));
    work.native({ type: 'system', subtype: 'task_notification', task_id: 'server', status: 'completed' }, 'claude', 2200);
    assert.equal(work.state(complete), 'complete', 'service receipts cannot create a phantom parent review');
  }
});

test('a service command also retires SDK launches received before their Bash input', t => {
  for (const tool_use_id of ['dev', undefined]) {
    const h = fixture(t), { work } = h;
    work.native({ type: 'system', subtype: 'task_started', tool_use_id, task_id: 'server' }, 'claude', 1900);
    assert.equal(work.tasks.size, 1, 'the command is not known yet');
    h.claude(tool('Bash', 'dev', { command: 'npm run dev', run_in_background: true }));
    h.claude(result('dev', { backgroundTaskId: 'server' }));
    assert.equal(work.tasks.size, 0); assert.equal(work.state(complete), 'complete');
    h.claude(notice('server')); assert.equal(work.state(complete), 'complete');
  }
});

test('Claude matches async agent ids, auto-backgrounded shells and failed/killed notifications without treating tool acknowledgments as completion', t => {
  const h = fixture(t), { work } = h;
  h.claude(tool('Agent', 'agent', { run_in_background: 'true' }));
  h.claude(result('agent', { isAsync: true, status: 'async_launched', agentId: 'a123' }));
  h.claude(tool('Bash', 'shell'));
  h.claude(result('shell', { backgroundTaskId: 'b123' }));
  assert.equal(work.tasks.size, 2); assert.equal(work.state(complete), 'working');
  h.claude(notice('a123', 'enqueue', 'failed'));
  assert.equal(work.tasks.size, 1); assert.equal(work.state(complete), 'working');
  h.claude(notice('b123', 'enqueue', 'killed'));
  assert.equal(work.tasks.size, 0); assert.equal(work.state(complete), 'working');
  h.claude({ type: 'queue-operation', operation: 'dequeue' });
  assert.equal(work.state(complete), 'working', 'anonymous dequeue cannot identify which message was delivered');
  h.claude(notice('a123', 'remove')); h.claude(notice('b123', 'remove'));
  assert.equal(work.state(complete), 'working', 'parent review must end');
  h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2100);
  assert.equal(work.state({ ...complete, updatedAt: 2100 }), 'complete');
});

test('TaskOutput running preserves the launch time, only terminal status or successful stops retire the matching task', t => {
  const h = fixture(t), { work } = h;
  h.claude(tool('Bash', 'launch', { run_in_background: true }));
  h.claude(result('launch', { backgroundTaskId: 'b123' }));
  h.claude(tool('TaskOutput', 'poll', { task_id: 'b123' }));
  h.claude(result('poll', { task: { task_id: 'b123', status: 'running' } }));
  assert.equal(work.state(complete), 'working');
  h.claude(tool('TaskStop', 'failed-stop', { task_id: 'b123' })); h.claude(result('failed-stop', {}, true));
  assert.equal(work.state(complete), 'working');
  h.claude(tool('TaskOutput', 'done', { task_id: 'b123' }));
  h.claude(result('done', { task: { task_id: 'b123', status: 'completed' } }));
  assert.equal(work.state(complete), 'complete');
});

test('human queue handoff blocks the idle gap, while cancelled task notifications need no review', t => {
  const h = fixture(t), { work } = h;
  h.claude({ type: 'queue-operation', operation: 'remove', content: 'Next task', reason: 'submitted' }, 2050);
  assert.equal(work.state(complete), 'working');
  h.claude({ type: 'assistant', uuid: 'done', message: { content: [], stop_reason: 'end_turn' } }, 2200);
  assert.equal(work.state({ ...complete, updatedAt: 2200 }), 'complete');
  h.claude(notice('finished'), 2300);
  h.claude({ ...notice('finished', 'remove'), reason: 'cleared_on_cancel' }, 2400);
  assert.equal(work.state({ ...complete, updatedAt: 2400 }), 'complete');
});

test('queued owner model input holds an older Stop regardless of its prefix', t => {
  const prompts = ['/custom-review the patch', '/review', '/doctor', '/statusline', '<request>Review the patch</request>', '# Review the patch', '!Important\nReview the patch',
    '<command-name>/custom-review</command-name>\n<command-message>custom-review</command-message>',
    '<command-message>example:settings</command-message>\n<command-name>/example:settings</command-name>'];
  for (const prompt of prompts) for (const receipt of ['user', 'attachment', 'sdk']) {
    const h = fixture(t), { work } = h;
    h.claude({ type: 'user', message: { content: 'First task' } }, 1000);
    h.claude({ type: 'queue-operation', operation: 'enqueue', content: prompt }, 1500);
    const stop = { type: 'system', subtype: 'stop_hook_summary', uuid: 'first-stop' };
    h.claude(stop, 2000);
    const previous = { ...work.turn };
    // No named remove/dequeue: the actual receipt must guard the stored Stop on its own.
    h.now(2100);
    if (receipt === 'attachment') h.claude({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt } });
    else if (receipt === 'sdk') work.native({ type: 'user', turnOrigin: 'sdk', promptSource: 'sdk', entrypoint: 'agentrix-sdk', message: { content: prompt } }, 'claude', 2100);
    else h.claude({ type: 'user', turnOrigin: 'human', promptSource: 'queued', message: { content: prompt } });
    assert.equal(work.reviewAt, 2100, `${receipt}: ${prompt}`);
    h.claude(stop, 2000);
    work.end(previous.updatedAt); // applyActivity replays the stored Stop too.
    assert.equal(work.state(previous), 'working', 'the predecessor cannot finish delivered owner work');
    assert.equal(work.mainTurn().state, 'working');
    h.now(2300);
    const ownStop = { type: 'system', subtype: 'stop_hook_summary', uuid: 'second-stop' };
    h.claude(ownStop);
    assert.equal(work.reviewAt, 0);
    assert.equal(work.state(work.turn), 'complete', 'only this input\'s end releases review');
    h.claude(ownStop); h.claude(stop, 2000);
    assert.equal(work.reviewAt, 0, 'repeated or old Stops never start review');
    assert.equal(work.state(work.turn), 'complete');
  }
});

test('local commands and machine receipts never create owner review', t => {
  const inputs = [
    ['/model'], ['/model opus'], ['/clear'], ['/context'],
    ['<command-name>/model</command-name>\n<command-message>model</command-message>'],
    ['!echo done'], ['<bash-input>echo done</bash-input>'],
    ['<bash-stdout>done</bash-stdout><bash-stderr></bash-stderr>'],
    ['echo done', { commandMode: 'bash' }],
    ['<local-command-stdout>Saved locally</local-command-stdout>'],
    ['<system-reminder>Injected context</system-reminder>'],
    ['# AGENTS.md instructions for /synthetic\n<INSTRUCTIONS>Rules</INSTRUCTIONS>'],
    ['<request>Machine work</request>', { promptSource: 'system' }],
    ['# Machine work', { isMeta: true }],
    ['/custom-review', { humanTurn: false }],
  ];
  for (const [prompt, flags = {}] of inputs) for (const receipt of ['user', 'attachment', 'remove', 'dequeue']) {
    const h = fixture(t), { work } = h;
    h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2000);
    const previous = { ...work.turn };
    h.now(2100);
    if (receipt === 'user') h.claude({ type: 'user', ...flags, message: { content: prompt } });
    else if (receipt === 'attachment') h.claude({ type: 'attachment', attachment: { type: 'queued_command', prompt, ...flags } });
    else h.claude({ type: 'queue-operation', operation: receipt, content: prompt, ...flags });
    assert.equal(work.reviewAt, 0, `${receipt}: ${prompt}`);
    assert.equal(work.state(previous), 'complete');
    assert.equal(work.mainTurn().state, 'complete', 'local output cannot invent a working model turn');
  }
});

test('catalogued local commands and command-message-first wrappers never arm or hold a round', t => {
  const names = ['theme', 'ide', 'sandbox', 'privacy-settings', 'feedback', 'bug', 'upgrade',
    'cd', 'color', 'copy', 'desktop', 'diff', 'keybindings', 'install-github-app', 'install-slack-app',
    'mobile', 'voice', 'rename', 'session', 'scroll-speed', 'skills', 'tasks', 'skill-doctor', 'tui',
    'reload-plugins', 'reload-skills', 'chrome', 'stickers', 'radio', 'advisor', 'remote-env', 'use-case',
    'usage-credits', 'rate-limit-options', 'focus', 'cloud-plugins', 'artifacts',
    'allowed-tools', 'settings', 'reset', 'new', 'share', 'app', 'ios', 'android', 'name', 'continue',
    'remote', 'stats', 'plugins', 'marketplace', 'checkpoint', 'undo', 'quit', 'extra-usage'];
  for (const name of ['model', ...names]) for (const wrapped of [false, true]) for (const receipt of ['user', 'attachment', 'remove', 'dequeue']) {
    const h = fixture(t), { work } = h;
    const prompt = wrapped ? `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args></command-args>` : '/' + name;
    h.claude({ type: 'queue-operation', operation: 'enqueue', content: prompt }, 1500);
    h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2000);
    const previous = work.turn;
    if (receipt === 'user') h.claude({ type: 'user', message: { content: prompt } }, 2100);
    else if (receipt === 'attachment') h.claude({ type: 'attachment', attachment: { type: 'queued_command', prompt } }, 2100);
    else h.claude({ type: 'queue-operation', operation: receipt, content: prompt }, 2100);
    assert.equal(work.reviewAt, 0, `${receipt}: ${prompt}`);
    assert.equal(work.turn, previous, 'no local command creates a model turn');
    assert.equal(work.state(previous), 'complete');
  }
});

test('Codex CLI-style agent ids, wait statuses and resumed workers count each outstanding task', t => {
  const h = fixture(t), { work } = h;
  h.codex(call('spawn_agent', 'spawn', {})); h.codex(output('spawn', { agent_id: 'worker' }));
  assert.equal(work.state(complete), 'working');
  h.codex(call('wait', 'pending', { ids: ['worker'] })); h.codex(output('pending', { status: {}, timed_out: true }));
  assert.equal(work.state(complete), 'working');
  h.codex(call('wait', 'finished', { ids: ['worker'] })); h.codex(output('finished', { status: { worker: { completed: 'reply' } } }));
  assert.equal(work.state(complete), 'complete');
  h.codex(call('send_input', 'resume', { id: 'worker', message: 'Continue' })); h.codex(output('resume', {}));
  assert.equal(work.state(complete), 'working');
  h.codex(call('close_agent', 'close', { id: 'worker' })); h.codex(output('close', { previous_status: 'running' }));
  assert.equal(work.state(complete), 'complete');
});

test('todo/plan items do not hold an ended turn when the owner needs to answer', t => {
  const h = fixture(t);
  h.claude(tool('TodoWrite', 'todos', { todos: [{ status: 'pending' }, { status: 'in_progress' }] }));
  assert.equal(h.work.state(complete), 'complete');
  h.codex(call('update_plan', 'plan', { plan: [{ step: 'Wait for owner', status: 'in_progress' }] }));
  assert.equal(h.work.state(complete), 'complete');
});

test('missing receipts and discarded history fail closed while partial history holds completion', t => {
  const h = fixture(t), { work } = h;
  h.claude(tool('Agent', 'lost', { run_in_background: true }));
  assert.equal(work.state(complete), 'working');
  h.now(2000 + LOST_WORK_TIMEOUT - 1); assert.equal(work.state(complete), 'working');
  h.now(2000 + LOST_WORK_TIMEOUT); assert.equal(work.state(complete), 'interrupted');
  work.reset(); work.reading = true; assert.equal(work.state(complete), 'working');
  h.now(2000 + 2 * LOST_WORK_TIMEOUT); assert.equal(work.state(complete), 'working', 'history and parent review are not missing task receipts');
  work.reset(); work.uncertain = true; assert.equal(work.state(complete), 'interrupted');
});

test('quiet jobs wait 12 hours from launch, independent of the parent stop, polling and late launch receipts', t => {
  const h = fixture(t), { work } = h, launched = 2000;
  assert.equal(LOST_WORK_TIMEOUT, 12 * 60 * 60 * 1000);
  h.claude(tool('Bash', 'quiet', { command: 'npm run build', run_in_background: true }), launched);
  h.claude(result('quiet', { backgroundTaskId: 'shell' }), launched + 10000);
  h.now(launched + 60 * 60 * 1000);
  assert.equal(work.state(complete), 'working', 'a quiet hour-long command is still running');
  h.claude(tool('TaskOutput', 'poll', { task_id: 'shell' }));
  h.claude(result('poll', { task: { task_id: 'shell', status: 'running' } }));
  h.now(launched + 6 * 60 * 60 * 1000);
  assert.equal(work.state(complete), 'working', 'a quiet job can run for several hours');
  h.now(launched + LOST_WORK_TIMEOUT - 1); assert.equal(work.state(complete), 'working');
  h.claude(tool('TaskOutput', 'late-poll', { task_id: 'shell' }));
  h.claude(result('late-poll', { task: { task_id: 'shell', status: 'running' } }));
  h.now(launched + LOST_WORK_TIMEOUT);
  assert.equal(work.state(complete), 'interrupted');
  assert.equal(work.tasks.size, 0);
  work.begin(); assert.equal(work.state(complete), 'complete', 'a fresh real input can recover after expiry');
});

test('the lost-receipt timer wakes at the launch deadline without another transcript callback', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2000 });
  let state;
  const work = new CompletionWork({ changed: () => { state = work.state(complete); } });
  t.after(() => work.reset());
  work.record({ ...tool('Agent', 'lost', { run_in_background: true }), timestamp: stamp(2000) }, 'claude');
  t.mock.timers.tick(60 * 60 * 1000); state = work.state(complete);
  t.mock.timers.tick(LOST_WORK_TIMEOUT - 60 * 60 * 1000 - 1); assert.equal(state, 'working');
  t.mock.timers.tick(1); assert.equal(state, 'interrupted');
});

test('TaskStop and KillShell calls name the task even without a later notification, and failed stops restore it', t => {
  for (const name of ['TaskStop', 'KillShell']) {
    const h = fixture(t), { work } = h;
    h.claude(tool('Bash', 'launch', { run_in_background: true }));
    h.claude(result('launch', { backgroundTaskId: 'shell' }));
    const args = name === 'TaskStop' ? { task_id: 'shell' } : { shell_id: 'shell' };
    h.claude(tool(name, 'failed', args)); assert.equal(work.tasks.size, 0);
    h.claude(result('failed', {}, true)); assert.equal(work.tasks.size, 1);
    h.claude(tool(name, 'stop', args)); assert.equal(work.tasks.size, 0);
    h.claude(result('stop', { message: 'Successfully stopped task', task_id: 'shell', task_type: 'local_bash' }));
    assert.equal(work.state(complete), 'complete');
  }
});

test('every terminal notification status retires its task; archived API requests cannot replay task events', t => {
  for (const status of ['completed', 'failed', 'killed', 'stopped']) {
    const h = fixture(t), { work } = h;
    h.claude(tool('Agent', 'launch', { run_in_background: true }));
    h.claude(result('launch', { isAsync: true, agentId: 'worker' }));
    h.claude({ type: 'api-request-blob', message: { content: notice('worker', 'enqueue', status).content } });
    assert.equal(work.tasks.size, 1);
    h.claude(notice('worker', 'enqueue', status)); assert.equal(work.tasks.size, 0);
    assert.equal(work.state(complete), 'working', 'the notification still awaits parent review');
  }
});

test('untracked historical notifications cannot hold completion, but delivery still starts parent review', t => {
  for (const status of ['completed', 'failed', 'killed', 'stopped']) {
    const h = fixture(t), { work } = h;
    const content = `<task-notification>\n<task-id>old-shell</task-id>\n<tool-use-id>old-launch</tool-use-id>\n<status>${status}</status>\n<summary>Previous shell ended</summary>\n</task-notification>`;
    h.claude({ type: 'system', subtype: 'compact_boundary' }, 1900);
    h.claude({ type: 'queue-operation', operation: 'enqueue', content });
    h.claude({ type: 'queue-operation', operation: 'dequeue' }, 2050);
    h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2100);
    assert.equal(work.tasks.size, 0);
    assert.equal(work.notifications.size, 0, 'an orphan receipt cannot invent pending work');
    assert.equal(work.state(work.turn), 'complete');
    assert.equal(work.timer, null);
    h.claude({ type: 'user', isMeta: true, message: { content: `Context\n${content}\nMore context` } }, 2200);
    assert.equal(work.state(complete), 'working', 'an actually delivered result still needs review');
    h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2300);
    assert.equal(work.state(work.turn), 'complete');
  }
});

test('orphan and repeated receipts preserve tracked work and its queued parent review across compaction', t => {
  const h = fixture(t), { work } = h;
  h.claude(tool('Bash', 'launch', { command: 'npm test', run_in_background: true }));
  h.claude(result('launch', { backgroundTaskId: 'shell' }));
  h.claude({ type: 'system', subtype: 'compact_boundary' }, 2050);
  h.claude(notice('old-shell', 'enqueue', 'killed'), 2100);
  h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2200);
  assert.equal(work.tasks.size, 1); assert.equal(work.state(work.turn), 'working');
  h.claude(notice('shell'), 2300);
  h.claude(notice('shell'), 2400);
  assert.equal(work.tasks.size, 0); assert.deepEqual([...work.notifications], ['shell']);
  h.claude({ type: 'queue-operation', operation: 'dequeue' }, 2500);
  assert.equal(work.state(work.turn), 'working', 'anonymous dequeue cannot consume a tracked review');
  h.claude({ type: 'user', message: { content: notice('shell').content } }, 2600);
  assert.equal(work.state(work.turn), 'working');
  h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2700);
  assert.equal(work.state(work.turn), 'complete');
  h.claude(notice('shell'), 2800);
  assert.equal(work.state(work.turn), 'complete', 'a late duplicate cannot recreate a finished review');
});

test('Codex shell sessions and yielded cells do not hold completion or start a lost-work timer', t => {
  const h = fixture(t), { work } = h;
  h.codex({ type: 'custom_tool_call', name: 'exec', call_id: 'launch', input: 'two commands' });
  h.codex({ type: 'custom_tool_call_output', call_id: 'launch', output: [
    { type: 'text', text: '{"session_id":11}\n{"session_id":22}' },
  ] });
  h.codex({ type: 'custom_tool_call', name: 'exec', call_id: 'poll', input: 'tools.write_stdin({chars:"",session_id:11}); tools.write_stdin({session_id:22});' });
  h.codex({ type: 'custom_tool_call_output', call_id: 'poll', output: [{ type: 'text', text: '{"exit_code":130}\n{"session_id":22}' }] });
  assert.equal(work.tasks.size, 0);
  h.codex({ type: 'custom_tool_call', name: 'exec', call_id: 'yielded', input: 'text(await tools.write_stdin({session_id:22}));' });
  h.codex({ type: 'custom_tool_call_output', call_id: 'yielded', output: 'Script running with cell ID cell-1' });
  assert.equal(work.tasks.size, 0); assert.equal(work.state(complete), 'complete'); assert.equal(work.timer, null);
  h.now(2000 + 2 * LOST_WORK_TIMEOUT); assert.equal(work.state(complete), 'complete');
  h.codex(call('wait', 'cell-wait', { cell_id: 'cell-1' }));
  h.codex({ type: 'function_call_output', call_id: 'cell-wait', output: [{ type: 'text', text: '{"exit_code":0}' }] });
  assert.equal(work.tasks.size, 0); assert.equal(work.calls.size, 0); assert.equal(work.state(complete), 'complete');
});

test('Codex list-agent statuses discard completed children without retaining reply text', t => {
  const h = fixture(t);
  h.codex(call('spawn_agent', 'spawn', {})); h.codex(output('spawn', { task_name: '/root/child' }));
  h.codex(call('list_agents', 'list', {})); h.codex(output('list', { agents: [{ agent_name: '/root/child', agent_status: { completed: true } }] }));
  assert.equal(h.work.tasks.size, 0); assert.equal(h.work.state(complete), 'complete');
});

test('remote clock offsets keep launch deadlines and parent review in the local clock', t => {
  for (const offset of [-4 * LOST_WORK_TIMEOUT, 4 * LOST_WORK_TIMEOUT]) {
    const h = fixture(t), { work } = h;
    work.record({ ...tool('Bash', 'shell', { run_in_background: true }), timestamp: stamp(2000 - offset) }, 'claude', offset);
    assert.equal(work.state(complete), 'working');
    h.now(2000 + LOST_WORK_TIMEOUT - 1); assert.equal(work.state(complete), 'working');
    h.now(2000 + LOST_WORK_TIMEOUT); assert.equal(work.state(complete), 'interrupted');
  }
});

test('a summary-free delivered notification keeps its worker description through enqueue and duplicate receipts', t => {
  const h = fixture(t), { work } = h;
  h.claude(tool('Agent', 'launch', { run_in_background: true, description: 'Verify the parser', prompt: 'PRIVATE WORKER PROMPT' }), 2000);
  h.claude(result('launch', { isAsync: true, agentId: 'worker' }), 2010);
  h.claude({ type: 'assistant', message: { content: [], stop_reason: 'end_turn' } }, 2100);
  const content = '<task-notification><task-id>worker</task-id><status>completed</status></task-notification>';
  h.claude({ type: 'queue-operation', operation: 'enqueue', content }, 2200);
  assert.equal(work.mainTurn().state, 'complete');
  h.claude({ type: 'queue-operation', operation: 'remove', content, reason: 'absorbed_mid_turn' }, 2300);
  h.claude({ type: 'attachment', attachment: { type: 'queued_command', prompt: content } }, 2310);
  assert.deepEqual(work.mainTurn().background, { text: 'Verify the parser', summary: 'Verify the parser', count: 1, at: 2300 });
  assert.doesNotMatch(JSON.stringify(work.mainTurn()), /PRIVATE WORKER PROMPT/);
  h.claude({ type: 'system', subtype: 'stop_hook_summary' }, 2400);
  assert.equal(work.mainTurn().state, 'complete');
  h.claude({ type: 'user', message: { content } }, 2500);
  assert.equal(work.mainTurn().state, 'complete');
  assert.equal(work.state(work.turn), 'complete');
});

test('orphan notifications and clock-skewed reviewAt expire after 12 hours via timer without poisoning later rounds', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2000 });
  for (const mode of ['notification', 'reviewAt']) {
    const base = Date.now();
    let state;
    const work = new CompletionWork({ changed: () => { state = work.state(complete); } });
    t.after(() => work.reset());
    if (mode === 'notification') {
      work.record({ ...tool('Agent', 'child', { run_in_background: true }), timestamp: stamp(base) }, 'claude');
      work.record({ ...result('child', { isAsync: true, agentId: 'worker' }), timestamp: stamp(base + 10) }, 'claude');
      t.mock.timers.tick(100);
      work.record({ ...notice('worker', 'enqueue', 'completed'), timestamp: stamp(base + 100) }, 'claude');
      assert.equal(work.tasks.size, 0); assert.equal(work.notifications.size, 1);
    } else {
      t.mock.timers.tick(100);
      work.begin(base + 100);
      work.end(base + 90); // Earlier timestamp from clock skew leaves reviewAt pending.
      assert.equal(work.reviewAt, base + 100);
    }
    state = work.state(complete);
    assert.equal(state, 'working', `${mode} holds completion before deadline`);
    t.mock.timers.tick(LOST_WORK_TIMEOUT - 1);
    assert.equal(state, 'working', `${mode} still waits 1 ms before 12 h`);
    t.mock.timers.tick(1);
    assert.equal(state, 'interrupted', `${mode} fails closed at 12 h via timer`);
    assert.equal(work.notifications.size, 0); assert.equal(work.reviewAt, 0);
    work.begin(Date.now());
    work.end(Date.now());
    assert.equal(work.state({ ...complete, updatedAt: Date.now() }), 'complete', `${mode} expiry never poisons the next round`);
  }
});
