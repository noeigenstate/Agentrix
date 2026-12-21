const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
const { createDiagnosticLog, readRuntimeDiagnostics } = require('../electron/features/native-session/diagnostics.cjs');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

test('a startup timeout records the write separately from thread uncertainty and no provider text', async () => {
  for (const [stage, method, uncertain, written] of [
    ['initialize', 'initialize', false, true], ['capability_probe', 'turn/interrupt', false, true],
    ['thread_resume', 'thread/resume', true, true], ['thread_resume', undefined, false, false],
  ]) {
    const error = { code: 'rpc_timeout', stage, method, uncertain, waitedMs: 120000, diagnosticDetail: 'private response', stderr: 'private configuration' };
    const info = await readRuntimeDiagnostics(null, error);
    assert.equal(info.stderr, `${stage}: rpc_timeout, method=${method ?? 'thread/resume'}, waitedMs=120000, written=${written}`);
    assert.equal(nativePolicy.startupMessage(error, {}), 'Codex 等了 120 秒仍没有回应，请重试。');
  }
});

test('timeout logs exclude messages and invalid stage, method, duration and signal values', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-log-')), file = path.join(directory, 'log');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const raw = 'private authorization', code = 'rpc_timeout';
  const info = await readRuntimeDiagnostics(null, { code, stage: raw, method: raw, waitedMs: raw, signal: raw, diagnosticDetail: raw });
  const log = createDiagnosticLog({ file, retryDetail: () => 'initialize: rpc_timeout, method=initialize, waitedMs=120000, written=true' });
  for (const event of ['startup_failed', 'startup_retry']) log.record({ event, code, reason: raw, ...info });
  const lines = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(lines, /private/);
  assert.match(lines, /waitedMs=120000, written=true/);
});
