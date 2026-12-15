const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { started } = require('./helpers/dispatch-events.cjs');

test('start_role and start_roles hand the call signal to the launch, so a cancelled call stops only its wait', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-signal-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const bootstrap = path.join(folder, 'boot.json');
  fs.writeFileSync(bootstrap, '{}');
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ orchestrator: { model: 'opus', effort: 'high' }, reviewer: { model: 'opus', effort: 'high' }, investigator: { model: 'opus', effort: 'high' } }));
  const signals = [];
  let runs = 0;
  const engine = async (args, context) => {
    if (args.includes('--detach')) { signals.push(context.signal); context.onEvent(started(`run-${++runs}`, 'claude', { model: 'opus', effort: 'high' })); }
    return 0;
  };
  const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: os.tmpdir(), engine });
  const controller = new AbortController();
  await tools.start_role({ seat: 'reviewer', title: 'one', brief: 'b', readOnly: true }, controller.signal);
  await tools.start_roles({ roles: [{ seat: 'investigator', title: 'two', brief: 'b', readOnly: true }] }, controller.signal);
  assert.deepEqual(signals, [controller.signal, controller.signal]);
});
