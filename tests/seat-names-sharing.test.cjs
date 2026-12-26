// The views of one terminal's team ask main once between them, and an answer that says the same draws none of them again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');

// The hook's module also holds the directory's words and order, which these tests do not look at.
const unused = Object.fromEntries(['./call-model-name', './time.ts', './member-state.ts', './routing-command.ts', './routing-seats.ts', './member-window.ts'].map(name => [name, {}]));
// Main's answers so far: a view takes each one as it comes, before a wait on them ends.
const answers = [], settle = () => Promise.allSettled(answers.splice(0));
const team = (lead = 'lead') => ({ conductor: true, lead, current: {}, effective: {}, roles: [{ id: 'lead', name: 'Lead' }] });

function directoryViews(t, count) {
  const reads = [], routing = new Set(), redraws = Array(count).fill(0), saved = globalThis.window;
  const h = { reads, routing, redraws, answer: async () => team(), change: () => [...routing].forEach(listener => listener()) };
  globalThis.window = { agentrix: {
    routingSeats: (...ids) => { reads.push(ids); const answer = h.answer(...ids); answers.push(answer); return answer; },
    onRouting: listener => { routing.add(listener); return () => routing.delete(listener); },
  } };
  const views = redraws.map((_, at) => hookHarness('src/features/agents/team-directory.ts', unused, {}, () => { redraws[at]++; }));
  h.draw = (...ids) => views.map(view => view.render('useDirectorySeats', ...ids).result);
  h.leave = () => views.forEach(view => view.dispose());
  t.after(() => { h.leave(); globalThis.window = saved; });
  return h;
}

test('the member directory’s views share one read and one listener, and an unchanged team draws none of them again', async t => {
  const h = directoryViews(t, 3);
  h.draw('p', 't'); await settle();
  assert.deepEqual(h.reads.splice(0), [['p', 't']], 'three views ask once');
  assert.equal(h.routing.size, 1);
  assert.deepEqual(h.redraws.splice(0, 3, 0, 0, 0), [1, 1, 1]);
  h.change(); await settle();
  assert.deepEqual(h.reads.splice(0), [['p', 't']], 'a change asks once');
  assert.deepEqual(h.redraws, [0, 0, 0], 'the same answer draws nothing');
  h.answer = async () => team('other');
  h.change(); await settle();
  assert.deepEqual(h.draw('p', 't').map(info => info.lead), ['other', 'other', 'other'], 'a save reaches every view');
  h.leave();
  assert.equal(h.routing.size, 0);
});

test('a failed read keeps the team shown, and another project is read for itself', async t => {
  const h = directoryViews(t, 2);
  h.draw('p', undefined); await settle();
  h.answer = async () => { throw new Error('no answer'); };
  h.change(); await settle();
  assert.deepEqual(h.draw('p', undefined).map(info => info?.lead), ['lead', 'lead']);
  h.answer = async projectId => team(projectId);
  h.reads.length = 0;
  h.draw('q', undefined); await settle();
  assert.deepEqual(h.reads, [['q', null]]);
  assert.deepEqual(h.draw('q', undefined).map(info => info.lead), ['q', 'q']);
});

// Views of one `useTeam`: each holds its state and counts the times it is drawn again.
function nameViews(t) {
  let current = null;
  const views = [], react = {
    useState: initial => {
      const own = current;
      own.team ??= initial();
      return [own.team, next => { if (next !== own.team) { own.team = next; own.redraws++; } }];
    },
    useEffect: run => { current.leave = run(); },
  };
  const { useTeam } = rendererLoader({ react })('src/shared/useSeatNames.ts');
  t.after(() => views.forEach(view => view.leave()));
  return projectId => { views.push(current = { redraws: 0 }); useTeam(projectId); return views.at(-1); };
}

test('the names’ views share one read: a later view asks for nothing, and only another name, lead or mode draws them again', async t => {
  const h = directoryViews(t, 0), mount = nameViews(t), views = [mount('p'), mount('p')];
  await settle();
  views.push(mount('p')); await settle();
  assert.deepEqual([h.reads.splice(0), h.routing.size], [[['p', null]], 1]);
  assert.deepEqual(views.map(view => view.team.names.get('lead').name), ['Lead', 'Lead', 'Lead'], 'the later view starts from the team read last');
  const redraws = () => views.map(view => view.redraws), before = redraws();
  h.answer = async () => ({ ...team(), effective: { lead: { model: 'opus' } } });
  h.change(); await settle();
  assert.deepEqual([h.reads.splice(0), redraws()], [[['p', null]], before], 'another model is no other name');
  h.answer = async () => { throw new Error('no answer'); };
  h.change(); await settle();
  assert.deepEqual(redraws(), before, 'a failed read keeps the names');
  h.reads.length = 0; h.answer = async () => team('other');
  views.push(mount('p')); await settle();
  assert.deepEqual([h.reads.length, views.map(view => view.team.lead)], [1, Array(4).fill('other')], 'a view that comes after a failed read asks again, for all');
  const q = mount('q'); await settle();
  assert.deepEqual([h.reads.at(-1), q.team.lead], [['q', null], 'other'], 'another project is read for itself');
  [...views, q].forEach(view => view.leave());
  assert.equal(h.routing.size, 0);
});
