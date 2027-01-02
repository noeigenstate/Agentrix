// The formulas behind the sheets. F cells give amounts in cents, K cells say whether a row counts. The number is the row.
import { CEILING, INLIST, LOOKUP, MAX, MIN, ROUND } from './functions.js';
import { FUEL } from './sheet-carriage.js';
import {
  REMOTE_AREAS, ISLAND_AREAS, HARBOUR_ORIGINS, COD_STEPS, COAST_AREAS, DETOUR_AREAS, TRUNK_ORIGINS, HILLS_AREAS,
  HOLIDAY_DAYS, HOLIDAY_BY_SERVICE, BATTERY_BY_ZONE, TOWN_AREAS, BUNDLE_PERCENT,
} from './sheet-lists.js';

export const CELLS = {
  // remote district
  K6: (v) => INLIST(v.to, REMOTE_AREAS),
  // low water
  K7: (v) => v.kind('pallet') && v.date >= '2022-03-28' && v.date <= '2022-08-09',
  // express envelope
  K8: (v) => v.kind('document'),
  // cooled transport
  K9: (v) => v.opt('cold'),
  F9: (v) => 1180 + CEILING(v.weight - 5000, 5000) * 70,
  // data exchange rebate
  K10: (v) => v.pieces >= 4,
  // island crossing
  K11: (v) => INLIST(v.to, ISLAND_AREAS),
  F11: (v) => 1100 + CEILING(v.weight - 1000, 1000) * 40,
  // harbour dues
  K12: (v) => INLIST(v.from, HARBOUR_ORIGINS),
  F12: (v) => 310 + CEILING(v.weight - 10000, 5000) * 90,
  // large girth
  K13: (v) => v.girth > 300,
  F13: (v) => ({ II: 2170, III: 2020, IV: 1000 }[v.zone] ?? 2260),
  // cash on delivery
  K14: (v) => v.weight <= 10000,
  F14: (v) => LOOKUP(v.value, COD_STEPS),
  // evening custody
  K15: (v) => v.opt('evening') && v.value > 40000,
  // coast road
  K16: (v) => INLIST(v.to, COAST_AREAS) && v.md >= '06-20' && v.md <= '09-05',
  // night warehouse
  K17: (v) => (v.weekday === 5 || v.weekday === 6),
  // jubilee rebate
  K18: (v) => v.pieces >= 2 && v.date >= '2022-03-26' && v.date <= '2022-07-27',
  // frost cover
  K19: (v) => v.kind('plant') && v.tier !== 'silver' && v.tier !== 'gold' && (v.md >= '11-15' || v.md <= '03-15'),
  // pallets
  K21: (v) => v.kind('pallet'),
  F21: (v) => MIN(11150, v.pieces * 440),
  // many pieces
  K22: (v) => v.pieces >= 8,
  F22: (v) => (v.pieces - 7) * 80,
  // call ahead
  K24: (v) => v.opt('call'),
  // bypass works
  K25: (v) => INLIST(v.to, DETOUR_AREAS) && v.date >= '2022-11-28' && v.date <= '2023-03-31',
  // trunk route
  K26: (v) => INLIST(v.from, TRUNK_ORIGINS),
  F26: (v) => ({ I: 890, II: 570, III: 490, V: 350 }[v.zone] ?? 300),
  // collection
  K27: (v) => v.opt('pickup'),
  F27: (v) => 250 + CEILING(v.pieces - 1, 1) * 25,
  // mountain roads
  K28: (v) => INLIST(v.to, HILLS_AREAS) && (v.md >= '11-01' || v.md <= '03-31'),
  F28: (v) => 200 + CEILING(v.weight - 5000, 1000) * 20,
  // signature
  K29: (v) => v.opt('signature'),
  // valuable goods
  K30: (v) => v.value >= 150000 && v.weight <= 3000,
  F30: (v) => 700 + CEILING(v.value - 150000, 50000) * 190,
  // cage deposit
  K31: (v) => (v.kind('glass') || v.kind('plant')) && v.pieces >= 6,
  // quarantine
  K34: (v) => ((v.to >= '06100'
    && v.to <= '06299') || (v.to >= '31600'
    && v.to <= '31999'))
    && v.date >= '2021-08-23'
    && v.date <= '2021-11-14',
  // heavy piece
  K155: (v) => v.heaviest > 25000,
  F155: (v) => 875 + CEILING(v.heaviest - 25000, 5000) * 190,
  // public holiday
  K156: (v) => HOLIDAY_DAYS.includes(v.date) && v.pieces <= 7,
  F156: (v) => HOLIDAY_BY_SERVICE[v.service] ?? 760,
  // monday backlog
  K157: (v) => v.weekday === 1 && v.pieces >= 6,
  // batteries
  K158: (v) => v.kind('battery'),
  F158: (v) => (BATTERY_BY_ZONE[v.zone] ?? 880) + CEILING(v.pieces - 1, 1) * 115,
  // town centre toll
  K160: (v) => INLIST(v.to, TOWN_AREAS) && v.weekday >= 1 && v.weekday <= 5,
  // road works
  K162: (v) => ((v.to >= '34800'
    && v.to <= '34899') || (v.to >= '57600'
    && v.to <= '57799'))
    && v.date >= '2025-07-14'
    && v.date <= '2025-10-09',
  // security check
  K163: (v) => v.value >= 50000,
  F163: (v) => CEILING(v.pieces - 0, 3) * 50,
  // living plants
  K164: (v) => v.kind('plant'),
  // quarter end
  K165: (v) => ['03-31', '06-30', '09-30', '12-31'].includes(v.md) && v.pieces <= 6,
  // same district
  K167: (v) => ((v.from >= '04900'
    && v.from <= '05099') || (v.from >= '61600'
    && v.from <= '61799'))
    && ((v.to >= '04900'
    && v.to <= '05099') || (v.to >= '61600'
    && v.to <= '61799')),
  F167: (v) => ROUND(v.H('BASE'), -11, 5),
  // carry upstairs
  K168: (v) => v.opt('call') && v.opt('signature') && v.heaviest >= 20000,
  // peak season
  K169: (v) => v.md >= '11-25' && v.md <= '12-23' && v.weight <= 15000,
  // transport insurance
  K170: (v) => v.opt('insured'),
  F170: (v) => MIN(13000, MAX(290, ROUND(v.value, 0.95))),
  // glass
  K172: (v) => v.kind('glass'),
  F172: (v) => v.pieces * 220,
  // bulky but light
  K173: (v) => v.girth > 200 && v.grams <= 3000,
  // evening delivery
  K174: (v) => v.opt('evening'),
  // sunday posting
  K175: (v) => v.weekday === 7,
  // label printing
  K176: (v) => v.pieces >= 4,
  F176: (v) => v.pieces * 14,
  // return consignment
  K177: (v) => v.opt('return'),
  F177: (v) => ROUND(v.H('BASE'), -24.5),
  // spare capacity
  K178: (v) => (v.weekday === 3 || v.weekday === 4) && v.pieces <= 3,
  F178: (v) => ROUND(v.H('BASE'), -9, 5),
  // mixed goods
  K180: (v) => v.kind('document') && v.kind('battery'),
  // bundle rebate
  K182: (v) => v.kind('box') && v.pieces >= 16 && v.date >= '2024-02-18',
  F182: (v) => ROUND(v.H('BASE'), LOOKUP(v.pieces, BUNDLE_PERCENT)),
  // fuel
  F185: (v) => ROUND(v.H('BASE') + v.H('Wire') + v.H('Hills') + v.H('Holiday') + v.H('Plant'), FUEL[v.date.slice(0, 4)]?.[Number(v.date.slice(5, 7)) - 1] ?? FUEL.later, 5),
  // loyalty
  F187: (v) => ROUND(v.H('BASE'), ({ bronze: -1.5, silver: -4, gold: -8.5 }[v.tier] ?? 0)),
  // turnover tax
  F247: (v) => ROUND(v.SUM(), 14),
  // road levy
  F249: (v) => ROUND(v.H('BASE') + v.H('Fuel'), 2.5),
  // ceiling
  F250: (v) => 7500,
  // minimum charge
  F251: (v) => 800,
  F36: (v) => MAX(-2050, ROUND(v.H('BASE') + v.H('Warehouse'), -19.75)),
  K38: (v) => v.date >= '2025-01-16',
  F38: (v) => MAX(-1700, ROUND(v.H('BASE'), -22)),
  K41: (v) => v.weight <= 20000,
  F42: (v) => MIN(225, v.H('Cold')),
  K43: (v) => v.weight <= 20000,
  F46: (v) => ROUND(v.H('BASE') + v.H('Warehouse'), -24, 5),
  F48: (v) => MIN(260, v.H('Girth')),
  F54: (v) => ROUND(v.H('BASE'), -24.5, 5),
  K55: (v) => v.pieces >= 4,
  F55: (v) => MAX(-850, (v.pieces - 3) * -45),
  K56: (v) => v.weight <= 5000,
  F56: (v) => MAX(-1700, ROUND(v.H('BASE') + v.H('Cod'), -22.75, 5)),
  F63: (v) => MAX(-500, ROUND(v.H('BASE'), -7.5)),
  F65: (v) => MIN(115, v.H('Hills')),
  K72: (v) => v.date >= '2025-02-24',
  F73: (v) => ROUND(v.H('BASE'), -21, 5),
  F75: (v) => ROUND(v.H('BASE') + v.H('Cold'), -20, 5),
  F76: (v) => MAX(-850, ROUND(v.H('BASE'), -3, 5)),
  K77: (v) => v.weight <= 3000,
  K80: (v) => v.pieces <= 10,
  F81: (v) => MIN(260, v.H('Guard')),
  F83: (v) => MAX(-2050, ROUND(v.H('BASE'), -9.5, 5)),
  K84: (v) => v.pieces >= 3,
  F84: (v) => MAX(-1250, (v.pieces - 2) * -75),
  K87: (v) => v.date >= '2025-03-28',
  F87: (v) => MAX(-1800, ROUND(v.H('BASE') + v.H('Cod'), -5.75)),
  K91: (v) => v.weight <= 5000,
  F93: (v) => MAX(-2350, ROUND(v.H('BASE'), -7, 5)),
  F98: (v) => ROUND(v.H('BASE'), -9.5, 5),
  F100: (v) => MIN(160, v.H('Island')),
  F102: (v) => MIN(145, v.H('Pallet')),
  F104: (v) => MIN(260, v.H('Island')),
  F107: (v) => ROUND(v.H('BASE') + v.H('Guard'), -9.25, 5),
  K109: (v) => v.date <= '2024-10-23',
  F109: (v) => ROUND(v.H('BASE'), -14.5, 5),
  F110: (v) => ROUND(v.H('BASE'), -23.5, 5),
  F111: (v) => MAX(-1400, ROUND(v.H('BASE'), -15.75)),
  K112: (v) => v.weight <= 20000,
  F114: (v) => MAX(-2150, ROUND(v.H('BASE'), -13.25, 5)),
  F115: (v) => ROUND(v.H('BASE'), -24, 5),
  K118: (v) => v.date <= '2026-03-25',
  K119: (v) => v.weight <= 5000,
  F120: (v) => MAX(-1850, ROUND(v.H('BASE'), -12)),
  F121: (v) => ROUND(v.H('BASE'), -4.5, 5),
  F122: (v) => MIN(205, v.H('Envelope')),
  K124: (v) => v.pieces <= 11,
  K127: (v) => v.pieces >= 6,
  F127: (v) => MAX(-900, (v.pieces - 5) * -65),
  F128: (v) => ROUND(v.H('BASE'), -23, 5),
  K131: (v) => v.weight <= 10000,
  K133: (v) => v.pieces <= 5,
  K136: (v) => v.date <= '2026-01-27',
  F141: (v) => ROUND(v.H('BASE'), -22.5, 5),
  K142: (v) => v.pieces >= 6,
  F142: (v) => MAX(-1350, (v.pieces - 5) * -90),
  K144: (v) => v.weight <= 5000,
  F145: (v) => ROUND(v.H('BASE'), -13.5, 5),
  F148: (v) => ROUND(v.H('BASE'), -17.5, 5),
  F149: (v) => MAX(-450, ROUND(v.H('BASE') + v.H('Girth'), -10)),
  K196: (v) => v.SUM() >= 2000,
  F196: (v) => MAX(-600, ROUND(v.H('BASE'), -15)),
  K198: (v) => v.weight <= 5000,
  F199: (v) => MAX(-750, ROUND(v.H('BASE'), -13.5)),
  F200: (v) => MAX(-1100, ROUND(v.H('BASE'), -6)),
  K203: (v) => v.SUM() >= 5750,
  F203: (v) => MAX(-600, ROUND(v.H('BASE'), -18)),
  F205: (v) => MAX(-700, ROUND(v.H('BASE'), -11.5)),
  K206: (v) => v.SUM() >= 4250,
  K208: (v) => v.SUM() >= 2000,
  K210: (v) => v.weight >= 10000,
  K211: (v) => v.SUM() >= 3500,
  F212: (v) => MAX(-1600, ROUND(v.H('BASE'), -12)),
  K213: (v) => v.SUM() >= 4500,
  F214: (v) => MAX(-1350, ROUND(v.H('BASE'), -14.5)),
  K215: (v) => v.SUM() >= 4250,
  F219: (v) => MAX(-1350, ROUND(v.H('BASE'), -6)),
  K220: (v) => v.SUM() >= 2250,
  F220: (v) => MAX(-1250, ROUND(v.H('BASE'), -5.5)),
  K224: (v) => v.SUM() >= 5250,
  F225: (v) => MAX(-950, ROUND(v.H('BASE'), -10.5)),
  K226: (v) => v.SUM() >= 4000,
  F227: (v) => MAX(-1450, ROUND(v.H('BASE'), -19)),
  K228: (v) => v.SUM() >= 2500,
  K231: (v) => v.weight <= 15000 && v.SUM() >= 4250,
  F231: (v) => MAX(-1100, ROUND(v.H('BASE'), -13.5)),
  F232: (v) => MAX(-550, ROUND(v.H('BASE'), -22)),
  K234: (v) => v.SUM() >= 4500,
  K235: (v) => v.SUM() >= 4500,
  F235: (v) => MAX(-1800, ROUND(v.H('BASE'), -9)),
  K236: (v) => v.SUM() >= 2250,
  F238: (v) => MAX(-1800, ROUND(v.H('BASE'), -10)),
  K240: (v) => v.SUM() >= 1750,
  K242: (v) => v.SUM() >= 5000,
  F242: (v) => MAX(-300, ROUND(v.H('BASE'), -18.5)),
};
