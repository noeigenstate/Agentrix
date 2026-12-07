const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
test('question and form cards and managed Claude UI are removed', () => {
  for (const file of ['ReadingChoice.tsx', 'ReadingQuestion.tsx', 'NativeApprovalCard.tsx', 'NativeQuestionCard.tsx', 'ManagedSession.tsx', 'native-question.css'])
    assert.equal(fs.existsSync(path.join(__dirname, '../src/features/reading', file)), false, file);
});