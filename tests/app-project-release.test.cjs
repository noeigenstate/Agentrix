const { test } = require('node:test');
const assert = require('node:assert/strict');
const { removeProject } = require('../electron/app/application-ipc.cjs');

function host(projects, released) {
  return { projectAccounts: { close() {} }, codexAccounts: { closeProject() {} }, clearDispatchAccount() {}, sessions: new Map(),
    store: { projects, remove(id) { projects.splice(projects.findIndex(project => project.id === id), 1); } },
    releaseProjectMemory: project => { released.push([project.id, projects.includes(project)]); return Promise.resolve(1); } };
}

test('removing a project lets go of its memory once it has left the workspace, and an unknown id releases nothing', () => {
  const kept = { id: 'kept' }, leaving = { id: 'leaving' }, projects = [kept, leaving], released = [];
  removeProject(host(projects, released), 'leaving');
  assert.deepEqual(projects, [kept]);
  assert.deepEqual(released, [['leaving', false]]);
  removeProject(host(projects, released), 'missing');
  assert.equal(released.length, 1);
});
