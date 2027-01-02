// Saver. The oldest of the three programmes.
import { at, begun, carriage, dearestOf, facts, graded, inside, lot, percent, put, total } from './common.js';
import { zoneOf } from './zones.js';

const RATES_2023 = [
  // up to    1     2     3     4     5
  [  2000,  370,  410,  505,  570,  620],
  [  4000,  430,  445,  575,  655,  685],
  [ 10000,  505,  555,  655,  765,  785],
  [ 20000,  590,  670,  705,  885,  875],
  [ 30000,  630,  780,  765,  945,  990],
  [ +2000,   35,   25,   50,   55,   35],
];

const RATES = [
  // up to    1     2     3     4     5
  [  2000,  400,  440,  545,  615,  665],
  [  4000,  465,  480,  620,  705,  735],
  [ 10000,  545,  595,  705,  825,  845],
  [ 20000,  635,  720,  760,  950,  940],
  [ 30000,  680,  840,  820, 1015, 1065],
  [ +2000,   35,   25,   55,   60,   40],
];

const DETOUR_AREAS = [['08300', '08799'], ['26200', '26399'], ['36000', '36199']];

const HARBOUR_ORIGINS = [['42100', '43399'], ['83700', '84099'], ['88700', '89299'], ['95900', '96199']];

const ISLAND_AREAS = [['15200', '15299'], ['20800', '21299'], ['70800', '71199'], ['94400', '94499']];

const QUARANTINE_AREAS = [['02100', '03099'], ['26100', '26199'], ['93600', '93799'], ['95200', '95499']];

const REMOTE_AREAS = [
  ['22900', '23099'], ['31800', '31999'], ['35800', '35999'], ['41000', '41299'], ['47100', '47199'],
  ['62400', '63499'], ['69300', '70299'], ['94500', '94599'],
];

const COAST_AREAS = [['27400', '28399'], ['34900', '35799'], ['72400', '73999'], ['94600', '94999']];

const TRUNK_ORIGINS = [['36000', '36199'], ['42100', '43399'], ['68800', '69299'], ['93100', '93599']];

const WORKS_AREAS = [['07300', '07399'], ['24600', '25099'], ['64300', '66899']];

const LENGTH_STEPS = [[140, 550], [180, 1025], [210, 1675], [Infinity, 1825]];

const HOLIDAY_DAYS = [
  '2024-02-22', '2024-03-17', '2024-11-13', '2025-01-15', '2025-04-21', '2026-02-14', '2026-08-16',
];

const TOWN_AREAS = [
  ['26100', '26199'], ['40900', '40999'], ['46700', '47099'], ['59000', '59699'], ['90400', '91499'],
  ['93100', '93599'],
];

const COD_STEPS = [[5000, 465], [25000, 690], [100000, 1290], [500000, 1515], [Infinity, 1765]];

const BUNDLE_PERCENT = [[21, -3], [41, -6.5], [Infinity, -10]];

const FUEL_PERCENT = [
  ['2024-03-01', 9.5], ['2024-04-08', 8.75], ['2024-06-06', 10.25], ['2024-07-21', 10.25],
  ['2024-10-03', 11.5], ['2024-11-17', 12.25], ['2024-12-15', 10.5], ['2025-02-01', 8.75],
  ['2025-04-08', 8.75], ['2025-05-05', 9.75], ['2025-06-16', 10.5], ['2025-08-16', 11.75],
  ['2025-09-24', 11.75], ['2025-11-03', 12.75], ['2026-01-07', 14], ['2026-03-05', 15.5],
  ['2026-04-22', 15.25], ['2026-05-24', 16.75], ['2026-07-24', 16.25], ['2026-10-02', 15],
  ['2026-11-14', 15.75], ['9999-12-31', 14.25],
];

const LOYALTY_BY_TIER = { bronze: -1, silver: -4.5, gold: -7 };

const BATTERY_ISLAND_AREAS = [['15000', '15199'], ['30000', '30299'], ['93100', '93599']];

function zoneFor(o, f) {
  const { kinds } = f;
  // Flower show in Leighbourne. The whole town was closed for the flower show.
  if (o.to >= '72400' && o.to <= '73999' && o.date >= '2026-06-16' && o.date <= '2026-06-19'
    && kinds.includes('plant')) {
    return '5';
  }
  // Thornham to Coldfield. Never touches the hub.
  if (o.from >= '01200' && o.from <= '01399' && o.to >= '32000' && o.to <= '32699') {
    return '1';
  }
  // Brentminster to Heathshaw. Never touches the hub.
  if (o.from >= '09600' && o.from <= '09799' && o.to >= '62400' && o.to <= '63499') {
    return '2';
  }
  // Netherminster to Linmouth. Never touches the hub.
  if (o.from >= '81600' && o.from <= '81899' && o.to >= '18500' && o.to <= '18799') {
    return '4';
  }
  return zoneOf(o.to);
}

function weigh(o, f) {
  const { parcels } = f;
  return Math.max(2000, lot(parcels, null, 2000));
}

function refusal(o, f) {
  const { zone, day, weekday, pieces, heaviest, longest, options, kinds } = f;
  // Nobody at the gate.
  if (((o.from >= '24600' && o.from <= '25099') || (o.from >= '30300' && o.from <= '31799'))
    && o.date >= '2024-07-12' && o.date <= '2024-07-21') {
    return 'strike';
  }
  // Cash on delivery went wrong too often with strangers.
  if (o.payment === 'cod' && o.channel === 'api' && o.tier === 'none') {
    return 'cod-desk';
  }
  // Anything longer went under the belt, not over it.
  if (kinds.includes('tube') && longest >= 280) {
    return 'tube-length';
  }
  // The night shift is off on Fridays.
  if (options.includes('cold') && [5, 6].includes(weekday)) {
    return 'cold-weekend';
  }
  // Broken twice, paid twice.
  if (kinds.includes('glass') && !options.includes('fragile') && pieces >= 7) {
    return 'glass-post';
  }
  // Too early in the week for a Saturday.
  if (options.includes('saturday') && weekday !== 4 && weekday !== 5) {
    return 'no-saturday';
  }
  // The nursery stopped asking.
  if (kinds.includes('plant') && day <= '01-31' && zone !== '3') {
    return 'plant-frost';
  }
  // Not allowed on the crossing.
  if (kinds.includes('battery') && inside(o.to, BATTERY_ISLAND_AREAS)) {
    return 'battery-island';
  }
  // One person, one parcel, one limit.
  if (o.payment === 'cod' && o.value >= 800000) {
    return 'cod-limit';
  }
  // Who would pay whom?
  if (options.includes('return') && o.payment === 'cod') {
    return 'return-cod';
  }
  // Road under water.
  if (o.to >= '06600' && o.to <= '07099' && o.date >= '2024-11-30' && o.date <= '2024-12-19') {
    return 'flood';
  }
  // Back injuries, three in one year.
  if (heaviest > 70000 && !kinds.includes('pallet')) {
    return 'too-heavy';
  }
  // Nothing of the kind for Crabtree Textiles. Until the damage claim is settled.
  if (o.customer === 'K3568' && kinds.includes('tyre') && o.payment === 'account') {
    return 'on-hold';
  }
  return '';
}

function charges(o, f) {
  const { zone, weight, day, weekday, pieces, grams, heaviest, longest, girth, options, kinds } = f;
  const bill = { BASE: carriage(o.date <= '2023-12-31' ? RATES_2023 : RATES, zone, weight) };

  // handling
  // Bypass works. Everything went through the village.
  if (inside(o.to, DETOUR_AREAS) && o.date >= '2022-09-11' && o.date <= '2022-12-29') {
    put(bill, 'DETOUR', 380);
  }
  // Value declaration. Above this the office fills in a form. In the price list since 2021.
  if (o.value > 75000 && o.payment !== 'account') {
    put(bill, 'PAPERWORK', 290);
  }
  // Harbour dues. The drivers lose an hour at the barrier. Half as much until 2023.
  if (inside(o.from, HARBOUR_ORIGINS) && o.channel !== 'api') {
    put(bill, 'HARBOUR', 130 + begun(pieces - 1, 1) * 45);
  }
  // Invoice fee. Collecting the money costs more than posting the bill.
  if (o.payment === 'account' && o.tier === 'none') {
    put(bill, 'CREDIT', 100);
  }
  // Island crossing. The ferry company bills us by weight.
  if (inside(o.to, ISLAND_AREAS) && o.tier === 'none') {
    put(bill, 'ISLAND', 950 + begun(weight - 5000, 1000) * 120);
  }
  // Quarantine. The vet had to sign each list.
  if (inside(o.to, QUARANTINE_AREAS) && o.date >= '2022-03-23' && o.date <= '2022-04-25') {
    put(bill, 'QUARANTINE', 270);
  }
  // Remote district. Nobody else drives there, they say. Mossham wanted more, head office wanted less.
  if (inside(o.to, REMOTE_AREAS)) {
    put(bill, 'REMOTE', 220 + begun(pieces - 1, 1) * 95);
  }
  // Coast road. Caravans.
  if (inside(o.to, COAST_AREAS) && day >= '06-20' && day <= '08-31') {
    put(bill, 'COAST', 180 + begun(weight - 5000, 1000) * 60);
  }
  // Large girth. The cage takes one of these instead of nine boxes. Shackleton asked, nobody objected.
  if (girth >= 260 && !['silver', 'gold'].includes(o.tier)) {
    put(bill, 'GIRTH', 2520);
  }
  // Trunk route. The long night line.
  if (inside(o.from, TRUNK_ORIGINS) && zone === '5' && o.channel === 'desk') {
    put(bill, 'TRUNK', Math.max(250, percent(bill.BASE, 6.5)));
  }
  // Low water. Two crossings for one lorry.
  if (zone === '5' && kinds.includes('pallet') && o.date >= '2022-06-04' && o.date <= '2022-06-24') {
    put(bill, 'DROUGHT', 200);
  }
  // Road works. Temporary lights at both ends. Ticket 3247.
  if (inside(o.to, WORKS_AREAS) && o.date >= '2024-11-05' && o.date <= '2025-02-14' && o.tier === 'none') {
    put(bill, 'WORKS', 350);
  }
  // Over length. Skis, curtain rails, and once a flagpole. Dates from before Hobness was ours.
  if (longest >= 100 && o.payment === 'account') {
    put(bill, 'LENGTH', graded(longest, LENGTH_STEPS));
  }
  // Single document. Goes along in the bag of the driver. Went wrong twice in 2015, so do not simplify.
  if (kinds.includes('document') && pieces <= 1 && grams <= 500 && zone !== '3') {
    put(bill, 'PAPERS', -155);
  }
  // Return consignment. Same box, same label, other direction. Checked with Oakstoke after the complaints of
  // 2022.
  if (options.includes('return')) {
    put(bill, 'RETURN', percent(bill.BASE, -17.5, 1));
  }
  // Fairclough Cycles: weekly run to Wymouth. Same van, same day, same door since the start.
  if (o.customer === 'K6843' && o.to === '01490' && weekday === 2) {
    bill.BASE = 650;
  }

  // and further
  // Call ahead. If nobody answers it costs the same. In the price list since 2015.
  if (options.includes('call')) {
    put(bill, 'CALL', 220);
  }
  // Spare capacity. Fills the vans on quiet days.
  if ((weekday === 2 || weekday === 3) && pieces <= 3) {
    put(bill, 'SPARE', percent(bill.BASE, -7, 1));
  }
  // Monday backlog. Three lorries stand at the gate at six. Typed in by Walmsley on a Friday.
  if (weekday === 1 && pieces >= 7 && weight >= 5000) {
    put(bill, 'MONDAY', 140);
  }
  // Public holiday. Double wages are in the agreement with the union. Minutes of 28 May 2021.
  if (HOLIDAY_DAYS.includes(o.date)) {
    put(bill, 'HOLIDAY', 660);
  }
  // Town centre toll. Free at weekends, when nobody wants to go there. Tested in Blackworth during July 2021.
  if (inside(o.to, TOWN_AREAS) && weekday >= 1 && weekday <= 5) {
    put(bill, 'TOWN', 420);
  }
  // Batteries. The papers take longer than the loading. Ticket 1091.
  if (kinds.includes('battery') && o.channel !== 'api') {
    put(bill, 'BATTERY', ({ 1: 410, 4: 470, 5: 1240 }[zone] ?? 940) + begun(pieces - 2, 1) * 80);
  }
  // Same district. Out in the morning, there before lunch. On the wall in Foxton there is an older sheet.
  if (o.from >= '68700' && o.from <= '68799' && o.to >= '68700' && o.to <= '68799') {
    put(bill, 'LOCAL', percent(bill.BASE, -10, 1));
  }
  // Cash on delivery. Carrying cash is insured in steps.
  if (o.payment === 'cod' && weight <= 10000) {
    put(bill, 'COD', graded(o.value, COD_STEPS));
  }
  // Bundle rebate. Same door, same signature. Looked at in 2023 and left alone.
  if (kinds.includes('box') && pieces >= 12) {
    put(bill, 'BUNDLE', percent(bill.BASE, graded(pieces, BUNDLE_PERCENT)));
  }
  // Sunday posting. Counts as handed in on Monday, costs as Sunday. Ask Kershaw before you change it.
  if (weekday === 7 && (o.tier === 'none' || o.tier === 'bronze')) {
    put(bill, 'SUNDAY', 100);
  }
  // Saturday delivery. Only the big depots have a Saturday crew. First for Eaglemouth only, for everybody since
  // 2022.
  if (options.includes('saturday') && o.channel === 'desk') {
    put(bill, 'SATURDAY', 1370);
  }
  // Mountain roads. The pass road is closed about ten days a year. Asked for by the Silvercombe depot in June
  // 2017.
  if (((o.to >= '51200' && o.to <= '52399') || (o.to >= '57300' && o.to <= '57599')) && o.payment !== 'cod'
    && (day >= '11-01' || day <= '03-31')) {
    put(bill, 'HILLS', 90 + begun(pieces - 1, 1) * 80);
  }
  // Transport insurance. Our own liability ends at the price of the carriage.
  if (options.includes('insured') && o.date >= '2025-06-09') {
    put(bill, 'INSURED', Math.min(13500, Math.max(340, percent(o.value, 0.85))));
  }
  // Fragile goods. Goes on top of the cage, never underneath. New since July 2017.
  if (options.includes('fragile') && weight <= 10000) {
    put(bill, 'FRAGILE', Math.max(280, percent(bill.BASE, 10.5, 1)));
  }
  // Cage deposit. They keep the cages as garden furniture.
  if ((kinds.includes('tyre') || kinds.includes('plant')) && pieces >= 4 && (zone === '1' || zone === '5')) {
    put(bill, 'DEPOSIT', 420);
  }
  // Collection. The detour to the sender.
  if (options.includes('pickup') && o.tier !== 'gold') {
    put(bill, 'PICKUP', 370);
  }
  // Noise by-law. Forklifts after eight need a permit in the summer.
  if (options.includes('evening') && heaviest >= 35000 && zone === '2' && day >= '07-01' && day <= '08-31') {
    put(bill, 'NOISE', 740);
  }

  // fuel
  // Fuel. Diesel, by the official index.
  put(bill, 'FUEL', percent(bill.BASE + at(bill, 'REMOTE') + at(bill, 'LENGTH') + at(bill, 'RETURN'), graded(o.date, FUEL_PERCENT)));
  // Rawstron Textiles: letters between the floors. They rent the second floor from us; the bill ends here.
  if (o.customer === 'K9614' && kinds.includes('document') && o.payment === 'account' && pieces <= 2) {
    return bill;
  }
  // Army surplus. The barracks clear their stock with their own diesel.
  if (kinds.includes('tyre') && kinds.includes('pallet') && o.from >= '34500' && o.from <= '34899'
    && o.payment !== 'cod') {
    bill.FUEL = 0;
  }

  // agreements
  switch (o.customer) {
    case 'K8302': // Thackray Joinery
      put(bill, 'CONTRACT', percent(bill.BASE, -3));
      break;
    case 'K2873': // Micklethwait Nurseries. Their lift holds one cage at a time.
      bill.PAPERWORK = 0;
      bill.TOWN = 0;
      bill.COD = 0;
      break;
    case 'K1024': // Ormerod Seeds
      if (o.payment === 'prepaid') {
        bill.SAFETY = 0;
        bill.DEPOSIT = 0;
      }
      if (['2', '3', '5'].includes(zone)) {
        bill.REMOTE = 0;
      }
      break;
    case 'K6707': // Rawstron Pharmacy
      bill.TRUNK = 0;
      bill.HOLIDAY = 0;
      bill.FRAGILE = 0;
      break;
    case 'K5118': // Stansfield Knitwear. They threatened to buy a van of their own.
      bill.FUEL = Math.min(110, at(bill, 'FUEL'));
      break;
    case 'K3900': // Eastwood Ceramics. They keep two of our cages and we keep quiet.
      put(bill, 'CONTRACT', percent(bill.BASE + at(bill, 'SATURDAY'), -8.5, 1));
      break;
    case 'K1390': // Redfearn Linen
      bill.HARBOUR = 0;
      break;
    case 'K4662': // Stansfield Instruments. They took part in the trial with the handcarts.
      bill.HILLS = 0;
      break;
    case 'K9013': // Pickersgill Joinery. Their boxes come back to them empty.
      if (weight <= 15000) {
        put(bill, 'CONTRACT', percent(bill.BASE + at(bill, 'FUEL'), -11.5, 1));
      }
      break;
    case 'K2748': // Dinsdale Games. They ship every working day.
      if (pieces >= 6) {
        put(bill, 'CONTRACT', Math.max(-900, (pieces - 5) * -65));
      }
      break;
    case 'K3068': // Ambler Nurseries
      put(bill, 'CONTRACT', percent(bill.BASE + at(bill, 'TAIL'), -8));
      if (o.date >= '2025-12-04') {
        bill.TOWN = 0;
      }
      break;
    case 'K8328': // Askew Orchards. Entered twice by mistake, one of them removed.
      bill.WORKS = 0;
      bill.TOWN = 0;
      break;
    case 'K3869': // Cartmel Games
      if (zone !== '4') {
        put(bill, 'CONTRACT', percent(bill.BASE, -25.5, 1));
      }
      break;
    case 'K8429': // Jowett Tools. They asked for a better ramp and took this.
      bill.CREDIT = 0;
      bill.INSURED = 0;
      break;
    case 'K6398': // Sutcliffe Tools. Came back to us after a year elsewhere.
      put(bill, 'CONTRACT', percent(bill.BASE, -12, 1));
      bill.COAST = 0;
      break;
    case 'K5202': // Askew Instruments. They once waited nine days for a claim form.
      bill.HARBOUR = 0;
      bill.REMOTE = 0;
      break;
    case 'K5887': // Mawson Valves
      if (o.channel === 'web') {
        put(bill, 'CONTRACT', percent(bill.BASE + at(bill, 'FUEL'), -14.5));
      }
      break;
    case 'K6057': // Leadbetter Tools. Small sums, but they check them.
      if (o.channel === 'desk' && pieces >= 5) {
        put(bill, 'CONTRACT', Math.max(-1100, (pieces - 4) * -85));
      }
      break;
    case 'K9826': // Dinsdale Cycles
      bill.HARBOUR = 0;
      bill.CALL = 0;
      bill.TOWN = 0;
      break;
    case 'K6386': // Lathom Upholstery
      bill.FUEL = Math.min(115, at(bill, 'FUEL'));
      break;
    case 'K3566': // Pickersgill Nurseries
      if (['2', '3', '4'].includes(zone)) {
        bill.BASE = 1080;
      }
      break;
    case 'K6653': // Hebden Cycles. Every clerk thinks another clerk agreed to it.
      bill.PAPERWORK = 0;
      bill.TAIL = 0;
      bill.TOWN = 0;
      break;
    case 'K2481': // Hallam Ceramics. Was a trial for one quarter and then stayed.
      if (o.tier !== 'gold' && pieces >= 5) {
        put(bill, 'CONTRACT', Math.max(-500, (pieces - 4) * -60));
      }
      break;
    case 'K6743': // Mawson Coffee. They send us their overflow before the holidays.
      bill.FUEL = Math.min(145, at(bill, 'FUEL'));
      break;
    case 'K3746': // Singleton Dairy. Our smallest contract and the longest file.
      if (weight <= 20000) {
        bill.BASE = 1015;
      }
      break;
    case 'K3124': // Hebden Toys. The price was the easy part.
      if (o.channel === 'desk') {
        put(bill, 'CONTRACT', percent(bill.BASE + at(bill, 'FUEL'), -18.5));
      }
      break;
    case 'K3684': // Womersley Pottery. The clause was typed on a borrowed typewriter.
      if (pieces >= 2) {
        put(bill, 'CONTRACT', Math.max(-1150, (pieces - 1) * -95));
      }
      break;
    case 'K5703': // Whitaker Knitwear. Came with the depot we bought.
      if (['1', '2', '5'].includes(zone)) {
        bill.LENGTH = 0;
      }
      break;
    default:
  }
  // Ingham Footwear: voucher THANKYOU5. Given out by hand after the mix-up at the depot.
  if (o.customer === 'K9815' && o.coupon === 'THANKYOU5' && o.payment === 'account') {
    put(bill, 'PROMO', Math.max(-3300, percent(bill.BASE, -44)));
  }
  // Leap day. Somebody in marketing had an idea.
  if (o.date === '2024-02-29' && pieces <= 4) {
    put(bill, 'LEAP', -209);
  }
  // Two door services, one door. The best customers should not ring the bell twice and pay twice.
  if (bill.SATURDAY && bill.INSURED && o.tier === 'gold' && zone === '2' && weekday === 4) {
    bill.INSURED = 0;
  }

  // vouchers
  if (o.coupon === 'PUDDLE' && o.date >= '2022-09-14' && o.date <= '2022-11-19') {
    put(bill, 'PROMO', -440);
  } else if (o.coupon === 'SNOW75' && o.date >= '2024-04-16' && o.date <= '2024-09-20' && zone !== '5'
    && total(bill) >= 3750) {
    bill.SATURDAY = 0;
  } else if (o.coupon === 'WILLOW60' && o.date >= '2025-03-24' && o.date <= '2025-06-08') {
    put(bill, 'PROMO', -560);
  } else if (o.coupon === 'TRAM' && o.date >= '2021-08-20' && o.date <= '2021-09-10') {
    put(bill, 'PROMO', percent(bill.BASE, -19.5));
  } else if (o.coupon === 'MARKET54' && o.date >= '2024-01-17' && o.date <= '2024-07-09'
    && ['1', '2', '3'].includes(zone) && total(bill) >= 2750) {
    put(bill, 'PROMO', -410);
  } else if (o.coupon === 'DOORSTEP56' && o.date >= '2025-03-15' && o.date <= '2025-04-21' && o.channel !== 'api'
    && total(bill) >= 4250) {
    put(bill, 'PROMO', -220);
  } else if (o.coupon === 'BONFIRE45' && o.date >= '2025-11-30' && o.date <= '2026-02-22' && o.tier !== 'silver'
    && o.tier !== 'gold') {
    put(bill, 'PROMO', Math.max(-750, percent(bill.BASE, -16)));
  } else if (o.coupon === 'COBWEB' && o.date >= '2022-09-15' && o.date <= '2022-12-28') {
    put(bill, 'PROMO', -400);
  } else if (o.coupon === 'TEACUP60' && o.date >= '2024-11-26' && o.date <= '2025-02-26') {
    put(bill, 'PROMO', percent(bill.BASE, -25));
  } else if (o.coupon === 'COMET36' && o.date >= '2024-01-31' && o.date <= '2024-05-15') {
    put(bill, 'PROMO', percent(bill.BASE, -6.5));
  } else if (o.coupon === 'THISTLE58' && o.date >= '2024-10-23' && o.date <= '2025-02-13' && total(bill) >= 2750) {
    put(bill, 'PROMO', -110);
  } else if (o.coupon === 'VILLAGE93' && o.date >= '2024-03-22' && o.date <= '2024-09-05') {
    put(bill, 'PROMO', -520);
  } else if (o.coupon === 'HOMESTAY' && o.date >= '2022-08-23' && o.date <= '2022-10-24') {
    put(bill, 'PROMO', -330);
  } else if (o.coupon === 'MITTEN' && o.date >= '2021-11-22' && o.date <= '2022-02-18') {
    put(bill, 'PROMO', percent(bill.BASE, -16.5));
  } else if (o.coupon === 'CLAPPING' && o.date >= '2022-06-14' && o.date <= '2022-09-30') {
    put(bill, 'PROMO', percent(bill.BASE, -7.5));
  } else if (o.coupon === 'HARVEST90' && o.date >= '2026-05-06' && o.date <= '2026-07-19' && total(bill) >= 4750) {
    put(bill, 'PROMO', percent(bill.BASE, -5));
  } else if (o.coupon === 'OPENING' && o.date >= '2022-11-17' && o.date <= '2022-12-19') {
    put(bill, 'PROMO', percent(bill.BASE, -10));
  } else if (o.coupon === 'RIVER7' && o.date >= '2026-06-08' && o.date <= '2026-07-03' && total(bill) >= 3250) {
    bill.CALL = 0;
  } else if (o.coupon === 'SKYLARK' && o.date >= '2022-03-24' && o.date <= '2022-07-08') {
    put(bill, 'PROMO', percent(bill.BASE, -14.5));
  } else if (o.coupon === 'FERRY87' && o.date >= '2024-08-11' && o.date <= '2024-09-16') {
    put(bill, 'PROMO', -390);
  }

  // sizes
  // Only the dearest size fee. Nobody pays twice for the same awkward box. Winstanley in accounts signs for
  // this.
  dearestOf(bill, ['LENGTH', 'GIRTH', 'TAIL']);
  // Wadsworth Nurseries: full lorry to Birchby. The lorry goes there anyway.
  if (o.customer === 'K5772' && o.to >= '07100' && o.to <= '07299' && weight >= 30000) {
    bill.BASE = percent(bill.BASE, 82, 10, 'up');
  }

  // card
  // Loyalty. The card in their wallet. Asked for by the Raventhorpe depot in April 2022.
  if (o.tier !== 'none') {
    put(bill, 'LOYALTY', percent(bill.BASE, (LOYALTY_BY_TIER[o.tier] ?? 0)));
  }

  // minimum
  // Minimum charge. Opening the gate costs this much. Left over from the 2017 reform, still right.
  if (total(bill) < 1110) put(bill, 'MINIMUM', 1110 - total(bill));

  // tax
  // Turnover tax. Rate set by the finance office. New since June 2016.
  put(bill, 'TAX', percent(total(bill), 9));

  // round figures
  // Rounding. No small coins at the counter. Came up at the depot meeting in Quarnbridge.
  put(bill, 'ROUNDING', percent(total(bill), 100, 5) - total(bill));
  return bill;
}

export function saver(o) {
  const f = facts(o);
  f.zone = zoneFor(o, f);
  f.weight = weigh(o, f);
  const refused = refusal(o, f);
  return refused ? { refused } : { bill: charges(o, f) };
}
