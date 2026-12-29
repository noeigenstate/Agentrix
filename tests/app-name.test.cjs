const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { sourceNodes } = require('./helpers/source-structure.cjs');
const { en } = require('../electron/i18n.cjs');
const { APP_NAME } = require('../electron/shared/app-name.cjs');

const root = path.join(__dirname, '..');
const OLD_NAME = /(?<![A-Za-z])Agentrix(?![A-Za-z])/;
// Chinese texts that keep the former name, each with its file.
const KEPT = [
  // The mark of an owner's message to a role: roles and saved conversations recognise it.
  'electron/app/room-send.cjs: [Agentrix] 主人 @你（message_id=',
  // The news of the new name says what the app was called.
  'src/features/guide/guide.ts: 软件改名为 Kapelo，原名 Agentrix。项目、对话和设置都会保留，终端里的 agentrix 命令照常使用。',
];

test('no English entry and no key of one names the app by its former name', () => {
  assert.equal(APP_NAME, 'Kapelo');
  assert.deepEqual(Object.entries(en).filter(([key, value]) => OLD_NAME.test(`${key}\n${value}`) && !KEPT.some(line => line.endsWith(`: ${key}`))), []);
});

const isText = node => ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node);
const isKey = node => ts.isCallExpression(node.parent) && node.parent.expression.getText() === 't' && node.parent.arguments[0] === node;

for (const folder of ['electron', 'src']) {
  test(`no Chinese sentence and no t() key in ${folder}/ names the app by its former name`, () => {
    const files = fs.readdirSync(path.join(root, folder), { recursive: true }).map(name => `${folder}/${name.replaceAll('\\', '/')}`)
      .filter(file => /\.(?:cjs|mjs|js|tsx?)$/.test(file) && OLD_NAME.test(fs.readFileSync(path.join(root, file), 'utf8')));
    const found = files.flatMap(file => sourceNodes(file, node => isText(node) && OLD_NAME.test(node.text) && (/[一-鿿]/.test(node.text) || isKey(node)))
      .map(node => `${file}: ${node.text.trim()}`));
    assert.deepEqual(found.filter(line => !KEPT.includes(line)), []);
    assert.deepEqual(KEPT.filter(line => line.startsWith(`${folder}/`) && !found.includes(line)), [], 'a kept text that is gone leaves the list');
  });
}
