const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { en: shipped, translate } = require('../electron/i18n.cjs');
// English a round adds in a root locale-additions-*.json counts until the lead folds it into en.json.
const root = path.join(__dirname, '..');
const en = Object.assign({}, shipped, ...fs.readdirSync(root).filter(name => /^locale-additions-[\w-]+\.json$/.test(name)).map(name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'))));
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { translationKeys } = require('./helpers/source-structure.cjs');
const { WHATS_NEW } = require('../src/features/guide/guide.ts');
const { listAgentCommands } = require('../electron/agent-commands.cjs');

// Every literal t('…') phrase in the window and the main process has an English entry,
// so switching to English never leaves a Chinese label behind.
test('every interface phrase has an English translation', () => {
  const root = path.join(__dirname, '..');
  const missing = new Set();
  const check = (file, key) => {
    if (/[一-鿿]/.test(key) && !Object.hasOwn(en, key)) missing.add(path.basename(file) + ': ' + key);
  };
  for (const name of fs.readdirSync(path.join(root, 'src'), { recursive: true })) {
    if (/\.tsx?$/.test(name)) for (const key of translationKeys(path.join('src', name))) check(name, key);
  }
  const files = ['electron'].flatMap(folder => fs.readdirSync(path.join(root, folder), { recursive: true })
    .filter(name => /\.(tsx?|cjs)$/.test(name)).map(name => path.join(root, folder, name)));
  for (const file of files) {
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      const key = match[1].replace(/\\'/g, "'");
      if (/[一-鿿]/.test(key) && !Object.prototype.hasOwnProperty.call(en, key)) missing.add(`${path.basename(file)}: ${key}`);
    }
  }
  assert.deepEqual([...missing], []);
});

// The value of a reason as the owner is told it: what an error is made with, or a field of one of these names.
const TOLD = /^(?:reason|message|notice|error|\w+Message)$/;
const CHOICES = [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken];
function walk(node, visit) { visit(node); ts.forEachChild(node, child => walk(child, visit)); }

// Every text a reason in these files can be, with where it is told. A value is followed through names, imports, choices, templates, the
// returns of a function and the arguments its parameter is given; what only the run knows stands as X.
function toldReasons(files) {
  const program = ts.createProgram(files, { allowJs: true, noLib: true, types: [], module: ts.ModuleKind.Node16, moduleResolution: ts.ModuleResolutionKind.Node16 });
  const checker = program.getTypeChecker(), calls = new Map(), sinks = [], told = new Map();
  const declared = name => {
    let symbol = ts.isShorthandPropertyAssignment(name.parent) ? checker.getShorthandAssignmentValueSymbol(name.parent) : checker.getSymbolAtLocation(name);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const found = symbol?.valueDeclaration;
    return found && ts.isShorthandPropertyAssignment(found) && found !== name.parent ? declared(found.name) : found;
  };
  const functionOf = name => [declared(name)].flatMap(found => [found, found?.initializer]).find(node => node && ts.isFunctionLike(node) && node.body);
  const returned = node => {
    const values = [], visit = child => {
      if (ts.isReturnStatement(child)) values.push(child.expression);
      else if (!ts.isFunctionLike(child)) ts.forEachChild(child, visit);
    };
    if (ts.isBlock(node.body)) visit(node.body); else values.push(node.body);
    return values;
  };
  function texts(node, outer = []) {
    if (!node || outer.includes(node)) return ['X'];
    const read = (...nodes) => nodes.flatMap(child => texts(child, [...outer, node]));
    const join = parts => parts.reduce((all, part) => [...new Set(all.flatMap(start => part.map(end => start + end)))], ['']);
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isTemplateExpression(node)) return join([[node.head.text], ...node.templateSpans.flatMap(span => [read(span.expression), [span.literal.text]])]);
    if (ts.isParenthesizedExpression(node) || ts.isElementAccessExpression(node)) return read(node.expression);
    if (ts.isConditionalExpression(node)) return read(node.whenTrue, node.whenFalse);
    if (ts.isObjectLiteralExpression(node)) return read(...node.properties.map(property => property.initializer));
    if (ts.isBinaryExpression(node)) {
      const { kind } = node.operatorToken;
      if (kind === ts.SyntaxKind.PlusToken) return join([read(node.left), read(node.right)]);
      return CHOICES.includes(kind) ? read(node.left, node.right) : kind === ts.SyntaxKind.AmpersandAmpersandToken ? read(node.right) : ['X'];
    }
    if (ts.isCallExpression(node)) {
      const called = ts.isIdentifier(node.expression) && functionOf(node.expression);
      return called ? read(...returned(called)) : ['X'];
    }
    const found = ts.isIdentifier(node) ? declared(node) : ts.isPropertyAccessExpression(node) ? declared(node.name) : null;
    if (!found) return ['X'];
    if (ts.isParameter(found)) {
      const at = found.parent.parameters.indexOf(found);
      return read(found.initializer, ...(calls.get(found.parent) ?? []).map(call => call.arguments[at]));
    }
    return found.initializer && !ts.isBindingElement(found) && !ts.isFunctionLike(found.initializer) ? read(found.initializer) : ['X'];
  }
  for (const file of files) walk(program.getSourceFile(file), node => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const called = functionOf(node.expression);
      if (called) calls.set(called, [...calls.get(called) ?? [], node]);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text.endsWith('Error')) sinks.push(node.arguments?.[0]);
    if (ts.isPropertyAssignment(node) && TOLD.test(node.name.text)) sinks.push(node.initializer);
    if (ts.isShorthandPropertyAssignment(node) && TOLD.test(node.name.text)) sinks.push(node.name);
  });
  for (const sink of sinks.filter(Boolean)) for (const text of texts(sink)) {
    const source = sink.getSourceFile();
    if (/[一-鿿]/.test(text) && !told.has(text)) told.set(text, `${path.basename(source.fileName)}:${source.getLineAndCharacterOfPosition(sink.getStart()).line + 1}`);
  }
  return told;
}

// A reason is published in Chinese and translated in the window, so no t('…') names it: one without English shows half translated.
test('every reason the features tell the owner reads in English', () => {
  const folder = path.join(root, 'electron/features');
  const told = toldReasons(fs.readdirSync(folder, { recursive: true }).filter(name => /\.[cm]js$/.test(name)).map(name => path.join(folder, name)));
  const shapes = new Set(Object.keys(en).map(key => key.replace(/\{\w+\}/g, 'X')));
  const missing = [...told].filter(([text]) => !shapes.has(text) && /[一-鿿]/.test(translate('en', text)));
  assert.deepEqual(missing.map(([text, place]) => `${place}: ${text}`), []);
  // One told by a constant, a choice in a thrown error, a function's return, a template, a parameter and another file's function.
  for (const text of ['SSH 连接已断开，本轮已中断，不确定远端是否已完成。', '会话已断开，消息尚未发送。请先重新连接后再发。', '已取消 SSH 连接，自动重连已停止。请点击重新连接重试。',
    'SSH 自动重连失败（已重试 X 次）：X', '权限在切换期间放宽了，这条消息没有发出。请确认后再发一次。', '任务不存在。']) assert.ok(told.has(text), text);
});

test('shortcut action names and the guide release notes are translated too', () => {
  const { SHORTCUT_ACTIONS } = rendererLoader()('src/features/shortcuts/shortcuts.ts');
  const labels = [...SHORTCUT_ACTIONS.map(action => action.label), ...WHATS_NEW.flatMap(note => [note.title, note.text])];
  assert.ok(labels.length >= 15);
  assert.deepEqual(labels.filter(label => !Object.prototype.hasOwnProperty.call(en, label)), []);
});

test('built-in slash command descriptions have English translations', async () => {
  const commands = [...await listAgentCommands({ agent: 'claude' }), ...await listAgentCommands({ agent: 'codex' })];
  assert.deepEqual(commands.map(item => item.description).filter(description => !Object.prototype.hasOwnProperty.call(en, description)), []);
});

test('en.json has no duplicate keys and translates all high-frequency role tool phrases', () => {
  const source = fs.readFileSync(path.join(root, 'electron/locales/en.json'), 'utf8');
  const seen = new Set(), duplicates = [];
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*"((?:[^"\\]|\\.)*)"\s*:/.exec(line);
    if (!match) continue;
    const key = JSON.parse(`"${match[1]}"`);
    if (seen.has(key)) duplicates.push(key);
    else seen.add(key);
  }
  assert.deepEqual(duplicates, []);
  for (const key of ['同时安排角色', '确认可改范围', '确认可改范围：{title}', '跳过该项检查', '等待耗时任务', '回复主人', '提交待核实记录', '提交待核实记录：{title}', '更新任务状态']) {
    assert.equal(typeof en[key], 'string', key);
  }
});
