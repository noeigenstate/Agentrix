// The loss report. A place is a byte position in parse and a path such as `blocks[2].rows[0][1]` in write.
const FIELDS = ['title', 'author', 'created', 'blocks', 'role', 'name', 'modified', 'columns', 'rows', 'runs'];

const stepsOf = (path) => path.match(/\w+/g).map((step) => (/^\d/.test(step) ? Number(step) : FIELDS.indexOf(step)));

function comparePaths(left, right) {
  const a = stepsOf(left);
  const b = stepsOf(right);
  const at = a.findIndex((step, index) => step !== b[index]);
  if (at < 0) return a.length - b.length;
  return at < b.length ? a[at] - b[at] : 1;
}

export function createLosses() {
  const codes = new Map();
  return {
    dropped(place) {
      codes.set(place, 'DROPPED');
    },
    changed(place) {
      if (!codes.has(place)) codes.set(place, 'CHANGED');
    },
    // In the order of the file or the document, each place once.
    list() {
      const places = [...codes.keys()];
      const byPath = typeof places[0] === 'string';
      places.sort(byPath ? comparePaths : (a, b) => a - b);
      return places.map((place) => ({ code: codes.get(place), offset: byPath ? null : place, path: byPath ? place : null }));
    },
  };
}
