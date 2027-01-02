// Sheet "Lists": what the formulas look things up in. Steps are [up to, amount].
export const REMOTE_AREAS = [
  ['10100', '10599'], ['20000', '20499'], ['20500', '20999'], ['55300', '55399'], ['59000', '59099'], ['68300',
  '69099'], ['70200', '70399'], ['72500', '73799'], ['99300', '99599'],
];

export const ISLAND_AREAS = [['00000', '00299'], ['18000', '18199'], ['28800', '29099'], ['71400', '71699']];

export const HARBOUR_ORIGINS = [['35000', '35199'], ['37900', '37999'], ['65200', '65399']];

export const COD_STEPS = [[10000, 365], [50000, 640], [200000, 1115], [Infinity, 1890]];

export const COAST_AREAS = [['00000', '00299'], ['52800', '53199'], ['87000', '87299']];

export const DETOUR_AREAS = [['10600', '10899'], ['41800', '42299'], ['92900', '93199']];

export const TRUNK_ORIGINS = [['08500', '09399'], ['12800', '13299'], ['82000', '82199']];

export const HILLS_AREAS = [['00000', '00299'], ['39800', '39899'], ['76600', '76699']];

export const HOLIDAY_DAYS = [
  '2024-01-20', '2024-03-15', '2024-05-06', '2024-05-24', '2024-10-02', '2026-01-07', '2026-01-19',
  '2026-02-11', '2026-05-02', '2026-12-03',
];

export const HOLIDAY_BY_SERVICE = { economy: 760, standard: 460 };

export const BATTERY_BY_ZONE = { I: 360, II: 530, IV: 460, V: 640 };

export const TOWN_AREAS = [['03000', '03099'], ['24100', '25399'], ['25700', '26199'], ['35000', '35199']];

export const BUNDLE_PERCENT = [[25, -2], [45, -5.5], [Infinity, -12]];

export const STRIKE_ORIGINS = [['03000', '03099'], ['34900', '34999'], ['75600', '75899']];
