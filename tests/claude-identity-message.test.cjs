const { test } = require('node:test'), assert = require('node:assert/strict');
const { startupFailure } = require('../electron/features/claude-sdk/identity.cjs');
test('startup identity failures name user and project settings separately without echoing untrusted text', () => {
  const error = startupFailure({ code: 'user_api_key_override', message: 'SECRET' });
  assert.match(error.message, /用户设置/); assert.doesNotMatch(error.message, /项目|SECRET/);
  assert.match(startupFailure({ code: 'project_api_key_override' }).message, /项目/);
});
test('a refused program is told by its code, and a file that could not be opened is no refused program', () => {
  const told = error => startupFailure(Object.assign(new Error('x'), error));
  for (const code of ['EACCES', 'EPERM']) assert.match(told({ code }).message, new RegExp(`^没有权限运行 Claude Code（${code}）.*再发送一次。$`));
  for (const code of ['UNKNOWN', 'EFTYPE', 'ENOEXEC']) assert.match(told({ code }).message, new RegExp(`^Claude Code 的程序文件无法运行（${code}）.*再发送一次。$`));
  const { code, why } = told({ code: 'EPERM' });
  assert.equal(code, 'sdk_startup_failed'); assert.deepEqual(why.values, { name: 'Claude Code', code: 'EPERM' });
  for (const code of ['ENOENT', 'EPERM']) assert.match(told({ code, syscall: 'open' }).message, new RegExp(`^Claude Code 没能启动（${code}）`));
  assert.match(told({ code: 'EMFILE' }).message, /^Claude Code 没能启动（EMFILE）/);
});
test('an error number among other output of a program that ran is no refused start', () => {
  const exited = Object.assign(new Error('x'), { errorClass: 'process_exited_nonzero', exitCode: 1 });
  assert.match(startupFailure(exited, { stderr: '[Errno 2] No such file\nhook failed' }).message, /^Claude Code 启动后退出（退出码 1）/);
});
