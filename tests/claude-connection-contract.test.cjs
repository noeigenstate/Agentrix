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

test('the connection test and a new session choose the same path and billing for every fact set', async t => {
  for (const key of ['ok', 'missing', 'invalid', 'credits']) for (const cli of CLIS) for (const billing of BILLING) {
    const label = JSON.stringify({ key, cli: cli.reason || cli.status, billing });
    const f = routeFixture(t, { key, cli, billing });
    const tested = await f.native.testConnection('p'), queries = f.fake.calls.length;
    const session = await f.newSession('n');
    assert.equal(session.path, tested.path, `${label}: the same path`);
    const cause = causeOf({ key, cli, billing });
    if (!cause) {
      assert.equal(tested.path, 'api', label);
      // A saved key the test confirmed bills the session; without one Claude Code's own sign-in does.
      if (key !== 'missing') assert.equal(tested.billing.status, 'ok', label);
      const receipt = await f.native.send('n', session.runtimeSessionId, { clientMessageId: 'm', text: 'synthetic only' });
      assert.notEqual(receipt.status, 'rejected', label);
    } else {
      // A session the test keeps off the API asks Claude Code nothing, and both say why in the words the windows know.
      assert.equal(tested.path, null, label);
      assert.equal(f.fake.calls.length, queries, `${label}: no SDK query`);
      assert.equal(tested.reason, cause.wire, `${label}: the test says why`);
      assert.equal(session.reason, cause.refused, `${label}: the refused start says why`);
    }
  }
});

// What the test and a refused new session say for the first fact that keeps the API out: `wire` the test's reason and
// `refused` the sentence the start is refused with. None: the session runs.
const GENERAL = 'Claude API 路径当前不可用。', CREDITS = '控制台余额不足，请到 Claude Console 的 Billing 充值。';
const CLI_SAID = {
  not_found: { wire: 'native_cli_required', refused: '未找到原生 Claude Code，无法通过 API 运行' },
  too_old: { wire: 'Claude Code 版本过低，请升级到 2.1.317 或更高', refused: 'Claude Code 版本过低，请升级到 2.1.317 或更高' },
  timeout: { wire: 'native_cli_unverified', refused: 'Claude Code 检查没有通过，无法通过 API 运行' },
};
function causeOf({ key, cli, billing }) {
  if (key === 'invalid') return { wire: 'invalid_key', refused: GENERAL };
  if (cli.status !== 'ok') return CLI_SAID[cli.reason || cli.status];
  if (key === 'missing') return null;
  if (billing !== 'ANTHROPIC_API_KEY') {
    const sentence = 'Claude Code 用的是 /login 登录 Anthropic 控制台时保存的密钥，不是这个密钥。请在 Claude Code 里退出这个登录后重试。（apiKeySource=/login managed key）';
    return { wire: 'billing_identity_mismatch', refused: sentence };
  }
  if (key === 'credits') return { wire: CREDITS, refused: CREDITS };
  return null;
}

test('an answer the connection test could not get is told by the test and never held for the next session', async t => {
  const f = routeFixture(t, { key: 'unreachable' });
  const tested = await f.native.testConnection('p');
  assert.equal(tested.path, null); assert.equal(tested.reason, '无法连接 Anthropic API。');
  assert.equal((await f.newSession('n')).path, 'api', 'an unreachable API is not a fact about the key');
});
