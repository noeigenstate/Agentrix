// The wells of the network. A well is never removed: old sheets go on naming it.
import { TidewellError, invalid } from '../errors.js';

const WELL_ID = /^W-\d{2}$/;

const WELLS = [
  ['W-01', 'Harbour wall', 'north', 12],
  ['W-02', 'Old lighthouse', 'north', 18],
  ['W-03', 'Salt marsh', 'north', 7],
  ['W-04', 'Ferry ramp', 'north', 14],
  ['W-05', 'Dune ridge', 'north', 22],
  ['W-06', 'Pump house', 'middle', 30],
  ['W-07', 'Dike gate', 'middle', 9],
  ['W-08', 'School yard', 'middle', 16],
  ['W-09', 'Cannery', 'middle', 11],
  ['W-10', 'Canal bridge', 'middle', 13],
  ['W-11', 'South spit', 'south', 6],
  ['W-12', 'Campground', 'south', 19],
  ['W-13', 'Oyster beds', 'south', 5],
  ['W-14', 'Wind farm', 'south', 27],
  ['W-15', 'River mouth', 'south', 8],
].map(([id, name, stretch, depth]) => Object.freeze({ id, name, stretch, depth }));

const BY_ID = new Map(WELLS.map(well => [well.id, well]));

export const listWells = stretch => WELLS.filter(well => stretch === undefined || well.stretch === stretch);

export const isWellId = value => typeof value === 'string' && WELL_ID.test(value);

export function requireWell(id) {
  if (!isWellId(id)) throw invalid(`not a well id: ${id}`);
  const well = BY_ID.get(id);
  if (!well) throw new TidewellError('NOT_FOUND', `no well ${id}`);
  return well;
}
