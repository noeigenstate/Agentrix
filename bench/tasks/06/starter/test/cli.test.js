import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli/main.js';

test('log prints the new entry', async () => {
  const client = { logTime: async input => ({ id: 1, date: '2024-03-01', note: '', ...input }) };
  let out = '';
  const code = await runCli(['log', 'web', '30'], { client, stdout: { write: text => { out += text; } }, stderr: { write() {} } });
  assert.equal(code, 0);
  assert.equal(out, 'logged #1 web 0:30 on 2024-03-01\n');
});
