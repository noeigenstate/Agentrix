// Gives out a notebook's stamps. Tablet clocks are wrong by hours and get corrected backwards, so the clock on the wall
// only ever pushes the stamps on; it never pulls them back.
import { MAX_COUNT, formatStamp, parseStamp } from './stamps.js';

export function createStampClock({ node, now }) {
  let wall = 0, count = 0;

  return {
    // Takes note of a stamp met anywhere: from the own files at start, from another notebook in a page.
    observe(stamp) {
      const seen = parseStamp(stamp);
      if (seen.wall > wall || (seen.wall === wall && seen.count > count)) ({ wall, count } = seen);
    },

    // The stamp of the next own change.
    next() {
      const time = now();
      if (time > wall) {
        wall = time;
        count = 0;
      } else if (count === MAX_COUNT) {
        wall += 1;
        count = 0;
      } else {
        count += 1;
      }
      return formatStamp({ wall, count, node });
    },

    // How far the stamps run ahead of the clock on the wall, for the status line.
    ahead: () => Math.max(0, wall - now()),
  };
}
