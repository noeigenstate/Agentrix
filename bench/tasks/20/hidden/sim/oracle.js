// Knows what people did, and from it what every place has to show in the end. It looks only at what the app and the hub
// show to people, never inside them.
import { FIELD_NAMES } from '../src/domain/fields.js';
import { dayOf } from '../src/time/day.js';

const SHOWN = ['well', 'takenAt', 'measure', 'by', ...FIELD_NAMES];

export function createOracle() {
  // Per reading what was recorded and, for each field, every content it was given: true once somebody who had it before
  // them replaced it. Two people who did not know of each other's change leave two contents, and either may win.
  const readings = new Map();
  const problems = [];

  const isReplaced = (reading, field, content) => readings.get(reading.id).contents[field].get(content);

  function checkPlace(place, shown) {
    const byId = new Map(shown.map(reading => [reading.id, reading]));
    for (const [id, known] of readings) {
      const reading = byId.get(id);
      if (!reading) { problems.push(`${place}: reading ${id} is missing`); continue; }
      if (reading.withdrawn !== known.withdrawn) {
        problems.push(`${place}: reading ${id} ${known.withdrawn ? 'was withdrawn but is still shown' : 'is gone though nobody withdrew it'}`);
      }
      for (const field of FIELD_NAMES) {
        const replaced = isReplaced(reading, field, reading[field]);
        if (replaced === undefined) problems.push(`${place}: ${field} of ${id} was never entered like this: ${reading[field]}`);
        else if (replaced) problems.push(`${place}: ${field} of ${id} is an old one, ${reading[field]}`);
      }
    }
    for (const id of byId.keys()) if (!readings.has(id)) problems.push(`${place}: reading ${id} comes from nowhere`);
  }

  function checkAgreement(places) {
    const [first, ...others] = places.map(({ place, readings: shown }) => ({ place, byId: new Map(shown.map(reading => [reading.id, reading])) }));
    for (const { place, byId } of others) {
      for (const [id, reading] of byId) {
        const field = SHOWN.find(name => first.byId.has(id) && first.byId.get(id)[name] !== reading[name]);
        if (field) problems.push(`${place} and ${first.place} disagree on ${field} of ${id}: ${reading[field]}, ${first.byId.get(id)[field]}`);
      }
    }
  }

  function checkSheets(hub) {
    const seen = new Map();
    for (const { well, day } of hub.sheets()) {
      for (const { id } of hub.sheet(well, day)) seen.set(`${well} ${day} ${id}`, (seen.get(`${well} ${day} ${id}`) ?? 0) + 1);
    }
    for (const [id, { well, takenAt, withdrawn }] of readings) {
      const line = `${well} ${dayOf(takenAt)} ${id}`, times = seen.get(line) ?? 0;
      if (times !== (withdrawn ? 0 : 1)) problems.push(`hub: sheet ${well} ${dayOf(takenAt)} has ${id} ${times} times`);
      seen.delete(line);
    }
    for (const line of seen.keys()) problems.push(`hub: unexpected line ${line}`);
  }

  return {
    problems,

    recorded(reading) {
      const contents = Object.fromEntries(FIELD_NAMES.map(field => [field, new Map([[reading[field], false]])]));
      readings.set(reading.id, { well: reading.well, takenAt: reading.takenAt, withdrawn: false, contents });
    },

    // `before` is the reading as the person saw it, `after` as the app showed it right behind the change.
    amended(place, before, changes, after) {
      for (const [field, content] of Object.entries(changes)) {
        const known = readings.get(before.id)?.contents[field];
        if (!known) continue;
        known.set(before[field], true);
        known.set(content, false);
        if (after[field] !== content) problems.push(`${place}: ${field} of ${before.id} is not taken, ${after[field]} is still shown`);
      }
    },

    withdrawn(id) { readings.get(id).withdrawn = true; },

    size: () => readings.size,

    // Everything has come to rest: compares all places with what people did and with each other.
    checkEnd({ hub, apps }) {
      const places = [{ place: 'hub', readings: hub.readings({ withdrawn: true }) },
        ...apps.map(app => ({ place: app.id, readings: app.readings({ withdrawn: true }) }))];
      for (const { place, readings: shown } of places) checkPlace(place, shown);
      checkAgreement(places);
      checkSheets(hub);
      for (const app of apps) {
        const { waiting, refused } = app.status();
        if (waiting) problems.push(`${app.id}: ${waiting} changes were never sent`);
        if (refused) problems.push(`${app.id}: ${refused} changes were refused`);
      }
      return problems;
    },
  };
}
