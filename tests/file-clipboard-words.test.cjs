// The Windows helper's four actions: the clipboard ones end after 10 s, a file operation is waited for, and each fails in its own words.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');

let child;
childProcess.spawn = () => {
  child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill() { child.killed = true; } });
  return child;
};
const { fileClipboard } = require('../electron/file-clipboard.cjs');

function start(t, action) {
  const { platform } = process;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  return fileClipboard('/integration', action, ['/a', '/b']);
}

for (const [action, words] of [['read', /没能读取其中的文件/], ['copy', /文件可能没有复制/]]) test(`${action} ends after 10 seconds in its own words`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = start(t, action);
  t.mock.timers.tick(9999);
  assert.equal(child.killed, false);
  t.mock.timers.tick(1);
  assert.equal(child.killed, true);
  await assert.rejects(result, words);
});

for (const [action, words] of [['move', '没能重命名或移动文件。'], ['access', '没能保留文件的权限。']]) test(`${action} is never cut off, and its answer is what became of it`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const done = start(t, action);
  t.mock.timers.tick(60 * 60 * 1000);
  assert.equal(child.killed, false);
  child.emit('close', 0);
  assert.equal(await done, true);
  for (const code of [1, null]) {
    const failed = start(t, action);
    child.emit('close', code);
    await assert.rejects(failed, { message: words });
  }
});
