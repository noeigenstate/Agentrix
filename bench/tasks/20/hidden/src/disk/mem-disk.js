// A disk in memory for tests and the simulator. What a power cut leaves behind is what a real disk would leave: a
// replaced file is the old one or the new one, an appended text may have been written in part.
import { TidewellError, invalid } from '../errors.js';

export function createMemDisk(initial = {}) {
  const files = new Map(Object.entries(initial));
  let current = null, cut = null;

  // Counts a write down to a planned power cut; true when this write is the one that is hit.
  function hit() {
    if (!cut) return false;
    cut.writes -= 1;
    return cut.writes < 0;
  }

  function open() {
    const handle = { dead: false };
    const alive = () => { if (handle.dead) throw new TidewellError('POWER_CUT'); };
    const die = () => {
      handle.dead = true;
      cut = null;
      throw new TidewellError('POWER_CUT');
    };
    const change = (whole, part) => {
      alive();
      if (!hit()) return whole();
      part(cut.fraction);
      return die();
    };
    return Object.assign(handle, {
      read: name => { alive(); return files.get(name) ?? null; },
      list: prefix => { alive(); return [...files.keys()].filter(name => name.startsWith(prefix)).sort(); },
      write: (name, text) => change(
        () => { files.set(name, text); },
        fraction => { if (fraction >= 0.5) files.set(name, text); }),
      append: (name, text) => change(
        () => { files.set(name, (files.get(name) ?? '') + text); },
        fraction => { files.set(name, (files.get(name) ?? '') + text.slice(0, Math.floor(text.length * fraction))); }),
      remove: name => change(
        () => { files.delete(name); },
        fraction => { if (fraction >= 0.5) files.delete(name); }),
    });
  }

  return {
    files,
    // Starts the device: gives a working handle and makes the one before it useless, as a restart does.
    attach() {
      if (current) current.dead = true;
      current = open();
      return current;
    },
    // Power off between two writes.
    detach() {
      if (current) current.dead = true;
      current = null;
      cut = null;
    },
    // Power off in the middle of a write: `writes` more succeed, the next one gets `fraction` of its way.
    cutAfter(writes, fraction = 0) {
      if (!Number.isInteger(writes) || writes < 0 || !(fraction >= 0 && fraction <= 1)) throw invalid('not a power cut');
      cut = { writes, fraction };
    },
    cancelCut() { cut = null; },
  };
}
