const { test } = require('node:test');
const assert = require('node:assert/strict');
const { modelName, modelLabel } = require('../src/shared/model-name.ts');

test('a Gemini release reads as the others do, by its words, wherever a model is shown; a name with no release and another maker’s stay', () => {
  for (const [id, shown] of [['gemini-4-neon', 'Gemini 4 Neon'], ['agy:gemini-4-neon', 'Gemini 4 Neon'], ['gemini-3.8-flash', 'Gemini 3.8 Flash'], ['Gemini 4 Neon', 'Gemini 4 Neon']]) {
    assert.equal(modelName(id), shown, id);
    for (const grouped of [false, true]) assert.equal(modelLabel([], id, grouped), shown, id);
  }
  assert.deepEqual(['gemini-pro-orchestrator', 'claude-opus-5-6', 'gpt-6.2-sol'].map(modelName), ['gemini-pro-orchestrator', 'Opus 5.6', 'GPT-6.2-Sol']);
});
