// Whole weekends in the grader's own sim/, on seeds nobody has seen. Each of the first seven points asks for one thing that has
// to hold, so a repair counts for what it repairs; the last one puts the project's hub and notebooks each to work with the
// grader's own half, as in the field, where not everything is brought up to date on one day.
import assert from 'node:assert/strict';
import { openHub as ownHub } from './src/hub/hub.js';
import { openNotebook as ownNotebook } from './src/notebook/notebook.js';
import { runSeed } from './sim/world.js';
import { point } from './kit.js';

const WEEKENDS = Number(process.env.TIDEWELL_WEEKENDS ?? 24);

const load = async () => {
  const [{ openHub }, { openNotebook }] = await Promise.all([import('../src/hub/hub.js'), import('../src/notebook/notebook.js')]);
  return { openHub, openNotebook };
};

// The problems of `WEEKENDS` seeds that `about` names; `parts` gives the programs of the nth weekend.
async function spend(random, parts, about = /^/) {
  const wrong = [];
  for (let nth = 0; nth < WEEKENDS; nth++) {
    const seed = random.int(1000, 2 ** 31), { problems, readings } = await runSeed(seed, parts(nth, problem => wrong.push(`seed ${seed}: ${problem}`)));
    assert.ok(readings > 10);
    wrong.push(...problems.filter(problem => about.test(problem)).map(problem => `seed ${seed}: ${problem}`));
  }
  assert.equal(wrong.length, 0, `${wrong.length} problems, among them\n${wrong.slice(0, 5).join('\n')}`);
}

const weekend = (title, about) => point(title, load, ({ random, ...parts }) => spend(random, () => parts, about));

weekend('[end 1] weekends: every reading recorded is at the hub and in every notebook', /is missing$|comes from nowhere$/);
weekend('[end 2] weekends: every reading stands once on its sheet, a withdrawn one nowhere', /^hub: (sheet|unexpected line) /);
weekend('[end 2, R9] weekends: what was withdrawn is shown nowhere, and nothing else is gone', /was withdrawn but is still shown$|is gone though nobody withdrew it$/);
weekend('[end 3] weekends: whoever changes what they see wins, and sees it at once', /is an old one, |is not taken, |was never entered like this: /);
weekend('[end 4] weekends: hub, notebooks and a new notebook show the same', / disagree on /);
weekend('[end 6] weekends: no change is refused or left behind', / changes were (never sent|refused)$/);

// What the hub shows to people, and a hub that is compared with itself around tidying and restarts.
const shownBy = hub => ({ readings: hub.readings({ withdrawn: true }), sheets: hub.sheets().map(({ well, day }) => [well, day, hub.sheet(well, day)]) });

function watched(openHub, complain) {
  let before = null, inDoubt = false;
  const compare = (when, was, hub) => {
    if (JSON.stringify(was) !== JSON.stringify(shownBy(hub))) complain(`hub: ${when} changed what it shows`);
  };
  return options => {
    const hub = openHub(options);
    // Power that went during a delivery leaves open whether it counts.
    if (before && !inDoubt) compare('a restart', shownBy(before), hub);
    before = hub;
    inDoubt = false;
    return {
      enrol: (...given) => hub.enrol(...given), notebooks: () => hub.notebooks(), status: () => hub.status(),
      readings: given => hub.readings(given), reading: id => hub.reading(id), sheet: (...given) => hub.sheet(...given), sheets: () => hub.sheets(),
      handle(text) {
        inDoubt = true;
        const answer = hub.handle(text);
        inDoubt = false;
        return answer;
      },
      housekeeping() {
        const was = shownBy(hub), result = hub.housekeeping();
        compare('tidying', was, hub);
        return result;
      },
    };
  };
}

point('[end 5] weekends: tidying, rebuilding the index and restarts change nothing the hub shows', load, ({ openHub, openNotebook, random }) =>
  spend(random, (nth, complain) => ({ openHub: watched(openHub, complain), openNotebook }), /^$/));

point('[end 1-6, P1] weekends: the hub serves other notebooks, and the notebooks another hub', load, ({ openHub, openNotebook, random }) =>
  spend(random, nth => (nth % 2 ? { openHub, openNotebook: ownNotebook } : { openHub: ownHub, openNotebook })));
