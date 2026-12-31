// What a server is sent of the runtime modules: the same code without its notes and its indentation.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const { runtimeFiles } = require('../integration/dispatch.cjs');
const { sentText } = require('../electron/features/cli-adapters/ssh-runtime.cjs');

// Every word, sign and string of a file in order, with nothing between them; and the line each stands on.
function pieces(text) {
  const source = ts.createSourceFile('a.cjs', text.replaceAll('\r\n', '\n'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS), found = [];
  const walk = node => {
    const children = node.getChildren(source);
    if (children.length) return children.forEach(walk);
    const at = node.getStart(source);
    found.push(`${source.getLineAndCharacterOfPosition(at).line} ${source.text.slice(at, node.end)}`);
  };
  walk(source);
  return found;
}

test('a server gets every module word for word on the same lines, without indentation', () => {
  const files = runtimeFiles(), sent = JSON.parse(JSON.stringify(files));
  let indented = 0;
  for (const [file, text] of Object.entries(sent)) if (!file.startsWith('shims/')) {
    assert.deepEqual(pieces(text), pieces(files[file]), file);
    if (/^[ \t]/m.test(text)) indented++;
  }
  assert.ok(indented <= 6, `${indented} modules keep their indentation`);
});

test('text that spans lines keeps its spaces, and code beside it still runs the same', () => {
  const run = text => { const module = { exports: null }; new Function('module', text)(module); return module.exports; };
  const plain = 'module.exports = [\n    1,\n\t2,\n  ].map(value =>\n    value + 1);\n';
  assert.equal(sentText(plain), 'module.exports = [\n1,\n2,\n].map(value =>\nvalue + 1);\n');
  assert.deepEqual(run(sentText(plain)), [2, 3]);
  for (const text of ['module.exports = `a\n    b`;\n', 'module.exports = `a\n    // b`;\n', 'module.exports = "a\\\n    b";\n', '/* a\n   b */\nmodule.exports = 1;\n']) {
    assert.equal(sentText(text), text);
  }
});
