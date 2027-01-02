// The first edition in this form, typed from the old programme. Every later edition takes the one before and
// changes it. An edition is a state of the tariff, not a period: all orders are priced by the last one.
import { begun, graded, isIn, percent, weigh } from './tools.js';

const quarantineAreas = [['20600', '21299'], ['22100', '22199'], ['29800', '30599'], ['52400', '52499']];

const detourAreas = [['35700', '37199'], ['49700', '50299'], ['83000', '83199']];

const bundlePercent = [[25, -3], [45, -7], [Infinity, -8.5]];

const harbourOrigins = [['23500', '23699'], ['69000', '69099'], ['84400', '85399']];

const fuelByMonth = {
  '2022-01': 10.25, '2022-02': 9.25, '2022-03': 9.75, '2022-04': 9.75, '2022-05': 9, '2022-06': 8,
  '2022-07': 8.25, '2022-08': 7.25, '2022-09': 7, '2022-10': 6, '2022-11': 7.25, '2022-12': 7.25, '2023-01': 8,
  '2023-02': 9.25, '2023-03': 9.5, '2023-04': 10, '2023-05': 10.75, '2023-06': 10.25, '2023-07': 9.75,
  '2023-08': 10.75, '2023-09': 11.75, '2023-10': 10.75, '2023-11': 11, '2023-12': 10.75, '2024-01': 9.5,
  '2024-02': 8.25, '2024-03': 8, '2024-04': 6.5, '2024-05': 6.75, '2024-06': 6, '2024-07': 7.75,
  '2024-08': 9.25, '2024-09': 9, '2024-10': 10.5, '2024-11': 11.5, '2024-12': 9.75, '2025-01': 10,
  '2025-02': 8.25, '2025-03': 8.25, '2025-04': 8.75, '2025-05': 8.5, '2025-06': 7.5, '2025-07': 8.5,
  '2025-08': 8.75, '2025-09': 10, '2025-10': 9.75, '2025-11': 11, '2025-12': 9.25, '2026-01': 8.75,
  '2026-02': 9.75, '2026-03': 10, '2026-04': 10.75, '2026-05': 10.25, '2026-06': 8.75,
};

const bridgeOrigins = [['50300', '50599'], ['76900', '77599'], ['87100', '87199']];

const callByZone_2 = { A: 170, C: 135, D: 80, E: 85 };

const bulkyByZone_2 = { B: 410, C: 420, D: 230, E: 580 };

const remoteAreas_2 = [
  ['08500', '08599'], ['10000', '10899'], ['14800', '15999'], ['21800', '21999'], ['23500', '23699'],
  ['52700', '52799'], ['60300', '60499'], ['62400', '62599'], ['74600', '74699'],
];

const remoteByZone_2 = { B: 760, C: 530, D: 630, E: 320 };

const closedDays = [
  '2024-01-05', '2024-06-11', '2025-06-19', '2025-12-12', '2026-02-20', '2026-08-05', '2026-10-20',
];

const fees = {
  quarantine: 190,
  envelope: 145,
  heavy: 830,
  heavyMore: 150,
  detour: 150,
  deposit: 440,
  quarter: 200,
  warehouse: 60,
  drought: 160,
  mixed: 260,
  harbour: 200,
  peak: 210,
  peakMore: 65,
  frost: 165,
  bridge: 170,
  bridgeMore: 20,
  safety: 40,
  signature: 155,
  minimum: 1040,
  paperwork: 255,
  saturday: 470,
  saturdayMore: 70,
  tube: 245,
  pallet: 675,
  ceiling: 3190,
};

const rates = {
  standard: { 2023: {
    upTo: [1000, 2000, 3000, 5000, 10000, 15000, 20000, 30000],
    zones: {
      A: [480, 535, 640, 695, 790, 850, 1015, 1165],
      B: [565, 615, 675, 790, 900, 995, 1170, 1290],
      C: [650, 745, 835, 900, 965, 1085, 1270, 1480],
      D: [725, 805, 875, 985, 1105, 1210, 1325, 1485],
      E: [780, 840, 935, 1010, 1160, 1325, 1530, 1755],
    },
    beyond: { step: 1000, A: 25, B: 55, C: 35, D: 70, E: 75 },
  } },
  express: { 2023: {
    upTo: [1000, 2000, 5000, 10000, 20000, 30000],
    zones: {
      A: [1020, 1200, 1375, 1565, 1855, 2140],
      B: [1130, 1255, 1435, 1630, 1910, 2015],
      C: [1230, 1340, 1440, 1685, 1885, 2210],
      D: [1385, 1565, 1710, 1890, 2135, 2425],
      E: [1505, 1655, 1890, 2015, 2160, 2270],
    },
    beyond: { step: 1000, A: 85, B: 65, C: 70, D: 70, E: 115 },
  } },
  saver: { 2023: {
    upTo: [2000, 5000, 10000, 20000],
    zones: {
      A: [355, 400, 435, 530],
      B: [390, 445, 500, 590],
      C: [475, 595, 590, 630],
      D: [505, 560, 600, 675],
      E: [570, 650, 720, 835],
    },
    beyond: { step: 2000, A: 15, B: 40, C: 45, D: 55, E: 55 },
  } },
};

// First and last postcode, district, zone. Towns first, they win over the district around them.
const districts = [
  ['00600', '00649', 'Wildale', 'A'], // from Elmhaven
  ['03450', '03459', 'Dalton', 'B'], // from Larkstead
  ['05700', '05709', 'Larkgate', 'C'], // from Scarthorpe
  ['06250', '06259', 'Dunwick', 'E'], // from Glendale
  ['10950', '10959', 'Skelshaw', 'E'], // from Shelhaven
  ['11550', '11550', 'Merestoke', 'A'], // from Kirkdale
  ['21400', '21400', 'Oldfield', 'D'], // from Millbourne
  ['28600', '28600', 'Galeby', 'E'], // from Marlhaven
  ['31000', '31000', 'Malstead', 'C'], // from Foxdale
  ['35550', '35559', 'Dalmouth', 'C'], // from Redcombe
  ['58000', '58000', 'Ashbridge', 'C'], // from Rookshaw
  ['62900', '62900', 'Rookby', 'C'], // from Fordthorpe
  ['63350', '63359', 'Coldthorpe', 'B'], // from Alderness
  ['65600', '65609', 'Langcliffe', 'C'], // from Flintcliffe
  ['73250', '73259', 'Mosshaven', 'B'], // from Greenworth
  ['95050', '95050', 'Grimshurst', 'E'], // from Quarnhurst
  ['96100', '96109', 'Garnstoke', 'D'], // from Gorsehaven
  ['99900', '99900', 'Foxhaven', 'D'], // from Sedgeby
  ['00000', '00399', 'Rushby', 'E'],
  ['00400', '00799', 'Silvershaw', 'E'],
  ['00800', '00899', 'Gorsemouth', 'A'],
  ['00900', '01399', 'Finchwick', 'D'],
  ['01400', '01599', 'Watcombe', 'C'],
  ['01600', '01799', 'Cleevefield', 'D'],
  ['01800', '02899', 'Slateley', 'C'],
  ['02900', '04199', 'Sandton', 'C'],
  ['04200', '05599', 'Yarrowhaven', 'B'],
  ['05600', '06099', 'Birchton', 'A'],
  ['06100', '06199', 'Windshaw', 'B'],
  ['06200', '06599', 'Cleevehaven', 'C'],
  ['06600', '07599', 'Cornbridge', 'C'],
  ['07600', '07699', 'Larkstead', 'D'],
  ['07700', '08099', 'Alderness', 'E'],
  ['08100', '08499', 'Sedgebridge', 'D'],
  ['08500', '08599', 'Eaglehurst', 'B'],
  ['08600', '09099', 'Cragfield', 'A'],
  ['09100', '09199', 'Quarnhurst', 'C'],
  ['09200', '09299', 'Glendale', 'B'],
  ['09300', '09899', 'Dunby', 'C'],
  ['09900', '09999', 'Netherhaven', 'D'],
  ['10000', '10899', 'Glenbridge', 'C'],
  ['10900', '11399', 'Holmham', 'C'],
  ['11400', '11499', 'Lindale', 'D'],
  ['11500', '11899', 'Fordcliffe', 'E'],
  ['11900', '13499', 'Mossbridge', 'E'],
  ['13500', '13799', 'Waldness', 'E'],
  ['13800', '13999', 'Hazelstoke', 'A'],
  ['14000', '14599', 'Netherworth', 'E'],
  ['14600', '14799', 'Coldbourne', 'E'],
  ['14800', '15999', 'Millbourne', 'E'],
  ['16000', '17399', 'Linbourne', 'E'],
  ['17400', '17499', 'Slatemoor', 'E'],
  ['17600', '18299', 'Stonecliffe', 'C'],
  ['18300', '18499', 'Foxdale', 'C'],
  ['18500', '19399', 'Kirkness', 'E'],
  ['19400', '19799', 'Yarrowley', 'B'],
  ['19800', '20599', 'Galestead', 'A'],
  ['20600', '21299', 'Eaglebourne', 'A'],
  ['21300', '21799', 'Beckcombe', 'B'],
  ['21800', '21999', 'Scarhaven', 'D'],
  ['22000', '22099', 'Chalbridge', 'E'],
  ['22100', '22199', 'Hartdale', 'E'],
  ['22200', '22599', 'Beckminster', 'D'],
  ['22600', '23499', 'Marlhaven', 'E'],
  ['23500', '23699', 'Pendale', 'D'],
  ['23700', '24399', 'Oldton', 'C'],
  ['24400', '24899', 'Ormsley', 'E'],
  ['24900', '25699', 'Cornstoke', 'E'],
  ['25700', '26099', 'Swanhaven', 'E'],
  ['26100', '26199', 'Elmhaven', 'E'],
  ['26200', '26599', 'Whinstoke', 'E'],
  ['26600', '27499', 'Deepwell', 'C'],
  ['27500', '27799', 'Brentness', 'B'],
  ['27800', '28299', 'Shelford', 'A'],
  ['28300', '28699', 'Longham', 'C'],
  ['28700', '28799', 'Shelhaven', 'E'],
  ['28800', '29099', 'Longwick', 'E'],
  ['29100', '29299', 'Flintley', 'A'],
  ['29300', '29799', 'Redminster', 'D'],
  ['29800', '30599', 'Alderworth', 'E'],
  ['30600', '30699', 'Blackmoor', 'E'],
  ['30700', '30799', 'Broadcliffe', 'D'],
  ['30800', '31599', 'Strathaven', 'B'],
  ['31600', '32199', 'Elmness', 'B'],
  ['32200', '32799', 'Uppergate', 'A'],
  ['32800', '32899', 'Pencliffe', 'B'],
  ['32900', '32999', 'Skelness', 'B'],
  ['33000', '33299', 'Honeyminster', 'D'],
  ['33300', '34199', 'Linworth', 'B'],
  ['34200', '35199', 'Oakcliffe', 'B'],
  ['35200', '35399', 'Marlminster', 'C'],
  ['35400', '35699', 'Eagleley', 'D'],
  ['35700', '37199', 'Westdale', 'B'],
  ['37200', '38299', 'Beckbridge', 'A'],
  ['38300', '38899', 'Oakley', 'A'],
  ['38900', '40099', 'Norworth', 'A'],
  ['40100', '40299', 'Scarthorpe', 'A'],
  ['40800', '40899', 'Keldfield', 'A'],
  ['40900', '40999', 'Otterfield', 'A'],
  ['41000', '41199', 'Rookminster', 'A'],
  ['41200', '41599', 'Fairhaven', 'A'],
  ['41600', '42099', 'Cornmoor', 'B'],
  ['42100', '42999', 'Grimsmoor', 'D'],
  ['43000', '43199', 'Newgate', 'E'],
  ['43200', '43299', 'Caldbourne', 'C'],
  ['43300', '43899', 'Caldminster', 'E'],
  ['43900', '45199', 'Dunwell', 'E'],
  ['45200', '46099', 'Redworth', 'D'],
  ['46100', '46999', 'Caldmoor', 'C'],
  ['47000', '47599', 'Ottercombe', 'B'],
  ['47600', '47699', 'Fenley', 'E'],
  ['47700', '48099', 'Caldton', 'D'],
  ['48100', '48199', 'Oakworth', 'E'],
  ['48200', '48699', 'Cornthorpe', 'C'],
  ['48700', '48899', 'Carnmoor', 'E'],
  ['48900', '49499', 'Coombeminster', 'C'],
  ['49500', '49699', 'Burnton', 'D'],
  ['49700', '50299', 'Fordthorpe', 'D'],
  ['50300', '50599', 'Grimscliffe', 'D'],
  ['50800', '51499', 'Slateham', 'C'],
  ['51500', '52399', 'Swandale', 'A'],
  ['52400', '52499', 'Holmcombe', 'B'],
  ['52500', '52599', 'Scarstead', 'B'],
  ['52600', '52699', 'Burnley', 'B'],
  ['52700', '52799', 'Crandale', 'E'],
  ['52800', '53899', 'Longcombe', 'A'],
  ['53900', '54099', 'Barrowwick', 'B'],
  ['54100', '54799', 'Overcliffe', 'E'],
  ['54800', '54899', 'Eaglefield', 'B'],
  ['54900', '55899', 'Ravencliffe', 'C'],
  ['55900', '55999', 'Wyham', 'B'],
  ['56000', '56499', 'Harestoke', 'B'],
  ['56500', '56599', 'Birchstoke', 'B'],
  ['56600', '56999', 'Cranton', 'B'],
  ['57000', '57199', 'Heathford', 'C'],
  ['57200', '57699', 'Flintminster', 'A'],
  ['57700', '58699', 'Carnton', 'D'],
  ['58700', '58999', 'Sedgeby', 'C'],
  ['59000', '59199', 'Beckwick', 'D'],
  ['59200', '59299', 'Wilstoke', 'D'],
  ['59300', '59499', 'Sandmoor', 'E'],
  ['59900', '60099', 'Elmford', 'C'],
  ['60100', '60299', 'Garnwick', 'B'],
  ['60300', '60499', 'Deepgate', 'D'],
  ['60500', '60699', 'Brammouth', 'E'],
  ['60700', '61399', 'Mosswell', 'E'],
  ['61400', '61899', 'Merehaven', 'E'],
  ['61900', '62399', 'Saltley', 'C'],
  ['62400', '62599', 'Hazelness', 'C'],
  ['62600', '62799', 'Deepby', 'A'],
  ['62800', '63099', 'Falstoke', 'B'],
  ['63100', '63299', 'Elmton', 'A'],
  ['63300', '63599', 'Ottershaw', 'C'],
  ['63600', '63699', 'Emberdale', 'C'],
  ['63700', '63899', 'Oakstoke', 'A'],
  ['63900', '64499', 'Overcombe', 'E'],
  ['64500', '64799', 'Fencombe', 'A'],
  ['64800', '65899', 'Wymouth', 'B'],
  ['65900', '66299', 'Crancombe', 'A'],
  ['66300', '66599', 'Yarrowworth', 'A'],
  ['66600', '66999', 'Pikegate', 'A'],
  ['67000', '67599', 'Mossgate', 'A'],
  ['67600', '67699', 'Fenminster', 'A'],
  ['67900', '68199', 'Millstoke', 'A'],
  ['68200', '68999', 'Kirkdale', 'A'],
  ['69000', '69099', 'Carnshaw', 'A'],
  ['69100', '69799', 'Marlgate', 'A'],
  ['69800', '69999', 'Deephurst', 'A'],
  ['70000', '70099', 'Hartton', 'A'],
  ['70100', '70299', 'Redcombe', 'A'],
  ['70300', '70899', 'Millton', 'B'],
  ['70900', '71099', 'Ormsmoor', 'C'],
  ['71100', '71499', 'Ravenwick', 'C'],
  ['71500', '72299', 'Coldhaven', 'C'],
  ['72300', '72399', 'Greenworth', 'B'],
  ['72400', '72899', 'Overmoor', 'A'],
  ['72900', '72999', 'Rushmoor', 'A'],
  ['73000', '73899', 'Southfield', 'C'],
  ['73900', '74399', 'Chalwell', 'B'],
  ['74400', '74599', 'Torhaven', 'B'],
  ['74600', '74699', 'Merefield', 'D'],
  ['74700', '75199', 'Grimsmouth', 'C'],
  ['75200', '75299', 'Leighhaven', 'C'],
  ['75300', '75499', 'Norshaw', 'A'],
  ['75500', '75699', 'Quarnfield', 'A'],
  ['76300', '76599', 'Whiteley', 'A'],
  ['76600', '76799', 'Sedgeley', 'A'],
  ['76800', '76899', 'Whitemouth', 'A'],
  ['76900', '77599', 'Brockmoor', 'B'],
  ['77600', '78599', 'Meremouth', 'D'],
  ['78600', '79299', 'Malness', 'A'],
  ['79300', '79499', 'Falness', 'A'],
  ['79500', '79999', 'Chalhurst', 'B'],
  ['80000', '80199', 'Standale', 'D'],
  ['80200', '80799', 'Birchbridge', 'E'],
  ['80800', '81099', 'Slatemouth', 'D'],
  ['81100', '81199', 'Thornthorpe', 'C'],
  ['81200', '82099', 'Falcombe', 'C'],
  ['82100', '82499', 'Torcombe', 'C'],
  ['82500', '82999', 'Gorsehaven', 'E'],
  ['83000', '83199', 'Glenley', 'E'],
  ['83200', '83299', 'Leighthorpe', 'E'],
  ['83300', '83599', 'Scarworth', 'C'],
  ['83600', '83699', 'Newwick', 'C'],
  ['83700', '84399', 'Rookshaw', 'D'],
  ['84400', '85399', 'Flintcliffe', 'B'],
  ['85400', '85799', 'Waldstoke', 'B'],
  ['86500', '86599', 'Cragbourne', 'C'],
  ['86600', '86799', 'Leighdale', 'B'],
  ['86800', '87099', 'Gorsethorpe', 'A'],
  ['87100', '87199', 'Broadmoor', 'A'],
  ['87200', '87399', 'Yarrowwell', 'A'],
  ['87400', '87499', 'Larkfield', 'A'],
  ['87500', '87599', 'Alderfield', 'B'],
  ['87600', '87899', 'Hornbourne', 'A'],
  ['87900', '88099', 'Foxford', 'C'],
  ['88100', '88299', 'Barrowness', 'C'],
  ['88300', '89199', 'Heathshaw', 'C'],
  ['89200', '89299', 'Whinshaw', 'B'],
  ['89300', '89699', 'Oldby', 'C'],
  ['89700', '89799', 'Whitewick', 'D'],
  ['89800', '89999', 'Halshaw', 'D'],
  ['90000', '90199', 'Ravenbridge', 'E'],
  ['90200', '90299', 'Kirkstead', 'E'],
  ['90300', '90699', 'Fordwell', 'C'],
  ['90700', '90799', 'Penstoke', 'B'],
  ['90800', '90899', 'Marlworth', 'A'],
  ['90900', '92699', 'Wilmoor', 'A'],
  ['92700', '93099', 'Sedgeness', 'A'],
  ['93200', '93799', 'Skelwick', 'C'],
  ['93800', '94599', 'Norton', 'B'],
  ['94600', '94699', 'Westham', 'A'],
  ['94700', '94999', 'Southmouth', 'A'],
  ['95000', '95799', 'Grimsham', 'C'],
  ['95800', '96399', 'Keldhurst', 'B'],
  ['96400', '96699', 'Waldbridge', 'A'],
  ['96700', '96999', 'Bramton', 'C'],
  ['97000', '97199', 'Rushhaven', 'D'],
  ['97200', '97499', 'Burndale', 'C'],
  ['97500', '98199', 'Honeyby', 'E'],
  ['98200', '98399', 'Greenness', 'B'],
  ['98400', '98599', 'Cragcombe', 'A'],
  ['98600', '99199', 'Hazelthorpe', 'A'],
  ['99200', '99999', 'Fordbridge', 'C'],
];

// In the order in which they are asked. The names are what later editions refer to.
const charges = {
  // Quarantine. The vet had to sign each list.
  quarantine(q) {
    if (isIn(q.to, quarantineAreas) && q.date >= '2021-02-03' && q.date <= '2021-07-30') {
      q.add('quarantine-fee', q.fee.quarantine);
    }
  },

  // Jubilee rebate. The firm turned fifty that year.
  jubilee(q) {
    if (q.service === 'express' && q.pieces >= 2 && q.date >= '2021-11-30' && q.date <= '2022-06-05') {
      q.add('jubilee-fee', -50);
    }
  },

  // Express envelope. Contracts, tenders, tickets. Minutes of 26 May 2021.
  envelope(q) {
    if (q.kinds.includes('document') && q.service === 'express') {
      q.add('envelope-fee', q.fee.envelope);
    }
  },

  // Heavy piece. Above the lifting limit of one person. See the letter of 17 April 2014.
  heavy(q) {
    if (q.heaviest > 31_000) {
      q.add('heavy-fee', q.fee.heavy + begun(q.heaviest - 31_000, 2_000) * q.fee.heavyMore);
    }
  },

  // Single document. A letter is still cheaper to handle than a box. Asked for by the Brentstead depot in
  // February 2015.
  papers(q) {
    if (q.kinds.includes('document') && q.pieces <= 1 && q.grams <= 500) {
      q.add('papers-fee', -60);
    }
  },

  // Bypass works. Everything went through the village.
  detour(q) {
    if (isIn(q.to, detourAreas) && q.date >= '2021-04-27' && q.date <= '2021-06-04') {
      q.add('detour-fee', q.fee.detour);
    }
  },

  // Cage deposit. Forty cages went missing in one spring.
  deposit(q) {
    if ((q.kinds.includes('glass') || q.kinds.includes('plant')) && q.pieces >= 5) {
      q.add('deposit-fee', q.fee.deposit);
    }
  },

  call(q) {
    if (q.options.includes('call')) {
      q.add('call-fee', callByZone_2[q.zone] ?? 240);
    }
  },

  // Quarter end. Everybody ships before the books close. Flintcliffe had its own figure until 2017.
  quarter(q) {
    if (['03-30', '03-31', '06-29', '06-30', '09-29', '09-30'].includes(q.monthDay)) {
      q.add('quarter-fee', q.fee.quarter);
    }
  },

  // Night warehouse. The shelf costs rent as well.
  warehouse(q) {
    if ((q.weekday === 5 || q.weekday === 6) && ['A', 'D', 'E'].includes(q.zone)
      && ['standard', 'express'].includes(q.service)) {
      q.add('warehouse-fee', q.fee.warehouse);
    }
  },

  // Low water. Two crossings for one lorry.
  drought(q) {
    if (q.zone === 'E' && q.kinds.includes('pallet') && q.date >= '2021-04-28' && q.date <= '2021-10-04') {
      q.add('drought-fee', q.fee.drought);
    }
  },

  // Counter service. The queue on Fridays speaks for itself. Confirmed again in February 2019.
  desk(q) {
    if (q.channel === 'desk') {
      q.add('desk-fee', q.tier === 'gold' ? 45 : 110);
    }
  },

  // Mixed goods. Glass may not stand beside batteries. The Leighthorpe office asks about it every May.
  mixed(q) {
    if (q.kinds.includes('glass') && q.kinds.includes('battery') && q.billable >= 3_000) {
      q.add('mixed-fee', q.fee.mixed);
    }
  },

  bulky(q) {
    if (q.girth > 240 && q.grams <= 5_000 && (q.service === 'standard' || q.service === 'saver')) {
      q.add('bulky-fee', bulkyByZone_2[q.zone] ?? 510);
    }
  },

  // Bundle rebate. Same door, same signature. Confirmed again in March 2017.
  bundle(q) {
    if (q.kinds.includes('box') && q.pieces >= 16) {
      q.add('bundle-fee', percent(q.of('BASE'), graded(q.pieces, bundlePercent), 5, 'up'));
    }
  },

  // Harbour dues. Gate, pass, second gate. Millhaven wanted more, head office wanted less.
  harbour(q) {
    if (isIn(q.from, harbourOrigins) && q.zone === 'D') {
      q.add('harbour-fee', q.fee.harbour);
    }
  },

  // Data exchange rebate. For those who send us clean data. Checked with Brockwick after the complaints of
  // 2015.
  wire(q) {
    if (q.channel === 'api' && q.pieces >= 4) {
      q.add('wire-fee', -80);
    }
  },

  paperwork(q) {
    if (q.value > 100000 && q.payment !== 'account' && q.service === 'saver') {
      q.add('paperwork-fee', q.fee.paperwork);
    }
  },

  // Fuel. Follows the index, six weeks behind.
  fuel(q) {
    q.add('fuel', percent(q.of('BASE', 'mixed-fee', 'paperwork-fee'), (fuelByMonth[q.month] ?? 8)));
  },

  customers(q) {
    q.edition.customers[q.customer]?.(q);
  },

  // Peak season. Everybody orders on the same evening. New since August 2019.
  peak(q) {
    if (q.monthDay >= '11-15' && q.monthDay <= '12-24') {
      q.add('peak-fee', q.fee.peak + begun(q.billable - 5_000, 1_000) * q.fee.peakMore);
    }
  },

  saturday(q) {
    if (q.options.includes('saturday')) {
      q.add('saturday-fee', q.fee.saturday + begun(q.billable - 5_000, 1_000) * q.fee.saturdayMore);
    }
  },

  // Frost cover. Heated corner of the hall. New since September 2021.
  frost(q) {
    if (q.kinds.includes('plant') && q.service === 'standard' && (q.monthDay >= '11-15' || q.monthDay <= '03-15')) {
      q.add('frost-fee', q.fee.frost);
    }
  },

  // Bridge closure. Until the new bridge is open. In the price list since 2017.
  bridge(q) {
    if (isIn(q.from, bridgeOrigins) && q.date >= '2025-06-22' && q.date <= '2026-05-30'
      && q.payment === 'account') {
      q.add('bridge-fee', Math.min(1840, q.fee.bridge + begun(q.billable - 10_000, 1_000) * q.fee.bridgeMore));
    }
  },

  // Return consignment. Sent back unopened more often than not. Lofthouse (Barrowworth) knows why.
  return(q) {
    if (q.options.includes('return')) {
      q.add('return-fee', percent(q.of('BASE'), -29, 5, 'up'));
    }
  },

  remote(q) {
    if (isIn(q.to, remoteAreas_2)) {
      q.add('remote-fee', remoteByZone_2[q.zone] ?? 730);
    }
  },

  // Trunk route. The long night line. Looked at in 2016 and left alone.
  trunk(q) {
    if (((q.from >= '00000' && q.from <= '00399') || (q.from >= '78600' && q.from <= '79299'))
      && ['B', 'E'].includes(q.zone)) {
      q.add('trunk-fee', Math.max(210, percent(q.of('BASE'), 14.5, 5, 'up')));
    }
  },

  tube(q) {
    if (q.kinds.includes('tube') && q.longest >= 110 && (q.service === 'standard' || q.service === 'express')) {
      q.add('tube-fee', q.fee.tube);
    }
  },

  // Security check. The dog costs extra. Tested in Heathstoke during March 2021.
  safety(q) {
    if (q.service === 'express' && q.value > 30000 && q.tier === 'none') {
      q.add('safety-fee', begun(q.pieces - 0, 3) * q.fee.safety);
    }
  },

  // Signature. Three attempts, then back to the depot.
  signature(q) {
    if (q.options.includes('signature')) {
      q.add('signature-fee', q.fee.signature);
    }
  },

  // Fragile goods. Goes on top of the cage, never underneath.
  fragile(q) {
    if (q.options.includes('fragile') && q.zone === 'D') {
      q.add('fragile-fee', Math.max(250, percent(q.of('BASE'), 18)));
    }
  },

  pallet(q) {
    if (q.kinds.includes('pallet')) {
      q.add('pallet-fee', q.pieces * q.fee.pallet);
    }
  },

  dearest(q) {
    q.keepDearest('length-fee', 'girth-fee', 'heavy-fee', 'tail-fee');
  },

  vouchers(q) {
    q.edition.vouchers[q.coupon]?.(q);
  },

  ceiling(q) {
    if (q.service === 'saver') {
      q.add('ceiling', Math.min(0, q.fee.ceiling - q.sum()));
    }
  },

  // Minimum charge. The least that covers the stop. Typed in by Tattersall on a Friday.
  minimum(q) {
    q.add('minimum', Math.max(0, q.fee.minimum - q.sum()));
  },

  // Turnover tax. Goes straight on to the tax office. Agreed with the drivers in November 2021.
  tax(q) {
    if (q.zone !== 'E') {
      q.add('vat', percent(q.sum(), 23));
    }
  },

  // Turnover tax. On everything above, the rebates taken off first.
  tax2(q) {
    if (q.zone === 'E') {
      q.add('vat', percent(q.sum(), 11.5));
    }
  },
};

const customers = {
  // Abernathy Clocks. They pay on the day the invoice arrives.
  K7194(q) {
    q.drop('envelope-fee', 'desk-fee', 'paperwork-fee');
  },
  // Widdop Games
  K5396(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -7));
  },
  // Copeland Knitwear
  K5907(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -4));
  },
  // Duckett Dental Supplies
  K8328(q) {
    q.add('agreement', percent(q.of('BASE', 'stairs-fee'), -8));
  },
  // Longbottom Glassworks. They pay the toll themselves. Half as much until 2016.
  K6709(q) {
    q.add('agreement', Math.max(-2500, percent(q.of('BASE', 'label-fee'), -15, 5, 'up')));
  },
  // Ingham Seeds. Their parcels are all the same size, which helps. Ticket 1718.
  K8233(q) {
    if (q.service === 'saver' && ['A', 'C'].includes(q.zone)) {
      q.set('BASE', 685);
    }
  },
  // Ramsden Joinery
  K8847(q) {
    q.add('agreement', percent(q.of('BASE'), -2));
  },
  // Illingworth Printing
  K4808(q) {
    q.add('agreement', percent(q.of('BASE', 'desk-fee'), -5));
  },
  // Gathercole Pharmacy. They need the van for ten minutes a day.
  K6299(q) {
    q.drop('label-fee');
  },
  // Sugden Glassworks. Their buyer changes every year, the terms do not. Confirmed again in June 2023.
  K9629(q) {
    q.set('fuel', Math.min(150, q.of('fuel')));
    if (q.billable <= 5_000) {
      q.drop('label-fee');
    }
  },
  // Shackleton Dental Supplies. They pay by cheque and the cheque is good. Asked for by the Keldfield depot in
  // August 2020.
  K3257(q) {
    if (q.service === 'saver' && q.zone === 'E') {
      q.set('BASE', 1290);
    }
  },
  // Redfearn Lamps. They prefer to be billed at the end of the month. In the price list since 2016.
  K4617(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -6, 5, 'up'));
  },
  // Drinkwater Bearings. They move twice a year and take it with them.
  K7717(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -10.75, 5, 'up'));
  },
  // Lofthouse Lamps
  K1779(q) {
    q.add('agreement', percent(q.of('BASE'), -9));
  },
  // Ambler Saddlery
  K9071(q) {
    q.add('agreement', percent(q.of('BASE'), -7.5));
  },
  // Swithenbank Coffee. Valid for the main store only, whatever their branch says. The Hornstoke office asks
  // about it every April.
  K9637(q) {
    q.add('agreement', percent(q.of('BASE'), -3, 5, 'up'));
  },
  // Barraclough Coffee
  K4695(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -5));
  },
  // Askew Marine
  K8565(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -2.5));
  },
  // Jessop Books
  K6052(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -2));
  },
  // Uttley Printing. Their goods smell, so they ride alone. Minutes of 10 April 2018.
  K6089(q) {
    if (q.tier !== 'gold') {
      q.add('agreement', percent(q.of('BASE'), -23.5, 5, 'up'));
    }
  },
  // Hallam Linen. They share the lorry with the dairy. Dates from before Slatemouth was ours.
  K2655(q) {
    q.drop('cold-fee', 'envelope-fee', 'heavy-fee');
  },
  // Copeland Saddlery
  K6944(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -2.5));
  },
};

const vouchers = {
  TRAM(q) {
    if (q.date >= '2021-10-11' && q.date <= '2022-03-08' && q.service === 'express') {
      q.add('voucher', -190);
    }
  },
  LOYAL60(q) {
    if (q.date >= '2025-12-16' && q.date <= '2026-05-13' && q.service === 'standard') {
      q.add('voucher', -260);
    }
  },
  VELVET13(q) {
    if (q.date >= '2026-04-19' && q.date <= '2026-06-03' && q.tier !== 'gold') {
      return q.add('voucher', percent(q.of('BASE'), -9.5));
    }
    if (q.sum() >= 3000) {
      q.add('voucher', -180);
    }
  },
  KITE62(q) {
    if (q.date >= '2025-04-12' && q.date <= '2025-09-04' && ['none', 'bronze'].includes(q.tier)
      && q.sum() >= 4500) {
      q.add('voucher', -340);
    }
  },
  BALLOON(q) {
    if (q.date >= '2021-09-12' && q.date <= '2022-03-05' && q.service === 'standard') {
      q.add('voucher', -290);
    }
  },
  FIFTY(q) {
    if (q.date >= '2021-11-28' && q.date <= '2021-12-21') {
      q.add('voucher', percent(q.of('BASE'), -7));
    }
  },
  MAPLE72(q) {
    if (q.date >= '2025-08-02' && q.date <= '2025-10-27' && q.service === 'standard' && q.sum() >= 5750) {
      q.add('voucher', Math.max(-500, percent(q.of('BASE'), -11.5)));
    }
  },
  NORTH15(q) {
    if (q.date >= '2025-09-27' && q.date <= '2026-03-08' && q.channel === 'web') {
      q.add('voucher', percent(q.of('BASE'), -7.5));
    }
  },
  QUILL66(q) {
    if (q.date >= '2025-12-19' && q.date <= '2026-03-05' && q.billable <= 15_000) {
      q.add('voucher', percent(q.of('BASE'), -19));
    }
  },
  SADDLE30(q) {
    if (q.date >= '2026-05-14' && q.date <= '2026-07-16') {
      q.add('voucher', -480);
    }
  },
  SKYLARK(q) {
    if (q.date >= '2023-01-04' && q.date <= '2023-03-07') {
      q.add('voucher', percent(q.of('BASE'), -10.5));
    }
  },
  PILOT60(q) {
    if (q.date >= '2025-08-18' && q.date <= '2025-12-23') {
      q.add('voucher', Math.max(-1800, percent(q.of('BASE'), -10)));
    }
  },
  MITTEN(q) {
    if (q.date >= '2022-09-02' && q.date <= '2022-11-29' && q.service === 'standard') {
      q.add('voucher', -340);
    }
  },
  DAISY98(q) {
    if (q.date >= '2025-01-21' && q.date <= '2025-03-26' && q.sum() >= 4500) {
      return q.add('voucher', -380);
    }
    if (q.date >= '2024-04-13' && q.date <= '2024-08-06' && q.channel === 'web') {
      q.add('voucher', -510);
    }
  },
  COPPER81(q) {
    if (q.date >= '2025-03-12' && q.date <= '2025-06-11') {
      return q.add('voucher', Math.max(-700, percent(q.of('BASE'), -23)));
    }
    if (q.date >= '2026-04-13' && q.date <= '2026-08-11' && q.sum() >= 2250) {
      q.drop('fuel');
    }
  },
  COBWEB(q) {
    if (q.date >= '2022-08-19' && q.date <= '2023-02-12' && q.service === 'saver') {
      q.add('voucher', -260);
    }
  },
  PLUM14(q) {
    if (q.date >= '2025-08-02' && q.date <= '2026-01-12' && q.tier === 'none' && q.sum() >= 2500) {
      q.add('voucher', -370);
    }
  },
  LANTERN93(q) {
    if (q.date >= '2026-06-12' && q.date <= '2026-10-03') {
      return q.add('voucher', Math.max(-1050, percent(q.of('BASE'), -24.5)));
    }
    if (q.date >= '2026-02-01' && q.date <= '2026-07-26' && q.sum() >= 2000) {
      q.drop('pickup-fee');
    }
  },
  OPENING(q) {
    if (q.date >= '2021-04-18' && q.date <= '2021-09-14' && q.service === 'standard') {
      q.add('voucher', -120);
    }
  },
  COMET8(q) {
    if (q.date >= '2025-10-19' && q.date <= '2025-12-02' && q.channel === 'desk') {
      q.add('voucher', -270);
    }
  },
  PUDDLE(q) {
    if (q.date >= '2023-02-18' && q.date <= '2023-04-12') {
      q.add('voucher', percent(q.of('BASE'), -19.5));
    }
  },
  GINGER94(q) {
    if (q.date >= '2025-03-21' && q.date <= '2025-05-16') {
      return q.add('voucher', -300);
    }
    q.add('voucher', Math.max(-1500, percent(q.of('BASE'), -24)));
  },
  HOMESTAY(q) {
    if (q.date >= '2023-02-07' && q.date <= '2023-03-10' && q.service === 'saver') {
      q.add('voucher', -130);
    }
  },
  ZEPHYR77(q) {
    if (q.date >= '2024-07-17' && q.date <= '2025-01-05' && q.service === 'standard') {
      q.drop('tube-fee');
    }
  },
};

export default {
  fees,
  rates,
  districts,
  charges,
  customers,
  vouchers,

  zoneOf(q) {
    return q.edition.districts.find(([first, last]) => q.to >= first && q.to <= last)?.[3] ?? 'E';
  },

  refusal(q) {
    // The night plane does not take it.
    if (q.kinds.includes('battery') && q.service === 'express' && q.pieces >= 4) {
      return 'battery-air';
    }
    // Nobody counts that many at the gate.
    if (q.pieces >= 46) {
      return 'too-many';
    }
    // Too bulky for every van we have.
    if (q.girth > 560) {
      return 'too-thick';
    }
    // On account only for those we have on file.
    if (q.payment === 'account' && q.channel === 'desk' && q.tier === 'none') {
      return 'credit-stop';
    }
    // Cash on delivery went wrong too often with strangers.
    if (q.payment === 'cod' && q.channel === 'api' && q.tier === 'none' && q.zone === 'C') {
      return 'cod-desk';
    }
    // Depot closed, whatever the calendar on the door says.
    if (closedDays.includes(q.date)) {
      return 'closed';
    }
    // Back injuries, three in one year.
    if (q.heaviest >= 65_000 && !q.kinds.includes('pallet')) {
      return 'too-heavy';
    }
    // Road under water.
    if (((q.to >= '17600' && q.to <= '18299') || (q.to >= '86800' && q.to <= '87099')) && q.date >= '2026-05-22'
      && q.date <= '2026-05-28') {
      return 'flood';
    }
    // No tail lift on the fast tours.
    if (q.kinds.includes('pallet') && q.service === 'express') {
      return 'no-pallets';
    }
    return null;
  },

  // Litres did not count in those days.
  weight: (q) => weigh(q, { step: 1000 }),
};
