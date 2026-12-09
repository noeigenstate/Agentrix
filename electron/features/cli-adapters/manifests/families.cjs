// Which model family an author belongs to, for generic code that must tell two authors apart and may not name a CLI.
// It loads only the carried manifest projection, so the memory writer takes it into its worker thread and the dispatch helper.
const manifests = require('./worker.cjs');

// A model nobody reported names no family by itself.
const reported = model => typeof model === 'string' && model !== '' && model !== 'unreported' && model !== 'unknown';

// A model's family is the CLI whose manifest names it once its prefix is stripped. The last manifest matches every model,
// so a model only it matches counts as the agent that ran it. Null when neither is known.
function familyOf(agent, model) {
  const specific = manifests.slice(0, -1);
  if (reported(model)) {
    const name = model.toLowerCase(), prefix = specific.map(({ models }) => models.prefix).find(lead => lead && name.startsWith(lead));
    const named = specific.find(({ models }) => models.match.test(prefix ? name.slice(prefix.length) : name));
    if (named) return named.id;
  }
  return manifests.some(({ id }) => id === agent) ? agent : null;
}

// True only when the family of each author ({ agent, model }) is known and the two differ: an author the program cannot
// place in a family is never taken for an independent one.
function differentFamilies(first, second) {
  const one = familyOf(first?.agent, first?.model), other = familyOf(second?.agent, second?.model);
  return one !== null && other !== null && one !== other;
}

module.exports = { differentFamilies };
