// Several folders picked at once: one that fails holds up none of the others, and one message names those that failed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');

const GONE = '找不到这个文件夹，所以没有添加。它可能已被移动或删除。';
// Folders whose name starts with "gone" fail; the others get their name as id.
function picker(names) {
  const handlers = new Map(), told = [], events = [];
  registerWorkspaceIpc({
    handle: (name, action) => handlers.set(name, action), getWindow() {}, broadcast: () => events.push('shown'),
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]),
    dialog: { showOpenDialog: async () => ({ filePaths: names.map(name => '/work/' + name) }), showMessageBox: async (_, box) => { events.push('told'); told.push(box); } },
    projectLocator: () => async folder => { if (folder.includes('gone')) throw Object.assign(new Error(GONE), { code: 'ENOENT' }); return folder; },
    addProject: folder => ({ project: { id: folder.slice('/work/'.length) } }),
  });
  return { add: () => handlers.get('workspace:add')(), told, events };
}

test('the folders after a failed one are added, their ids are the answer, and one message names the failed ones', async () => {
  const { add, told, events } = picker(['a', 'gone-1', 'b', 'gone-2']);
  assert.deepEqual(await add(), ['a', 'b']);
  assert.deepEqual(events, ['shown', 'told']);
  assert.deepEqual([told[0].message, told[0].detail], ['2 个文件夹没有添加', `“gone-1” ${GONE}\n“gone-2” ${GONE}`]);
});

test('of many failed folders the message names three and counts the rest', async () => {
  const { add, told } = picker(['a', 'gone-1', 'gone-2', 'gone-3', 'gone-4', 'gone-5']);
  assert.deepEqual(await add(), ['a']);
  assert.deepEqual([told[0].message, told[0].detail.split('\n').length, told[0].detail.split('\n')[3]], ['5 个文件夹没有添加', 4, '+2 个']);
});

test('with none added the window itself is told, and one folder alone keeps its own error', async () => {
  const several = picker(['gone-1', 'gone-2']), one = picker(['gone']);
  await assert.rejects(several.add(), { message: `2 个文件夹没有添加\n“gone-1” ${GONE}\n“gone-2” ${GONE}` });
  await assert.rejects(one.add(), { message: GONE, code: 'ENOENT' });
  assert.deepEqual([several.events, one.events], [[], []]);
});
