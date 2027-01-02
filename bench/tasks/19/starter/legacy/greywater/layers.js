// The settings of one consignment: defaults, then its service, then its zone, then its customer card.
import fs from 'node:fs';

export const read = (name) => JSON.parse(fs.readFileSync(new URL('./' + name, import.meta.url), 'utf8'));
const folder = (name, files) => Object.fromEntries(files.map((file) => [file, read(`${name}/${file}.json`)]));

const defaults = read('defaults.json');
const services = folder('services', ['economy', 'standard', 'express', 'freight']);
const zones = folder('zones', ['core', 'belt', 'rim', 'far']);
const cards = folder('cards', ['bronze', 'silver', 'gold']);

// Lists and plain values are replaced, objects are laid over each other.
function over(lower, upper) {
  if (upper === undefined) return lower;
  const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (!isObject(lower) || !isObject(upper)) return upper;
  const result = { ...lower };
  for (const [key, value] of Object.entries(upper)) result[key] = over(lower[key], value);
  return result;
}

export const settingsFor = (c) => [services[c.service], zones[c.zone], cards[c.card]].reduce((all, layer) => over(all, layer), defaults);
settingsFor.services = Object.keys(services);

const lies = (c, list) => Object.keys(list).some((range) => c.to >= range.slice(0, 5) && c.to <= range.slice(6));
settingsFor.zoneOf = (c) => {
  const names = Object.keys(zones);
  return names.find((name) => lies(c, zones[name].towns)) ?? names.find((name) => lies(c, zones[name].districts)) ?? 'far';
};
