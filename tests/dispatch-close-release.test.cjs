'use strict';
// A role runtime whose close() throws still has the run's seat released and the helper's signal listeners removed.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const matches = (name, suffix) => name.replaceAll('\\', '/').endsWith(suffix);

test('a runtime whose close() throws still releases the seat and removes the signal listeners', async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-close-release-')));
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  execFileSync('git', ['init', '--quiet', '--template='], { cwd, windowsHide: true, stdio: 'ignore' });
  const brief = path.join(cwd, 'brief.md'), out = path.join(cwd, 'answer.md');
  fs.writeFileSync(brief, 'Synthetic task');
  const released = [], closes = [], teams = [];
  const dispatch = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    if (matches(name, '/features/codex-app-server/index.cjs')) {
      return { ...load(name), createCodexRuntime: () => ({ create: () => ({
        start: async () => { throw Object.assign(new Error('synthetic start failure'), { code: 'ENOENT' }); },
        resume: async () => {},
        close: async () => { closes.push('close'); throw new Error('synthetic close failure'); },
      }) }) };
    }
    if (!matches(name, '/features/team/team.cjs')) return load(name);
    const real = load(name);
    return { ...real, coordinationTeam: (...args) => {
      const coord = real.coordinationTeam(...args);
      if (coord.team && !teams.includes(coord.team)) {
        const release = coord.team.release.bind(coord.team);
        coord.team.release = id => { released.push(id); return release(id); };
        teams.push(coord.team);
      }
      return coord;
    } };
  });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'], before = signals.map(signal => process.listenerCount(signal));
  let stdout = '';
  const code = await dispatch.run(['codex', '--role', 'review', '--title', 'Synthetic close', '--model', 'synthetic-model', '--effort', 'high',
    '--read-only', '--cwd', cwd, '--brief', brief, '--out', out], {
    env: { ...dispatchEnvironment(), HOME: cwd, USERPROFILE: cwd, CODEX_HOME: path.join(cwd, 'codex') },
    stdout: { write: text => { stdout += text; } },
    resolveExecutable: () => ({ file: 'synthetic-cli', args: [] }),
    launch: () => assert.fail('the synthetic runtime launches nothing'),
  });
  assert.equal(code, 1, stdout);
  assert.equal(closes.length, 2, 'the start failure and the final cleanup each called close(), which threw');
  assert.equal(released.length, 1, stdout);
  assert.equal(teams[0].live().some(run => run.id === released[0]), false);
  assert.deepEqual(signals.map(signal => process.listenerCount(signal)), before);
});
