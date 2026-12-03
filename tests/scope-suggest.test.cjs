const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { suggestScope } = require('../electron/features/agents/dispatch-scope.cjs');

function writeTree(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function createFixtureRepo(t, extra = {}, { gitInit = true, withAffectedMap = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-scope-suggest-')));
  t.after(async () => {
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const baseFiles = {
    'src/shared/types.ts': 'export type Currency = "USD";\n',
    'src/features/billing/BOUNDARY.md': [
      '# Boundary: Billing ledger',
      '',
      'Renders invoice summaries, tax breakdowns and settlement badges.',
      '',
      '## Owns',
      '- `src/features/billing/**`',
      '',
      '## Interface',
      '- `BillingLedger` (`src/features/billing/ledger.ts`) — formats invoice lines and totals',
      '',
      '## May import',
      '- `src/shared/**`',
      '',
      '## Invariants',
      '- Invoice totals never round below cent precision — test: `tests/billing.test.cjs` › "totals"',
      '',
      '## Not ours',
      '- Backend payout queues — Payout worker (`electron/features/payout/**`)',
      '',
    ].join('\n'),
    'src/features/billing/ledger.ts': 'export function BillingLedger() { return 1; }\n',
    'src/features/billing/tax.ts': 'export const taxRate = 0.1;\n',
    'src/features/room/BOUNDARY.md': [
      '# Boundary: Room view',
      '',
      'Draws conversation room feeds and message bubbles.',
      '',
      '## Owns',
      '- `src/features/room/**`',
      '',
      '## Interface',
      '- `RoomFeed` (`src/features/room/RoomFeed.tsx`) — draws room messages',
      '',
      '## May import',
      '- `src/shared/**`',
      '',
      '## Invariants',
      '- Room messages render once — test: `tests/room-ui.test.cjs` › "once"',
      '',
      '## Not ours',
      '- Storing room transcripts — Room store',
      '',
    ].join('\n'),
    'src/features/room/RoomFeed.tsx': 'export const RoomFeed = () => null;\n',
    'electron/features/room/BOUNDARY.md': [
      '# Boundary: Room store',
      '',
      'Persists room entries, delivery receipts and switch markers.',
      '',
      '## Owns',
      '- `electron/features/room/**`',
      '',
      '## Interface',
      '- `appendRoomEntry` (`electron/features/room/store.cjs`) — writes room entries',
      '',
      '## May import',
      '',
      '## Invariants',
      '- Entries stay ordered — test: `tests/room-store.test.cjs` › "ordered"',
      '',
      '## Not ours',
      '- Drawing room feeds — Room view',
      '',
    ].join('\n'),
    'electron/features/room/store.cjs': 'module.exports = { appendRoomEntry: () => true };\n',
    'electron/features/payout/BOUNDARY.md': [
      '# Boundary: Payout worker',
      '',
      'Schedules bank payout batches and retries.',
      '',
      '## Owns',
      '- `electron/features/payout/**`',
      '',
      '## Interface',
      '- `runPayoutBatch` (`electron/features/payout/worker.cjs`) — runs payout queue',
      '',
      '## May import',
      '',
      '## Invariants',
      '- Retries stay idempotent — test: `tests/payout.test.cjs` › "idempotent"',
      '',
      '## Not ours',
      '- Invoice UI — Billing ledger',
      '',
    ].join('\n'),
    'electron/features/payout/worker.cjs': 'module.exports = { runPayoutBatch: () => true };\n',
    'tests/billing.test.cjs': 'module.exports = {};\n',
    'tests/room-ui.test.cjs': 'module.exports = {};\n',
    'tests/room-store.test.cjs': 'module.exports = {};\n',
    'tests/payout.test.cjs': 'module.exports = {};\n',
    'tests/global-guard.test.cjs': 'module.exports = {};\n',
  };
  if (withAffectedMap) {
    baseFiles['scripts/affected-tests-map.json'] = JSON.stringify({
      fullOn: ['src/shared/**', 'electron/main.cjs'],
      globalTests: ['tests/global-guard.test.cjs'],
      tests: {
        'tests/billing.test.cjs': ['src/features/billing/BOUNDARY.md'],
        'tests/room-ui.test.cjs': ['src/features/room/BOUNDARY.md'],
        'tests/room-store.test.cjs': ['electron/features/room/BOUNDARY.md'],
        'tests/global-guard.test.cjs': ['src/features/billing/BOUNDARY.md'],
      },
    }, null, 2);
  }
  const allFiles = { ...baseFiles, ...extra };
  writeTree(root, allFiles);
  if (gitInit) {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'init');
  }
  return { root, files: Object.keys(allFiles).sort() };
}

test('adopts explicit paths and backticked filenames against real repo files', t => {
  const { root } = createFixtureRepo(t);
  const result = suggestScope(root, {
    title: 'Fix tax rounding in `src/features/billing/tax.ts:12`',
    brief: 'Also update `ledger.ts` and ignore missing `src/features/billing/ghost.ts`.',
    files: ['src/shared/types.ts'],
  });
  assert.deepEqual(result.allow, [
    'src/shared/types.ts',
    'src/features/billing/tax.ts',
    'src/features/billing/ledger.ts',
  ]);
  assert.equal(result.confidence, 'high');
  assert.ok(result.modules.some(item => item.boundary === 'src/features/billing/BOUNDARY.md'));
  assert.ok(result.sharedWarnings.some(warning => warning.includes('src/shared/types.ts') && warning.includes('src/shared/**')));
  assert.match(result.advice, /full verification/i);
});

test('matches BOUNDARY.md modules by interface symbol, keywords and seat bias', t => {
  const { root } = createFixtureRepo(t);
  const bySymbol = suggestScope(root, {
    title: 'Fix rounding inside BillingLedger',
    seat: 'frontend',
  });
  assert.deepEqual(bySymbol.allow, ['src/features/billing/ledger.ts']);
  assert.equal(bySymbol.confidence, 'high');
  assert.equal(bySymbol.modules[0].boundary, 'src/features/billing/BOUNDARY.md');
  assert.match(bySymbol.modules[0].reason, /BillingLedger/);

  const byKeyword = suggestScope(root, {
    title: 'Handle bank payout batch retries',
    seat: 'backend',
  });
  assert.deepEqual(byKeyword.allow, ['electron/features/payout/**']);
  assert.equal(byKeyword.confidence, 'medium');
  assert.equal(byKeyword.modules[0].boundary, 'electron/features/payout/BOUNDARY.md');
  assert.ok(!byKeyword.modules.some(item => item.boundary === 'src/features/billing/BOUNDARY.md'),
    'Not ours mention must not trigger unrelated modules');

  const frontendRoom = suggestScope(root, { title: 'Fix room message ordering', seat: 'developer/frontend' });
  const backendRoom = suggestScope(root, { title: 'Fix room entry persistence', seat: 'developer/backend' });
  assert.equal(frontendRoom.modules[0].boundary, 'src/features/room/BOUNDARY.md');
  assert.equal(backendRoom.modules[0].boundary, 'electron/features/room/BOUNDARY.md');
});

test('excludes global tests from suggestions and integrates injected directTestsFor', t => {
  const { root } = createFixtureRepo(t);
  let receivedCall = null;
  const directTestsFor = (cwd, allow, repo, opts) => {
    receivedCall = { cwd, allow, hasRepo: Boolean(repo?.files?.length), opts };
    return {
      tests: ['tests/billing.test.cjs', 'tests/global-guard.test.cjs'],
      skipped: null,
      candidateCount: 2,
    };
  };
  const result = suggestScope(root, {
    title: 'Fix invoice tax breakdown and check `tests/global-guard.test.cjs`',
    seat: 'frontend',
  }, {
    liveRuns: [
      { id: 'run-peer', role: 'backend', title: 'Other work', allow: ['tests/payout.test.cjs'] },
    ],
    directTestsFor,
  });
  assert.ok(receivedCall, 'directTestsFor was invoked');
  assert.deepEqual(receivedCall.opts, { peerAllow: ['tests/payout.test.cjs'] });
  assert.ok(result.directTests.includes('tests/billing.test.cjs'));
  assert.ok(!result.directTests.includes('tests/global-guard.test.cjs'), 'global test excluded from directTests');
  assert.ok(!result.allow.includes('tests/global-guard.test.cjs'), 'global test excluded from allow');
});

test('passes peerAllow directly to boundaries.directTestsFor and excludes live peer tests', t => {
  const { root } = createFixtureRepo(t, {
    'tests/billing.test.cjs': "require('../src/features/billing/ledger.ts');\n",
    'tests/billing-peer.test.cjs': "require('../src/features/billing/ledger.ts');\n",
  }, { withAffectedMap: false });
  const result = suggestScope(root, {
    title: 'Fix BillingLedger rounding in `src/features/billing/ledger.ts`',
    seat: 'frontend',
  }, {
    liveRuns: [
      { id: 'run-peer', seat: 'frontend', title: 'Peer test edits', allow: ['tests/billing-peer.test.cjs'] },
    ],
  });
  assert.deepEqual(result.allow, ['src/features/billing/ledger.ts']);
  assert.deepEqual(result.directTests, ['tests/billing.test.cjs']);
});

test('reports conflicts with overlapping writable live runs and ignores read-only or ended runs', t => {
  const { root } = createFixtureRepo(t);
  const result = suggestScope(root, {
    title: 'Update `src/features/billing/ledger.ts`',
    seat: 'frontend',
  }, {
    liveRuns: [
      { runId: 'run-1', seat: 'frontend', title: 'Invoice UI polish', allow: ['src/features/billing/**'] },
      { id: 'run-2', role: 'developer', title: 'Ledger math', allow: ['src/features/billing/ledger.ts'] },
      { runId: 'run-ro', seat: 'reviewer', title: 'Review billing', allow: ['src/features/billing/**'], readOnly: true },
      { runId: 'run-done', seat: 'frontend', title: 'Finished edit', allow: ['src/features/billing/**'], end: 'exit' },
      { runId: 'run-other', seat: 'backend', title: 'Payout work', allow: ['electron/features/payout/**'] },
    ],
  });
  assert.deepEqual(result.conflicts, [
    { runId: 'run-1', seat: 'frontend', title: 'Invoice UI polish', paths: ['src/features/billing/ledger.ts'] },
    { runId: 'run-2', seat: 'developer', title: 'Ledger math', paths: ['src/features/billing/ledger.ts'] },
  ]);
  assert.match(result.advice, /Overlaps with running/i);
});

test('uses optional memoryReader.search as fallback when task description matches no boundary directly', t => {
  const { root } = createFixtureRepo(t);
  let searchedQuery = null;
  const memoryReader = {
    search(args) {
      searchedQuery = args;
      return {
        items: [
          { paths: ['electron/features/payout/worker.cjs', 'tests/global-guard.test.cjs', 'deleted/file.cjs'] },
        ],
      };
    },
  };
  const result = suggestScope(root, {
    title: '解决周末结算队列卡住的问题',
    seat: 'backend',
  }, { memoryReader });
  assert.ok(searchedQuery && searchedQuery.query.length > 0);
  assert.deepEqual(result.allow, ['electron/features/payout/worker.cjs']);
  assert.equal(result.confidence, 'medium');
  assert.equal(result.modules[0].boundary, 'electron/features/payout/BOUNDARY.md');
  assert.match(result.modules[0].reason, /memory/i);
});

test('returns low confidence and empty scope with clear advice when nothing matches or outside git', t => {
  const { root } = createFixtureRepo(t, {}, { withAffectedMap: false });
  const unmatched = suggestScope(root, {
    title: 'Improve quantum flux calibration',
    brief: 'Make telemetry smoother without touching known modules.',
  });
  assert.deepEqual(unmatched.allow, []);
  assert.deepEqual(unmatched.directTests, []);
  assert.deepEqual(unmatched.modules, []);
  assert.deepEqual(unmatched.conflicts, []);
  assert.deepEqual(unmatched.sharedWarnings, []);
  assert.equal(unmatched.confidence, 'low');
  assert.match(unmatched.advice, /No matching files or modules/i);

  const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-scope-nogit-'));
  t.after(async () => {
    await fs.promises.rm(nonGit, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const outside = suggestScope(nonGit, { title: 'Anything' });
  assert.deepEqual(outside.allow, []);
  assert.equal(outside.confidence, 'low');
  assert.match(outside.advice, /unavailable/i);
});
