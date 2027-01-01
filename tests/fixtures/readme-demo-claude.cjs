// The README screenshots' Claude Code (scripts/readme-shots.mjs), started by node with its mode and arguments: in Claude Code's
// stream-json it plays the turn each request names. A version probe, Codex or a terminal goes to the offline fixture it is given.
// The script writes a one-line file into its run folder that calls this with that fixture and the turns; run on its own, the
// fallback is tests/fixtures/claude-sdk-cli.cjs and it has no turns.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');

function demoClaude(fixture, turns) {
  const args = process.argv.slice(3);
  if (process.argv[2] !== 'claude' || args.includes('--version') || !args.some(arg => arg.startsWith('--input-format'))) return require(fixture);
  const model = 'claude-sonnet-5-5', session_id = randomUUID(), asked = new Map();
  const usage = { input_tokens: 2400, cache_read_input_tokens: 18600, cache_creation_input_tokens: 0, output_tokens: 48 };
  let cost = 0;
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const base = turn => ({ session_id, parent_tool_use_id: null, uuid: randomUUID(), user_message_uuid: turn.uuid });
  // Each message takes as long as its tokens would at about 80 per second, the speed the activity pane shows.
  const say = (turn, content) => pause(600).then(() => send({ ...base(turn), type: 'assistant',
    message: { id: randomUUID(), type: 'message', role: 'assistant', model, content, usage } }));
  async function answer(turn, text) {
    await say(turn, [{ type: 'text', text }]);
    cost += 0.04;
    send({ type: 'result', session_id, uuid: randomUUID(), subtype: 'success', terminal_reason: 'completed', is_error: false, result: text,
      user_message_uuid: turn.uuid, user_message_uuids: [turn.uuid], queued_turn_count: 0, total_cost_usd: cost, duration_ms: 48000, duration_api_ms: 41000,
      num_turns: 1, permission_denials: [], usage, modelUsage: { [model]: { inputTokens: 2400, outputTokens: 640, cacheReadInputTokens: 18600,
        cacheCreationInputTokens: 0, contextWindow: 200000 } } });
  }
  async function play(turn) {
    const script = turns[turn.message.content];
    if (!script) { process.stderr.write(`The README demo has no turn for: ${turn.message.content}\n`); process.exit(1); }
    for (const state of ['queued', 'started']) send({ type: 'command_lifecycle', command_uuid: turn.uuid, state, uuid: randomUUID(), session_id });
    send({ type: 'system', subtype: 'init', session_id, apiKeySource: 'ANTHROPIC_API_KEY', model, tools: ['Read', 'Edit', 'Write', 'Bash'], mcp_servers: [],
      permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.317', uuid: randomUUID() });
    for (const step of script.steps ?? []) {
      if (typeof step === 'string') { await say(turn, [{ type: 'text', text: step }]); continue; }
      const id = `toolu_demo_${randomUUID()}`, input = step.input.file_path ? { ...step.input, file_path: path.join(process.cwd(), step.input.file_path) } : step.input;
      await say(turn, [{ type: 'tool_use', id, name: step.tool, input }]);
      if (step.result === undefined) return;
      send({ ...base(turn), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: step.result, is_error: false }] } });
    }
    // ask: a command to allow; question: one to answer, in the words of Claude Code's own question tool.
    const wanted = script.ask ? { tool_name: 'Bash', input: script.ask }
      : script.question && { tool_name: 'AskUserQuestion', input: { questions: [script.question] }, requires_user_interaction: true };
    if (wanted) {
      const request_id = randomUUID();
      asked.set(request_id, turn);
      return send({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', ...wanted, tool_use_id: `toolu_demo_${randomUUID()}` } });
    }
    const release = path.join(process.cwd(), 'agentrix-release');
    while (script.release && !fs.existsSync(release)) await pause(100);
    if (script.release) fs.rmSync(release, { force: true });
    if (script.answer) await answer(turn, script.answer);
  }
  // Read as UTF-8: the requests are Chinese.
  process.stdin.setEncoding('utf8');
  const reader = readline.createInterface({ input: process.stdin });
  reader.on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'user') return void play(message);
    const allowed = message.type === 'control_response' && asked.get(message.response?.request_id);
    if (allowed) return void answer(allowed, turns[allowed.message.content].answer);
    if (message.type !== 'control_request') return;
    const mode = message.request?.subtype === 'set_permission_mode' && { mode: message.request.mode };
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: mode || { commands: [], models: [], agents: [],
      output_style: 'default', available_output_styles: ['default'], account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' }, hook_on_failure_supported: true, hooks_applied: true } } });
  });
  reader.on('close', () => process.exit(0));
}

if (require.main === module) demoClaude(require.resolve('./claude-sdk-cli.cjs'), {});
module.exports = { demoClaude };
