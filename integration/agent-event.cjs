// Prompt reports for the Bash terminal (bash-integration.bash), run by Agentrix's own executable as Node
// (ELECTRON_RUN_AS_NODE=1): Bash cannot open a Unix socket. zsh and PowerShell send the same event themselves.
// Usage: agent-event.cjs shell-event v=1 type=<type> sequence=<sequence> socket=<socket> projectId=<id> sessionKey=<key> ...
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const runtime = path.join(__dirname, fs.existsSync(path.join(__dirname, 'electron')) ? 'electron' : '../electron');
const { readEnvelope, WIRE_FIELDS } = require(path.join(runtime, 'features/agents/dispatch-events.cjs'));

function send(socket, event) {
  return new Promise(resolve => {
    const connection = net.connect(socket);
    const done = () => { clearTimeout(deadline); connection.destroy(); resolve(); };
    const deadline = setTimeout(done, 750);
    connection.on('error', done);
    connection.on('close', done);
    connection.on('connect', () => connection.end(JSON.stringify(event) + '\n'));
  });
}

function shellEventFields(words) {
  const fields = Object.create(null);
  for (const word of words) {
    const equals = word.indexOf('='), key = word.slice(0, equals);
    if (equals < 1 || Object.hasOwn(fields, key)) return null;
    fields[key] = word.slice(equals + 1);
  }
  if (!Object.hasOwn(fields, 'v')) return null;
  try { return readEnvelope({ ...fields, v: fields.v === '1' ? 1 : fields.v }, { channel: 'shell-event', legacy: false }).value; }
  catch { return null; }
}

function shellEvent(words) {
  const fields = shellEventFields(words);
  if (!fields?.socket || !fields.projectId || !fields.sessionKey) return null;
  const { type, sequence, codexAvailable, codexHome, cwd } = fields;
  if (!Object.hasOwn(WIRE_FIELDS.shell, type) || !/^\d+$/.test(String(sequence))) return null;
  return { socket: fields.socket, event: { v: 1, projectId: fields.projectId, sessionKey: fields.sessionKey, type, sequence: Number(sequence),
    codexAvailable: codexAvailable === 'true', codexHome: String(codexHome ?? ''), cwd: String(cwd ?? '') } };
}

async function main([action, ...words]) {
  const report = action === 'shell-event' ? shellEvent(words) : null;
  if (report) await send(report.socket, report.event);
}

if (require.main === module) {
  // A pending Windows pipe connect can keep Node alive after its socket is destroyed.
  setTimeout(() => process.exit(0), 1750).unref();
  main(process.argv.slice(2)).catch(() => {}).finally(() => process.exit(0));
}

module.exports = { send, shellEvent };
