const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/xterm');
// Other bytes at the start of Node's buffer pool, as a run may have left them: read as the head of the add-on's table, they make emoji narrow.
let first;
do first = Buffer.allocUnsafe(16); while (first.byteOffset);
first.fill(0).writeUInt32LE(0x10000, 8);
// The grapheme add-on reads the head of its table at the start of the memory behind a Buffer. In Node's shared pool other bytes can stand there;
// without the pool each Buffer has its own memory. The app's page has no Buffer, so this concerns tests only.
Buffer.poolSize = 0;
const { setTerminalWidths } = require('../src/features/terminal/terminal-widths.ts');

// The columns Windows' bundled ConPTY gives each of these.
for (const [name, text, columns] of [
  ['a check mark', '✅', 2], ['a rocket', '🚀', 2], ['a face', '😀', 2],
  ['Chinese', '中文', 4], ['a rare Chinese character', '𠀀', 2], ['Hangul', '한', 2], ['box drawing', '┌─┐│', 4],
  ['a combining mark', 'e\u0301', 1], ['a flag', '🇨🇳', 2], ['a plain symbol', '⚠●', 2],
  ['a symbol drawn as an emoji', '⚠️', 2], ['a keycap', '1️⃣', 2], ['a skin tone', '👍🏽', 2], ['a joined family', '👨‍👩‍👧‍👦', 2],
  ['a joined emoji with a skin tone', '👩🏽‍💻', 2], ['a flag of tags', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', 2], ['a newer emoji', '🫠', 2], ['a newer emoji with a skin tone', '🫶🏽', 2],
  ['Thai sara am', 'น้ำ', 2], ['Lao sara am', 'ກຳ', 2], ['Hindi', 'हिन्दी', 4], ['a joined Hindi consonant', 'क्षि', 2], ['Hindi after a Latin sign', '·क', 2],
  ['Bengali', 'বাংলা', 4], ['Arabic', 'مُحَمَّد', 4], ['Korean Jamo', '\u1112\u1161\u11ab', 2], ['full-width punctuation', '，。（）', 8],
  ['half-width Japanese voicing', 'ｶﾞ', 2], ['a direction mark', '中\u200f文', 4], ['a zero-width space', 'a\u200bb', 2],
]) {
  test(`${name} takes ${columns} columns and the next character its own`, async () => {
    const terminal = new Terminal({ allowProposedApi: true });
    setTerminalWidths(terminal);
    await new Promise(resolve => terminal.write(text + 'X', resolve));
    const { active } = terminal.buffer;
    assert.deepEqual([active.getLine(0).getCell(columns).getChars(), active.cursorX], ['X', columns + 1]);
    terminal.dispose();
  });
}

test('an emoji that arrives in pieces, one at the end of a line, keeps its width', async () => {
  const terminal = new Terminal({ cols: 5, rows: 3, allowProposedApi: true });
  setTerminalWidths(terminal);
  for (const piece of ['abcd', '⚠', '\ufe0f', '👩', '\u200d', '💻', 'X']) await new Promise(resolve => terminal.write(piece, resolve));
  const { active } = terminal.buffer;
  assert.deepEqual([active.getLine(0).translateToString(true), active.getLine(1).translateToString(true)], ['abcd', '⚠️👩‍💻X']);
  terminal.dispose();
});
