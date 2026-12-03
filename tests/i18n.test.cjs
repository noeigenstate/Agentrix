const { test } = require('node:test');
const assert = require('node:assert/strict');
const { translate, en } = require('../electron/i18n.cjs');

test('Chinese stays as written; English looks the phrase up and fills placeholders', () => {
  assert.equal(translate('zh', '添加项目'), '添加项目');
  assert.equal(translate('zh', '终端 {n}', { n: 2 }), '终端 2');
  assert.equal(translate('en', '添加项目'), 'Add project');
  assert.equal(translate('en', '终端 {n}', { n: 2 }), 'Terminal 2');
  assert.equal(translate('en', '没有这条词条'), '没有这条词条', 'a missing entry falls back to Chinese');
});

test('finished messages from other modules are matched against the placeholder entries', () => {
  assert.equal(translate('en', '正在删除：报告.txt'), 'Deleting: 报告.txt');
  assert.equal(translate('en', '下载失败（HTTP 503），请检查网络后重试。'), 'Download failed (HTTP 503). Check your network and try again.');
  // A captured part that is itself a known message is translated too.
  assert.equal(translate('en', '恢复会话失败：无效的 Claude Code 会话。'), 'Could not restore the session: Invalid Claude Code session.');
  assert.equal(translate('en', 'SSH 已断开（连接关闭），可重新连接。'), 'SSH disconnected (connection closed); you can reconnect.');
});

test('every English entry keeps the placeholders of its Chinese key', () => {
  for (const [key, value] of Object.entries(en)) {
    assert.deepEqual((value.match(/\{\w+\}/g) || []).sort(), (key.match(/\{\w+\}/g) || []).sort(), key);
    assert.ok(value.trim(), `empty translation for ${key}`);
  }
});

test('Skill activity uses the plural label and the GPT sub-agent changelog key appears once', () => {
  assert.equal(translate('en', '技能'), 'Skills');
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../electron/locales/en.json'), 'utf8');
  const key = 'GPT 子代理显示 token/s，已停止的后台调用不再一直显示运行中，有命令失败时头像不再出现红圈。';
  assert.equal(source.split(JSON.stringify(key) + ':').length - 1, 1);
});

test('placeholder matching prefers templates with more fixed text regardless of dictionary order', () => {
  const i18nPath = require.resolve('../electron/i18n.cjs');
  const enPath = require.resolve('../electron/locales/en.json');
  const prevI18n = require.cache[i18nPath];
  const prevEn = require.cache[enPath];
  require.cache[enPath] = {
    id: enPath,
    filename: enPath,
    loaded: true,
    exports: {
      '{role} {title}，{state}': '{role}: {title}, {state}',
      '原来的模型 {from} 已不可用，当前继续使用 {to}。': 'Previous model {from} is unavailable; continuing with {to}.',
    },
  };
  delete require.cache[i18nPath];
  try {
    const { translate: translateOrdered } = require(i18nPath);
    assert.equal(
      translateOrdered('en', '原来的模型 gemini-3.8-flash 已不可用，当前继续使用 Gemini 4 Carbon。'),
      'Previous model gemini-3.8-flash is unavailable; continuing with Gemini 4 Carbon.',
    );
    assert.equal(translateOrdered('en', '后端 接口调整，已完成'), '后端: 接口调整, 已完成');
  } finally {
    if (prevI18n) require.cache[i18nPath] = prevI18n;
    else delete require.cache[i18nPath];
    if (prevEn) require.cache[enPath] = prevEn;
    else delete require.cache[enPath];
  }
});
