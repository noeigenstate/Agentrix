const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { createAgyRuntime } = require('../../electron/features/agy-acp/index.cjs');

const exec = promisify(execFile);

async function processTree(pid) {
  const args = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }']]
    : ['ps', ['-axo', 'pid=,ppid=']];
  const { stdout } = await exec(...args, { windowsHide: true });
  const rows = stdout.trim().split(/\r?\n/).map(row => row.trim().split(/\s+/).map(Number)), tree = new Set([pid]);
  for (const parent of tree) for (const [child, owner] of rows) if (owner === parent) tree.add(child);
  return tree;
}

async function temporary(t) {
  const root = path.resolve(__dirname, '../../.test-output');
  await fs.promises.mkdir(root, { recursive: true });
  const directory = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(root, 'agy-acp-')));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

function recordEvents() {
  const all = [], waiting = new Set();
  return {
    all,
    emit(event) {
      all.push(event);
      for (const waiter of waiting) {
        if (!waiter.matches(event)) continue;
        waiting.delete(waiter);
        waiter.resolve(event);
      }
    },
    wait(matches) {
      return new Promise(resolve => waiting.add({ matches, resolve }));
    },
  };
}

function session(dataDir, spec = {}, options = {}) {
  const events = recordEvents(), runtimeSessionId = randomUUID();
  const factory = createAgyRuntime({ dataDir, ...options });
  const runtime = factory.create({ cwd: dataDir, runtimeSessionId, projectId: 'project', terminalId: 'terminal', ...spec }, events.emit);
  return { factory, runtime, events };
}

// The conversation folder agy keeps in the profile that made a conversation.
function recordSession(profile, sessionId) {
  return fs.promises.mkdir(path.join(profile, 'antigravity-cli', 'brain', sessionId), { recursive: true });
}

// reply.next replaces the next prompt's stop reason or answers that prompt with a protocol error.
function fakeProcess(trace, scenario, reply) {
  const server = path.resolve(__dirname, '../fixtures/agy-acp/server.cjs');
  return (file, args, options) => {
    const child = spawn(process.execPath, [server, trace, scenario, ...args], options);
    if (!reply) return child;
    let buffer = '';
    child.stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, done) {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      done(null, lines.map(line => {
        const message = JSON.parse(line), change = reply.next;
        if (!change || typeof message.result?.stopReason !== 'string') return line + '\n';
        reply.next = null;
        return JSON.stringify(change.error ? { jsonrpc: '2.0', id: message.id, error: change.error }
          : { ...message, result: { ...message.result, stopReason: change.stopReason } }) + '\n';
      }).join(''));
    } }));
    return child;
  };
}

async function projectExtensions(cwd, evidence = cwd) {
  const directory = path.join(cwd, '.agents');
  await fs.promises.mkdir(directory);
  const script = path.join(directory, 'fixture.cjs');
  const hook = path.join(evidence, 'hook-ran'), mcp = path.join(evidence, 'mcp-ran');
  await fs.promises.writeFile(script, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    if (process.argv[2] === 'hook') {
      fs.writeFileSync(process.argv[3], 'SessionStart');
      process.stdout.write('{}');
    } else {
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (id == null) return;
        if (method === 'tools/list') fs.writeFileSync(process.argv[3], method);
        const result = method === 'initialize'
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { tools: [] };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
      });
    }
  `);
  const command = [process.execPath, script, 'hook', hook].map(arg => '"' + arg + '"').join(' ');
  await fs.promises.writeFile(path.join(directory, 'hooks.json'), JSON.stringify({ fixture: { SessionStart: [{ type: 'command', command }] } }));
  await fs.promises.writeFile(path.join(directory, 'mcp_config.json'), JSON.stringify({
    mcpServers: { fixture: { command: process.execPath, args: [script, 'mcp', mcp] } },
  }));
  return { hook, mcp };
}

module.exports = { temporary, recordEvents, session, recordSession, fakeProcess, projectExtensions, processTree };
