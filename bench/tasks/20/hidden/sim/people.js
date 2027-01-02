// What the people with the tablets do: visit wells, correct readings, withdraw some. Every content is used once in a run,
// so that the oracle can tell where it came from.
import { listWells } from '../src/domain/wells.js';

const MEASURES = ['level', 'salinity', 'temperature', 'purge'];
const REMARKS = ['pump ran dry after a minute', 'Grundwasser trüb, zweite Probe genommen', 'seal replaced, lid was open',
  'water smells of sulphur', '海水倒灌，井口有沙', 'logger reads 4 cm low', 'gate locked, came back at dusk', 'strong swell, waited for a lull',
  'Messband verdreht, neu abgelesen', 'two dogs, no time for a photo', 'sample bottle 3 broken', 'niveau très bas, à vérifier'];

export function createPeople({ random, oracle, now }) {
  const wells = listWells().map(({ id }) => id);
  let serial = 0;
  // A change during which power went: whether it was kept shows only after the start.
  const doubts = new Map();

  const newValue = () => { serial += 1; return Number((random.int(1, 40) + serial / 1000).toFixed(3)); };
  function newNote() {
    serial += 1;
    const remarks = Array.from({ length: random.int(1, 4) }, () => random.pick(REMARKS));
    return `${remarks.join('; ')} #${serial}`;
  }

  function change(tablet, doubt, action) {
    if (!tablet.app()) return;
    doubts.set(tablet.id, doubt);
    if (tablet.use(action)) doubts.delete(tablet.id);
  }

  function record(tablet, input) {
    change(tablet, app => {
      const reading = app.readings({ withdrawn: true }).find(({ value }) => value === input.value);
      if (reading) oracle.recorded(reading);
    }, app => { oracle.recorded(app.reading(app.record(input))); });
  }

  function amend(tablet, before, changes) {
    change(tablet, app => {
      const after = app.reading(before.id);
      if (Object.entries(changes).every(([field, content]) => after[field] === content)) oracle.amended(tablet.id, before, changes, after);
    }, app => {
      app.amend(before.id, changes);
      oracle.amended(tablet.id, before, changes, app.reading(before.id));
    });
  }

  const newChanges = () => {
    const kind = random.int(1, 5);
    return { ...(kind !== 2 && { value: newValue() }), ...((kind === 2 || kind === 3) && { note: newNote() }) };
  };

  return {
    // To be called whenever a tablet has started.
    settleDoubt(tablet) {
      const doubt = doubts.get(tablet.id);
      doubts.delete(tablet.id);
      if (doubt) doubt(tablet.app());
    },

    visit(tablet) {
      const well = random.pick(wells), count = random.int(2, 6);
      let visit = null;
      if (!tablet.use(app => { visit = app.startVisit(well); })) return;
      for (let nth = 0; nth < count; nth++) {
        record(tablet, { well, visit, measure: random.pick(MEASURES), value: newValue(), takenAt: now() - (count - nth) * 60_000,
          ...(random.chance(0.6) && { note: newNote() }) });
      }
    },

    // Corrects some reading this tablet knows, or the one asked for.
    correct(tablet, wanted) {
      const known = tablet.app()?.readings() ?? [];
      const before = wanted ? known.find(({ id }) => id === wanted) : known.length ? random.pick(known) : null;
      if (before) amend(tablet, before, newChanges());
    },

    withdraw(tablet) {
      const known = tablet.app()?.readings() ?? [];
      if (!known.length) return;
      const { id } = random.pick(known);
      change(tablet, app => { if (app.reading(id).withdrawn) oracle.withdrawn(id); },
        app => { app.withdraw(id); oracle.withdrawn(id); });
    },

    pickReading: tablet => random.pick(tablet.app()?.readings() ?? [null])?.id ?? null,
  };
}
