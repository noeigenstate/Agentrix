const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function pythonProbe(t, script, timeout = 20_000) {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', script,
    path.join(__dirname, '../integration/remote-worker.py')], { encoding: 'utf8', timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return null; }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}

test('a channel stop still ends a live helper the board names when the receipt is missing or large', t => {
  pythonProbe(t, String.raw`
import json, os, runpy, sys, tempfile
from unittest.mock import patch
module = runpy.run_path(sys.argv[1])
worker = module['Channel'](1, lambda message: None).worker
LIVE, STALE = 424242, 434343
with tempfile.TemporaryDirectory(prefix='remote-live-pids-') as directory:
    receipts, board = os.path.join(directory, 'detached'), os.path.join(directory, 'board')
    os.mkdir(receipts); os.mkdir(board)
    worker.read_dispatch_run_files = lambda run_id, folder: worker._read_run_pair(run_id, receipts, board)
    def write(folder, run_id, value):
        with open(os.path.join(folder, run_id + '.json'), 'w', encoding='utf-8') as file: json.dump(value, file)
    missing, large, gone = 'run-missing', 'run-large', 'run-gone'
    write(board, missing, {'id': missing, 'pid': LIVE})
    write(board, large, {'id': large, 'pid': LIVE})
    write(receipts, large, {'id': large, 'padding': 'x' * (260 * 1024)})
    launched = lambda run_id: [(run_id, {'cwd': directory, 'pid': STALE})]
    with patch.dict(worker.live_launched_pids.__globals__, process_alive=lambda pid: pid == LIVE):
        assert worker.live_launched_pids(launched(missing)) == [LIVE]
        assert worker.launched_receipt(large, directory)[0]['id'] == large
        assert worker.live_launched_pids(launched(large)) == [LIVE]
        assert worker.live_launched_pids(launched(gone)) == []
`);
});
