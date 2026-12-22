const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reportUnits } = require('../src/features/room/report-units.ts');

// Where a code block of a role's report ends (CommonMark): at its own mark, at least as long as the one that opened it and alone on its line.
const pieces = text => reportUnits(text).map(unit => [unit.kind, unit.text]);

test('a code block keeps a shorter fence, the other mark and a fence with words after it', () => {
  for (const [open, inner, close] of [['````md', '```js\n# x\n```', '````'], ['~~~', '```\n- x\n```', '~~~~'], ['```', '~~~\n# x', '```  '], ['```', '```js\n    ```', '```']]) {
    const code = `${open}\n${inner}\n\n- y\n${close}`;
    assert.deepEqual(pieces(`${code}\n后文`), [['code', code], ['text', '后文']]);
  }
});

test('a fence nested in a list item follows the same rule, and code within a line opens no block', () => {
  const item = '- 示例\n  ````\n  ```\nx\n  ```\n  ````';
  assert.deepEqual(pieces(`${item}\n- 第二条`), [['item', item], ['item', '- 第二条']]);
  assert.deepEqual(pieces('```npm test``` 通过。\n\n# 下一节'), [['text', '```npm test``` 通过。'], ['heading', '# 下一节']]);
});
