import { markStandIn } from './gui-codex-env.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import launcher from '../tests/fixtures/claude-sdk-launcher.cjs';
const exec = promisify(execFile);

export async function createFixture(directory, mib) {
  const project = { id: randomUUID(), name: 'Open latency', path: path.join(directory, 'project'), kind: 'local' };
  const bin = path.join(directory, 'bin'), codexHome = path.join(directory, 'codex'), claudeHome = path.join(directory, 'claude');
  for (const folder of [project.path, bin, path.join(codexHome, 'sessions'), path.join(claudeHome, 'projects')]) await fs.mkdir(folder, { recursive: true });
  await Promise.all(Array.from({ length: 150 }, (_, n) => fs.writeFile(path.join(project.path, `file-${n}.txt`), `synthetic ${n}\n`)));
  await fs.writeFile(path.join(project.path, 'output.md'), '# Synthetic document\n\nOffline fixture.\n');
  await exec('git', ['init', '--quiet', project.path], { windowsHide: true });
  // Both, whichever is measured, and each with a version the app takes: it looks on for one it misses, and finds the user's own.
  await markStandIn(bin);
  const source = path.join(directory, 'claude.cs'); await fs.writeFile(source, launcher.source);
  const compile = (...args) => exec(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/target:exe', ...args], { windowsHide: true });
  await compile('/reference:System.Web.Extensions.dll', `/out:${path.join(bin, 'codex.exe')}`, fileURLToPath(new URL('../tests/fixtures/restore-codex.cs', import.meta.url)));
  await compile(`/out:${path.join(bin, 'claude.exe')}`, source);
  const transcripts = {};
  for (const agent of ['codex', 'claude']) transcripts[agent] = await writeTranscript(agent, { codexHome, claudeHome, cwd: project.path, mib });
  return { project, bin, codexHome, claudeHome, transcripts };
}

// One conversation of at least `mib` MiB as the agent keeps it on disk; its newest answer carries the marker.
export async function writeTranscript(agent, { codexHome, claudeHome, cwd, mib }) {
  const text = ('Generated **Markdown**, `code`, and an ordinary paragraph.\n\n').repeat(100);
  const output = 'Synthetic tool output without credentials.\n'.repeat(700);
  const threadId = randomUUID(), marker = `OPEN_LATENCY_LATEST_${agent}_${mib}`;
  const folder = agent === 'codex' ? path.join(codexHome, 'sessions') : path.join(claudeHome, 'projects', cwd.replace(/[^A-Za-z0-9]/gu, '-'));
  await fs.mkdir(folder, { recursive: true });
  const filename = path.join(folder, agent === 'codex' ? `rollout-${threadId}.jsonl` : `${threadId}.jsonl`);
  const file = await fs.open(filename, 'w'); let bytes = 0, turns = 0, parentUuid = null;
  const append = async record => { const line = JSON.stringify(record) + '\n'; bytes += Buffer.byteLength(line); await file.write(line); };
  // Claude Code follows parentUuid back from the newest record: one without it ends the conversation there.
  const say = async record => { await append({ parentUuid, sessionId: threadId, ...record }); parentUuid = record.uuid; };
  if (agent === 'codex') await append({ type: 'session_meta', payload: { id: threadId, cwd, source: 'cli', model_provider: 'openai' } });
  do {
    const n = turns++, timestamp = new Date(Date.now() - 86400000 + n * 1000).toISOString(), latest = bytes >= mib * 1024 * 1024;
    const answer = text + `\n${latest ? marker : 'Answer ' + n}\n`;
    if (agent === 'codex') {
      await append({ type: 'event_msg', timestamp, payload: { type: 'task_started', turn_id: `t${n}` } });
      await append({ type: 'event_msg', timestamp, payload: { type: 'user_message', message: `Question ${n}` } });
      await append({ type: 'response_item', timestamp, payload: { type: 'function_call', name: 'exec_command', call_id: `c${n}`, arguments: '{"cmd":"echo synthetic"}' } });
      await append({ type: 'response_item', timestamp, payload: { type: 'function_call_output', call_id: `c${n}`, output } });
      await append({ type: 'event_msg', timestamp, payload: { type: 'agent_message', message: answer } });
      await append({ type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: `t${n}` } });
    } else {
      await say({ type: 'user', uuid: `u${n}`, timestamp, message: { content: `Question ${n}` } });
      await say({ type: 'assistant', uuid: `tool${n}`, timestamp, message: { content: [{ type: 'tool_use', id: `c${n}`, name: 'Bash', input: { command: 'echo synthetic' } }] } });
      await say({ type: 'user', uuid: `out${n}`, timestamp, message: { content: [{ type: 'tool_result', tool_use_id: `c${n}`, content: output }] } });
      await say({ type: 'assistant', uuid: `a${n}`, timestamp, message: { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] } });
    }
    if (latest) break;
  } while (true);
  await file.close();
  return { threadId, filename, bytes, turns, marker };
}

// The team whose lead is the measured agent. Without one, a project opened before the app knows its CLIs may start the other agent's conversation.
const LEADS = { codex: 'gpt-6.1-sol', claude: 'opus' };
export const leadSettings = agent => ({ routing: { template: { roles: { orchestrator: { model: LEADS[agent], effort: 'high' } } } } });

// Explicit allowlist: a fresh HOME and three profile directories are insufficient if provider tokens are inherited.
// The folder of this Node stays off the Path: npm installs the user's own Claude Code and Codex beside it.
export function isolatedEnvironment(fixture, profile, home) {
  const allowed = /^(?:SystemRoot|windir|COMSPEC|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramData|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    TEMP: home, TMP: home, AGENTRIX_DATA_DIR: profile, CODEX_HOME: fixture.codexHome, CLAUDE_CONFIG_DIR: fixture.claudeHome,
    // An explicit endpoint blocks Codex's upward search for a .codex/config.toml outside the isolated home.
    AGENTRIX_TEST_RESTORE: '1', OPENAI_BASE_URL: 'http://127.0.0.1:9/offline-probe',
    Path: [fixture.bin, path.join(process.env.SystemRoot, 'System32'), path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0'), 'C:\\Program Files\\Git\\cmd'].join(path.delimiter) };
}
