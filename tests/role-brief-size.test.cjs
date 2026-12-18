require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { briefOf } = require('../integration/dispatch.cjs');

// What Agentrix adds around a task, in characters: the brief without the task's own words. A role reads it on every run.
function addedChars(options, task) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-brief-size-'));
  try {
    const text = briefOf({ cwd, ...options }, Buffer.from(task), { context: () => [] }, { env: options.env ?? {} }).toString();
    assert.equal(text.split('```mermaid').length, 2, 'each role can reply to the owner and gets the format rule once');
    return [...text].length - [...task].length;
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

// 2,050: every card says to stop only the role's own processes by PID and how to format a reply to the owner.
// 3,400: a regular card's handback also says when to stop, what to do about a part not written yet and to send no progress,
// and its rules hold the owner's message as the contract and forbid guessing another part's.
const SHORT_LIMIT = 2050, REGULAR_LIMIT = 3400;
const readOnly = agent => agent === 'claude' ? { permission: 'dontAsk' } : { readOnly: true };

test('small and owner-bound briefs add under 2,050 characters, and regular briefs under 3,400, in each CLI, language and machine', () => {
  for (const agent of ['claude', 'codex', 'agy']) for (const task of ['Fix the bug.', '修复这个问题。']) {
    for (const env of [{}, { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }]) {
      const label = `${agent} ${task} ${env.AGENTRIX_REMOTE_ROLE_TOOLS ? 'ssh' : 'local'}`;
      for (const options of [{ allow: ['src/a.js'], small: true }, { allow: [], small: true, ...readOnly(agent) },
        { allow: ['src/a.js'], toOwner: true }, { allow: [], small: true, toOwner: true, ...readOnly(agent) }]) {
        const chars = addedChars({ agent, env, ...options }, task);
        assert.ok(chars < SHORT_LIMIT, `${label} ${JSON.stringify(options)}: ${chars} characters`);
      }
      for (const options of [{ allow: ['src/a.js'] }, { allow: [], ...readOnly(agent) }]) {
        const chars = addedChars({ agent, env, ...options }, task);
        assert.ok(chars < REGULAR_LIMIT, `${label} ${JSON.stringify(options)}: ${chars} characters`);
      }
    }
  }
});
