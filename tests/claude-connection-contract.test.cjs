// R2 contract: the connection test and a new session in the same project take their path from the same facts, so they
// agree. Claude has one path, the SDK: on the saved key, or on Claude Code's own sign-in when none is saved. Fakes only: no
// real API, CLI or ~/.claude.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { routeFixture } = require('./fixtures/claude-route.cjs');

const CLIS = [{ status: 'ok', version: '2.1.318' }, { status: 'missing', reason: 'not_found' }, { status: 'too_old', version: '2.1.300' },
  { status: 'missing', reason: 'timeout', found: 'claude.exe' }];
const BILLING = ['ANTHROPIC_API_KEY', '/login managed key'];

test('the connection test and a new session agree for every fact set: both run or neither, billed to the same credential', async t => {
  for (const key of ['ok', 'missing', 'invalid', 'credits']) for (const cli of CLIS) for (const billing of BILLING) {
    const label = JSON.stringify({ key, cli: cli.reason || cli.status, billing });
    const f = routeFixture(t, { key, cli, billing });
    const tested = await f.native.testConnection('p'), queries = f.fake.calls.length;
    const session = await f.newSession('n');
    const cause = causeOf({ key, cli, billing });
    if (!cause) {
      // The saved key bills the session while it can be used; without one, or with one that is refused or cannot pay,
      // Claude Code's own sign-in does, and the test says which and why.
      assert.equal(tested.path, key === 'ok' ? 'api' : 'subscription', label);
      assert.equal(tested.reason, KEY_SAID[key] ?? null, `${label}: why the key is not the route`);
      assert.equal(session.path, 'api', `${label}: the session runs`);
      if (key === 'ok') assert.equal(tested.billing.status, 'ok', label);
      const receipt = await f.native.send('n', session.runtimeSessionId, { clientMessageId: 'm', text: 'synthetic only' });
      assert.notEqual(receipt.status, 'rejected', label);
      assert.equal(Object.hasOwn(f.fake.calls.at(-1).options.env, 'ANTHROPIC_API_KEY'), tested.path === 'api', `${label}: the query is given the key only on the key's route`);
    } else {
      // A session the test stops asks Claude Code nothing, and both say why in the words the windows know.
      assert.equal(tested.path, null, label); assert.equal(session.path, null, label);
      assert.equal(f.fake.calls.length, queries, `${label}: no SDK query`);
      assert.equal(tested.reason, cause.wire, `${label}: the test says why`);
      assert.equal(session.reason, cause.refused, `${label}: the refused start says why`);
    }
  }
});

// What the test and a refused new session say for the first fact that stops a session: `wire` the test's reason and
// `refused` the sentence the start is refused with. None: the session runs. A key that is refused or cannot pay stops
// nothing, so the saved key's billing is then not in question either; KEY_SAID is what the test says of such a key.
const CREDITS = '控制台余额不足，请到 Claude Console 的 Billing 充值。', KEY_SAID = { invalid: 'invalid_key', credits: CREDITS };
const CLI_SAID = {
  not_found: { wire: 'native_cli_required', refused: '未找到原生 Claude Code，无法通过 API 运行' },
  too_old: { wire: 'Claude Code 版本过低，请升级到 2.1.317 或更高', refused: 'Claude Code 版本过低，请升级到 2.1.317 或更高' },
  timeout: { wire: 'native_cli_unverified', refused: 'Claude Code 检查没有通过，无法通过 API 运行' },
};
function causeOf({ key, cli, billing }) {
  if (cli.status !== 'ok') return CLI_SAID[cli.reason || cli.status];
  if (key !== 'ok' || billing === 'ANTHROPIC_API_KEY') return null;
  const sentence = 'Claude Code 用的是 /login 登录 Anthropic 控制台时保存的密钥，不是这个密钥。请在 Claude Code 里退出这个登录后重试。（apiKeySource=/login managed key）';
  return { wire: 'billing_identity_mismatch', refused: sentence };
}

test('an answer the connection test could not get is told by the test and never held for the next session', async t => {
  const f = routeFixture(t, { key: 'unreachable' });
  const tested = await f.native.testConnection('p');
  assert.equal(tested.path, 'api'); assert.equal(tested.reason, '无法连接 Anthropic API。');
  assert.equal((await f.newSession('n')).path, 'api', 'an unreachable API is not a fact about the key');
});
