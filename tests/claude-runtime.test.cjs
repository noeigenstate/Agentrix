const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResolver, settingsChain } = require('../electron/features/claude-runtime/resolver.cjs');

test('settingsChain walks Windows drive root and case-mismatched paths without stopping early or leaking siblings', () => {
  const env = { USERPROFILE: 'C:\\Users\\dev' };

  // Windows drive root: root + sep must not double backslash (C:\\\\) and drop every project settings file.
  const fromDriveRoot = settingsChain({ cwd: 'C:\\app\\sub', projectRoot: 'C:\\', env }, 'win32');
  assert.deepEqual(fromDriveRoot.slice(2), [
    'C:\\app\\sub\\.claude\\settings.json',
    'C:\\app\\sub\\.claude\\settings.local.json',
    'C:\\app\\.claude\\settings.json',
    'C:\\app\\.claude\\settings.local.json',
    'C:\\.claude\\settings.json',
    'C:\\.claude\\settings.local.json',
  ]);

  // Case differences in drive letter and directory segments still match and stop at root.
  const mixedCase = settingsChain({ cwd: 'c:\\Repo\\Sub\\Leaf', projectRoot: 'C:\\repo', env }, 'win32');
  assert.deepEqual(mixedCase.slice(2), [
    'c:\\Repo\\Sub\\Leaf\\.claude\\settings.json',
    'c:\\Repo\\Sub\\Leaf\\.claude\\settings.local.json',
    'c:\\Repo\\Sub\\.claude\\settings.json',
    'c:\\Repo\\Sub\\.claude\\settings.local.json',
    'c:\\Repo\\.claude\\settings.json',
    'c:\\Repo\\.claude\\settings.local.json',
  ]);

  // Drive root with differing drive letter case terminates cleanly without looping.
  const mixedRoot = settingsChain({ cwd: 'c:\\work', projectRoot: 'C:\\', env }, 'win32');
  assert.deepEqual(mixedRoot.slice(2), [
    'c:\\work\\.claude\\settings.json',
    'c:\\work\\.claude\\settings.local.json',
    'c:\\.claude\\settings.json',
    'c:\\.claude\\settings.local.json',
  ]);

  // Sibling folder sharing a prefix is never included.
  const sibling = settingsChain({ cwd: 'C:\\repo-other\\sub', projectRoot: 'C:\\repo', env }, 'win32');
  assert.deepEqual(sibling.slice(2), []);
});

test('settingsChain walks POSIX root / and keeps POSIX paths case-sensitive', () => {
  const env = { HOME: '/home/dev' };
  const fromRoot = settingsChain({ cwd: '/app/sub', projectRoot: '/', env }, 'posix');
  assert.deepEqual(fromRoot.slice(2), [
    '/app/sub/.claude/settings.json',
    '/app/sub/.claude/settings.local.json',
    '/app/.claude/settings.json',
    '/app/.claude/settings.local.json',
    '/.claude/settings.json',
    '/.claude/settings.local.json',
  ]);
  const wrongCase = settingsChain({ cwd: '/repo/sub', projectRoot: '/Repo', env }, 'posix');
  assert.deepEqual(wrongCase.slice(2), []);
});

test('resolver.facts exposes saved API key and limit facts only for billingPath api while keeping default fallback empty', () => {
  let saved = true;
  const resolver = createResolver({
    keySaved: () => saved,
    inspectCli: async () => ({ status: 'ok', version: '2.1.318' }),
  });

  resolver.observe({ kind: 'key', status: 'forbidden', observed: resolver.generation() });
  resolver.observe({ kind: 'failure', scope: 'p', code: 'credits_exhausted', observed: resolver.generation(), via: 'api' });
  resolver.observe({ kind: 'failure', scope: 'p', code: 'account_limit', observed: resolver.generation(), via: 'subscription' });

  // Default facts() keeps the sign-in fallback contract: key refusal does not block new sessions, only sign-in limit does.
  assert.deepEqual(resolver.facts('p').map(f => [f.name, f.reason.code]), [['limit', 'claude.account_limit']]);
  // Explicit billingPath: 'api' exposes the real API key refusal and API key limit (not the sign-in limit).
  assert.deepEqual(
    resolver.facts('p', null, { billingPath: 'api' }).map(f => [f.name, f.reason.code]),
    [['key', 'claude.key_forbidden'], ['limit', 'claude.credits_exhausted']],
  );

  // Without a saved key, API key refusal and limit are omitted.
  saved = false;
  assert.deepEqual(resolver.facts('p', null, { billingPath: 'api' }), []);
});

test('resolver.facts omits billing fact for billingPath api when no key is saved', () => {
  let saved = true;
  const resolver = createResolver({
    keySaved: () => saved,
    inspectCli: async () => ({ status: 'ok', version: '2.1.318' }),
    stat: () => { throw new Error('ENOENT'); },
  });

  resolver.observe({
    kind: 'failure', scope: 'p', code: 'billing_identity_mismatch',
    observed: resolver.generation(), spec: { cwd: '/repo', projectRoot: '/repo' }, via: 'api',
  });
  assert.deepEqual(
    resolver.facts('p', null, { billingPath: 'api' }).map(f => [f.name, f.reason.code]),
    [['billing', 'claude.billing_identity_mismatch']],
  );

  saved = false;
  assert.deepEqual(resolver.facts('p', null, { billingPath: 'api' }), []);
  assert.deepEqual(resolver.facts('p', null, { billingPath: 'api', running: true }), []);
});
