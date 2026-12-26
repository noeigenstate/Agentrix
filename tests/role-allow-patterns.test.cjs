const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { started } = require('./helpers/dispatch-events.cjs');

// A conductor-mode lead with one developer seat; `launched` counts the roles that reached the dispatch helper.
function lead(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-allow-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const bootstrap = path.join(folder, 'boot.json'), launched = [];
  fs.writeFileSync(bootstrap, '{}');
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ developer: { model: 'opus', effort: 'high' } }));
  const engine = async (args, { onEvent }) => { onEvent(started(`run-${launched.push(args)}`)); };
  const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: folder, tempRoot: folder, engine });
  return { tools, launched };
}
const task = allow => ({ seat: 'developer', title: 'Edit', brief: 'Edit the files.', allow });
const refusal = part => `allow does not support ${part}: list the files or use * and **.`;

test('start_role refuses allow patterns the permission check cannot read before anything starts', async t => {
  const { tools, launched } = lead(t);
  for (const [glob, part] of [['src/!(name).cjs', '!(name)'], ['@(a|b)', '@(a|b)'], ['+(a).js', '+(a)'], ['*(a).js', '*(a)'], ['?(a).js', '?(a)'],
    ['a?.js', '?'], ['src/{a,b}.cjs', '{a,b}']]) {
    await assert.rejects(tools.start_role(task(['src/ok.js', glob])), { message: refusal(part) }, glob);
  }
  assert.equal(launched.length, 0);
});

test('start_role keeps plain folders, single braces and stars in allow', async t => {
  const { tools, launched } = lead(t);
  await tools.start_role(task(['src/(group)/[id]/p.tsx', 'src/(.)photo/[...slug]/*.tsx', 'src/{id}/a,b.js', 'docs/**']));
  assert.equal(launched.length, 1);
});

test('start_roles reports the refused pattern and starts the other role', async t => {
  const { tools } = lead(t);
  const result = await tools.start_roles({ roles: [task(['{a,b}.cjs']), task(['src/**'])] });
  assert.deepEqual(result.failed.map(({ index, error }) => [index, error]), [[0, refusal('{a,b}')]]);
  assert.equal(result.started.length, 1);
});
