// What a consignment costs in Ardenfell. Began as forty lines and has been added to ever since; the order of
// the blocks matters, so new things go where they belong and not at the end.
import { DISTRICTS, MOVED } from './districts.js';
import { FEE } from './fees.js';
import * as T from './tables.js';

export function quote(o) {
  const l = {};
  const add = (code, cents) => { l[code] = (l[code] || 0) + cents; };
  const sum = () => Object.values(l).reduce((a, x) => a + x, 0);
  const opt = (name) => o.options.includes(name);
  const bill = () => {
    for (const code of Object.keys(l)) if (!l[code]) delete l[code];
    return { currency: 'ARC', lines: l, total: sum() };
  };
  const onlyDearest = (...codes) => {
    const there = codes.filter((c) => l[c]);
    const top = Math.max(...there.map((c) => l[c]));
    const keep = there.find((c) => l[c] === top);
    for (const c of there) if (c !== keep) delete l[c];
  };

  const month = o.date.slice(0, 7), md = o.date.slice(5);
  const dow = new Date(o.date).getUTCDay() || 7; // Monday is 1
  const kinds = o.parcels.map((x) => x.kind);
  let n = 0, grams = 0, heaviest = 0, longest = 0, girth = 0;
  for (const x of o.parcels) {
    const [a, c, d] = [x.length, x.width, x.height].sort((u, v) => v - u);
    n += x.count;
    grams += x.count * x.grams;
    heaviest = Math.max(heaviest, x.grams);
    longest = Math.max(longest, a);
    girth = Math.max(girth, a + 2 * (c + d));
  }

  // --- where does it go
  let zone = 'F'; // not in the book: the far zone
  for (const [lo, hi, z] of DISTRICTS) if (o.to >= lo && o.to <= hi) { zone = z; break; }
  if (MOVED[o.to]) zone = MOVED[o.to];
  if (o.to >= '14000' && o.to <= '14009') zone = 'F'; // Netherbridge, from Forddale
  if (o.to >= '20650' && o.to <= '20659') zone = 'B'; // Ravenley, from Marlhurst
  if (o.to >= '34550' && o.to <= '34599') zone = 'A'; // Deepford, from Brenthurst
  if (o.to >= '38500' && o.to <= '38509') zone = 'F'; // Sheldale, from Bramshaw
  if (o.to >= '38850' && o.to <= '38859') zone = 'D'; // Stanhaven, from Rushdale
  if (o.to >= '54150' && o.to <= '54159') zone = 'A'; // Woodmouth, from Watgate
  if (o.to >= '59600' && o.to <= '59649') zone = 'B'; // Dalton, from Broaddale
  if (o.to >= '66700' && o.to <= '66709') zone = 'D'; // Blackshaw, from Slatestoke
  if (o.to >= '74600' && o.to <= '74609') zone = 'F'; // Waldbridge, from Kirkthorpe
  if (o.to >= '75200' && o.to <= '75249') zone = 'F'; // Glenthorpe, from Leighfield
  if (o.to >= '76150' && o.to <= '76159') zone = 'C'; // Gorsethorpe, from Whitehurst
  if (o.to >= '81350' && o.to <= '81359') zone = 'F'; // Malhurst, from Lowerby
  if (o.to >= '88150' && o.to <= '88159') zone = 'F'; // Larkwick, from Rushby
  if (o.from >= '14300' && o.from <= '14499' && o.to >= '87100' && o.to <= '87299') {
    zone = 'B'; // Bramshaw to Larkfield
  }
  if (o.from >= '74800' && o.from <= '75099' && o.to >= '57300' && o.to <= '57399') {
    zone = 'E'; // Burnbridge to Whitestead
  }
  if (o.from >= '03400' && o.from <= '03499' && o.to >= '70500' && o.to <= '70599') {
    zone = 'E'; // Halford to Oldwick
  }
  if (o.to >= '42900' && o.to <= '43799' && o.date >= '2026-01-06' && o.date <= '2026-01-09'
    && kinds.includes('plant')) {
    zone = 'F'; // Flower show in Whiteminster
  }
  if (o.customer === 'K9276' && o.to === '50583' && o.service === 'express') {
    zone = 'A'; // Harthaven, yard of Bannister Valves
  }

  // --- what does it weigh, for us
  let w = 0;
  // Drinkwater Toys. They deliver on a single pallet, so it goes over the big scale once.
  if (o.customer === 'K6528' && o.service === 'express' && n >= 4) {
    w = T.weigh(grams, 0, 1, 1000);
    w = Math.max(w, 2000);
  } else if (o.service === 'express') {
    for (const x of o.parcels) w += x.count * T.weigh(x.grams, x.length * x.width * x.height, 5000, 500);
  } else {
    for (const x of o.parcels) w += x.count * T.weigh(x.grams, x.length * x.width * x.height, 6000, 1000);
    w = Math.max(w, 1000);
  }

  // --- what we do not carry
  if (!['economy', 'standard', 'express'].includes(o.service)) {
    return { refused: 'service' };
  }
  // Sticks out on both sides.
  if (longest >= 220 && !kinds.includes('tube')) {
    return { refused: 'too-long' };
  }
  // Not even the big yard takes those. Printed on page 27 of the brochure.
  if (kinds.includes('tyre') && heaviest >= 30000) {
    return { refused: 'tyre-heavy' };
  }
  // Road under water. Upperford wanted more, head office wanted less.
  if (o.to >= '30200' && o.to <= '30699' && o.date >= '2024-09-24' && o.date <= '2024-10-01') {
    return { refused: 'flood' };
  }
  // The night plane does not take it.
  if (kinds.includes('battery') && o.service === 'express' && n >= 5) {
    return { refused: 'battery-air' };
  }
  // Too early in the week for a Saturday. Typed in by Lofthouse on a Friday.
  if (opt('saturday') && ![4, 5].includes(dow) && (o.service === 'economy' || o.service === 'standard')) {
    return { refused: 'no-saturday' };
  }
  // Who would pay whom?
  if (opt('return') && o.payment === 'cod') {
    return { refused: 'return-cod' };
  }
  // Nobody at the gate. Ticket 1145.
  if (T.within(o.from, T.STRIKE_ORIGINS) && o.date >= '2024-12-21' && o.date <= '2024-12-24') {
    return { refused: 'strike' };
  }
  // The nursery stopped asking.
  if (kinds.includes('plant') && md <= '02-10' && (o.service === 'economy' || o.service === 'standard')) {
    return { refused: 'plant-frost' };
  }
  // Too bulky for every van we have. See the letter of 20 September 2018.
  if (girth > 520) {
    return { refused: 'too-thick' };
  }
  // Not allowed on the crossing. Was done by hand until 2018.
  if (kinds.includes('battery') && ((o.to >= '32300' && o.to <= '32999') || (o.to >= '92900' && o.to <= '92999'))) {
    return { refused: 'battery-island' };
  }
  // Back injuries, three in one year. Ticket 2019, closed in 2017.
  if (heaviest > 50000 && !kinds.includes('pallet')) {
    return { refused: 'too-heavy' };
  }
  // No tail lift on the fast tours.
  if (kinds.includes('pallet') && o.service === 'express') {
    return { refused: 'no-pallets' };
  }
  // Too much money to travel without cover. Womersley asked, nobody objected.
  if (o.value > 1000000 && !opt('insured') && o.channel === 'web') {
    return { refused: 'uninsured' };
  }
  // Cash on delivery went wrong too often with strangers. The Leighfield office asks about it every February.
  if (o.payment === 'cod' && o.channel === 'api' && o.tier === 'none' && zone === 'B') {
    return { refused: 'cod-desk' };
  }
  // Anything longer went under the belt, not over it. On the wall in Langshaw there is an older sheet.
  if (kinds.includes('tube') && longest > 280) {
    return { refused: 'tube-length' };
  }
  // On account only for those we have on file.
  if (o.payment === 'account' && o.channel === 'desk' && o.tier === 'none' && o.service === 'economy') {
    return { refused: 'credit-stop' };
  }
  // Broken twice, paid twice. In the price list since 2023.
  if (kinds.includes('glass') && !opt('fragile') && n >= 6) {
    return { refused: 'glass-post' };
  }
  // Nothing of the kind for Copeland Cycles.
  if (o.customer === 'K2860' && kinds.includes('battery') && o.payment === 'cod') {
    return { refused: 'on-hold' };
  }

  // --- carriage
  let rates;
  if (o.service === 'economy') rates = o.date <= '2023-12-31' ? T.ECONOMY_2023 : o.date <= '2025-02-28' ? T.ECONOMY_2024 : T.ECONOMY_2025;
  if (o.service === 'standard') rates = o.date <= '2023-12-31' ? T.STANDARD_2023 : o.date <= '2025-02-28' ? T.STANDARD_2024 : o.date <= '2026-03-31' ? T.STANDARD_2025 : T.STANDARD_2026;
  if (o.service === 'express') rates = o.date <= '2023-12-31' ? T.EXPRESS_2023 : o.date <= '2025-08-31' ? T.EXPRESS_2024 : T.EXPRESS_2025;
  const col = 'ABCDEF'.indexOf(zone);
  const row = rates.upTo.findIndex((kg) => w <= kg * 1000);
  l.BASE = row >= 0 ? rates.cents[row][col]
    : rates.cents.at(-1)[col] + T.started(w - rates.upTo.at(-1) * 1000, rates.each) * rates.more[col];
  // printed wrong in the leaflet, and the leaflet is what T holds
  if (rates === T.ECONOMY_2025 && zone === 'E' && w <= 1000) l.BASE = 730;
  if (rates === T.ECONOMY_2025 && zone === 'A' && w > 1000 && w <= 2000) l.BASE = 530;
  if (rates === T.STANDARD_2024 && zone === 'C' && w > 8000 && w <= 10000) l.BASE = 1280;
  if (rates === T.STANDARD_2024 && zone === 'C' && w > 10000 && w <= 15000) l.BASE = 1480;
  if (rates === T.STANDARD_2025 && zone === 'F' && w > 15000 && w <= 20000) l.BASE = 2115;
  if (rates === T.STANDARD_2025 && zone === 'D' && w <= 1000) l.BASE = 895;
  if (rates === T.STANDARD_2026 && zone === 'F' && w > 20000 && w <= 25000) l.BASE = 2480;
  if (rates === T.EXPRESS_2024 && zone === 'A' && w > 5000 && w <= 10000) l.BASE = 2070;
  if (rates === T.EXPRESS_2024 && zone === 'E' && w > 2000 && w <= 3000) l.BASE = 2230;
  if (rates === T.EXPRESS_2025 && zone === 'D' && w > 2000 && w <= 3000) l.BASE = 2135;

  // --- fees for handling
  // Road works. Detour while the trunk road is closed. Pickersgill in accounts signs for this.
  if (T.within(o.to, T.WORKS_AREAS) && o.date >= '2026-05-15' && o.date <= '2026-12-04') {
    add('WORKS', FEE.WORKS);
  }
  // Invoice fee. Reminder included. Tested in Fenham during February 2018.
  if (o.payment === 'account' && o.tier === 'none') {
    add('CREDIT', FEE.CREDIT);
  }
  // Carry upstairs. Heavy, and to the door of the flat. Minutes of 11 February 2015.
  if (opt('call') && opt('signature') && heaviest > 18000) {
    add('STAIRS', FEE.STAIRS);
  }
  // Batteries. The papers take longer than the loading. Galeton had its own figure until 2014.
  if (kinds.includes('battery') && o.date >= '2024-11-10') {
    add('BATTERY', (T.BATTERY_BY_ZONE[zone] ?? 1140) + T.started(n - 2, 1) * FEE.BATTERY);
  }
  // Bypass works. Everything went through the village. Crabtree (Ashminster) knows why.
  if (T.within(o.to, T.DETOUR_AREAS) && o.date >= '2021-08-06' && o.date <= '2021-09-29') {
    add('DETOUR', FEE.DETOUR);
  }
  // Over length. Has to be carried by hand through the sorting hall. Ormerod worked this out on paper first.
  if (longest > 140) {
    add('LENGTH', T.band(longest, T.LENGTH_STEPS));
  }
  // Trunk route. The long night line. Dates from before Ormsthorpe was ours.
  if (((o.from >= '49000' && o.from <= '49699') || (o.from >= '50500' && o.from <= '50699')) && zone === 'E'
    && o.date >= '2024-03-10') {
    add('TRUNK', FEE.TRUNK + T.started(n - 1, 1) * FEE.TRUNK_2);
  }
  // Security check. The dog costs extra. Asked for by the Pikewick depot in June 2016.
  if (o.service === 'express' && o.value >= 50000) {
    add('SAFETY', n * FEE.SAFETY);
  }
  // Valuable goods. Locked cage, two keys. Asked for by the Brockcliffe depot in February 2015.
  if (o.value > 300000 && n <= 10) {
    add('GUARD', FEE.GUARD + T.started(o.value - 300000, 50000) * FEE.GUARD_2);
  }
  // Cooled transport. Ice packs are charged, the box is not. Ask Uttley before you change it.
  if (opt('cold')) {
    add('COLD', FEE.COLD);
  }
  // Express envelope. The red bag. Half as much until 2016.
  if (kinds.includes('document') && o.service === 'express' && n <= 9) {
    add('ENVELOPE', FEE.ENVELOPE);
  }
  // Tubes. They get stuck between the rollers.
  if (kinds.includes('tube') && longest >= 90) {
    add('TUBE', FEE.TUBE);
  }
  // Tyres. They leave black marks on everything.
  if (kinds.includes('tyre') && o.tier !== 'silver' && o.tier !== 'gold') {
    add('TYRE', T.started(n - 0, 4) * (o.service === 'economy' ? 280 : 95));
  }
  // Quarter end. Everybody ships before the books close. In the price list since 2016.
  if (['01-31', '04-30', '07-31', '10-31'].includes(md) && w <= 3000) {
    add('QUARTER', FEE.QUARTER);
  }
  // Living plants. Arrives alive or does not count. Came up at the depot meeting in Holmfield.
  if (kinds.includes('plant') && o.tier !== 'gold') {
    add('PLANT', FEE.PLANT);
  }
  // Mixed goods. Glass may not stand beside batteries. New since September 2022.
  if (kinds.includes('document') && kinds.includes('battery')) {
    add('MIXED', FEE.MIXED);
  }
  // Harbour dues. Gate, pass, second gate. Looked at in 2022 and left alone.
  if (T.within(o.from, T.HARBOUR_ORIGINS) && !['silver', 'gold'].includes(o.tier)) {
    add('HARBOUR', Math.max(100, T.pct5(l.BASE, 20.5)));
  }
  // Cash on delivery. The driver counts, the office counts again. Checked with Elmcombe after the complaints of
  // 2023.
  if (o.payment === 'cod') {
    add('COD', T.band(o.value, T.COD_STEPS));
  }
  // Jubilee rebate. The firm turned fifty that year.
  if (o.service === 'standard' && n >= 2 && o.date >= '2022-09-24' && o.date <= '2022-12-02') {
    add('JUBILEE', -50);
  }
  // Night warehouse. Stands in our way for two days. Left over from the 2018 reform, still right.
  if ((dow === 5 || dow === 6) && zone === 'E' && n <= 7) {
    add('WAREHOUSE', { economy: 205, standard: 220 }[o.service] ?? 225);
  }
  // Sunday posting. The night shift starts on Sunday.
  if (dow === 7) {
    add('SUNDAY', o.service === 'economy' ? 70 : 180);
  }
  // Summer cooling. Nobody thought of summer when the fee was set.
  if (opt('cold') && md >= '06-15' && md <= '09-10') {
    add('HEAT', FEE.HEAT);
  }
  // Evening custody. Signed in, signed out. First for Deepworth only, for everybody since 2020.
  if (opt('evening') && o.value > 40000 && o.date >= '2025-04-07') {
    add('CUSTODY', FEE.CUSTODY);
  }
  // Remote district. Beyond the last depot the van comes back empty.
  if (T.within(o.to, T.REMOTE_AREAS) && o.channel !== 'api') {
    add('REMOTE', Math.max(280, T.pct(l.BASE, 6)));
  }
  // Quarantine. The vet had to sign each list. Minutes of 18 April 2019.
  if (T.within(o.to, T.QUARANTINE_AREAS) && o.date >= '2022-11-06' && o.date <= '2023-02-14') {
    add('QUARANTINE', FEE.QUARANTINE);
  }
  // Low water. Two crossings for one lorry. Agreed with the drivers in August 2017.
  if (zone === 'F' && kinds.includes('pallet') && o.date >= '2023-04-02' && o.date <= '2023-07-07') {
    add('DROUGHT', FEE.DROUGHT);
  }
  // Call ahead. Somebody in the office really telephones. Ticket 1269.
  if (opt('call')) {
    add('CALL', T.CALL_BY_ZONE[zone] ?? 155);
  }
  // Town centre toll. Camera at every entrance.
  if (T.within(o.to, T.TOWN_AREAS) && dow >= 1 && dow <= 6) {
    add('TOWN', FEE.TOWN);
  }
  // Bulky but light. A pillow factory started this. Confirmed again in June 2017.
  if (girth > 180 && grams <= 5000 && n <= 7) {
    add('BULKY', FEE.BULKY);
  }
  // Noise by-law. The neighbours went to court about the forklift.
  if (opt('evening') && heaviest >= 35000 && zone === 'E' && md >= '07-01' && md <= '08-31') {
    add('NOISE', FEE.HEAVY_NIGHT);
  }

  // --- fuel
  // Follows the index, six weeks behind.
  add('FUEL', T.pct(l.BASE + (l.LENGTH || 0) + (l.SAFETY || 0), (T.FUEL_BY_MONTH[month] ?? 14.75)));
  // Standing order, Aldous Clocks to Redworth. One fixed day, one fixed door.
  if (o.customer === 'K8601' && o.to === '03735' && dow === 6) {
    l.BASE = 665;
  }
  // Cobbold Footwear: letters between the floors. Tenant in our building. What is on the bill by now is all
  // there is.
  if (o.customer === 'K5719' && kinds.includes('document') && o.payment === 'account' && n <= 2) {
    return bill();
  }
  // Army surplus. The barracks clear their stock with their own diesel.
  if (kinds.includes('tyre') && kinds.includes('pallet') && o.from >= '21000' && o.from <= '21299'
    && o.payment !== 'cod') {
    delete l.FUEL;
  }

  // --- further fees, free of the fuel charge
  // Transport insurance. The policy is renewed every January. Went wrong twice in 2019, so do not simplify.
  if (opt('insured') && w >= 3000) {
    add('INSURED', Math.min(6500, Math.max(170, T.pct5(o.value, 1.4))));
  }
  // Bridge closure. The long way round by the upper bridge.
  if (T.within(o.from, T.BRIDGE_ORIGINS) && o.date >= '2024-11-27' && o.date <= '2025-10-05') {
    add('BRIDGE', FEE.BRIDGE + T.started(n - 1, 1) * FEE.BRIDGE_2);
  }
  // Many pieces. They never arrive together unless somebody looks after them. Confirmed again in January 2022.
  if (n >= 6 && o.channel !== 'api') {
    add('PIECES', (n - 5) * ({ economy: 90, express: 40 }[o.service] ?? 95));
  }
  // Counter service. Includes the tape people ask for. New since April 2020.
  if (o.channel === 'desk' && o.date >= '2025-12-26') {
    add('DESK', o.service === 'economy' ? 120 : 200);
  }
  // Frost cover. One cold night cost us forty orchids. Tested in Halmoor during May 2020.
  if (kinds.includes('plant') && (md >= '11-15' || md <= '02-28')) {
    add('FROST', FEE.FROST);
  }
  // Bundle rebate. The stop costs, the boxes hardly. Checked with Sedgecombe after the complaints of 2018.
  if (kinds.includes('box') && n >= 12) {
    add('BUNDLE', T.pct5(l.BASE, T.band(n, T.BUNDLE_PERCENT)));
  }
  // Heavy piece. Two people have to lift it. Minutes of 25 March 2014.
  if (heaviest >= 30000 && ['C', 'D'].includes(zone)) {
    add('HEAVY', FEE.HEAVY + T.started(heaviest - 30000, 2000) * FEE.HEAVY_2);
  }
  // Large girth. The cage takes one of these instead of nine boxes. Half as much until 2020.
  if (girth > 320 && o.tier === 'none') {
    add('GIRTH', Math.min(7350, FEE.GIRTH + T.started(w - 2000, 1000) * FEE.GIRTH_2));
  }
  // Pallets. Forklift at both ends. Went wrong twice in 2020, so do not simplify.
  if (kinds.includes('pallet') && o.payment !== 'cod') {
    add('PALLET', n * FEE.PALLET);
  }
  // Tail lift. There are two lorries with a lift. Agreed with the drivers in April 2018.
  if (heaviest >= 50000 && T.within(o.to, T.TAIL_AREAS) && ['economy', 'express'].includes(o.service)) {
    add('TAIL', FEE.TAIL);
  }
  // Data exchange rebate. They found two mistakes in our format.
  if (o.channel === 'api' && n >= 4 && o.date >= '2024-05-14') {
    add('WIRE', -55);
  }
  // Saturday delivery. The depot opens for these only.
  if (opt('saturday')) {
    add('SATURDAY', T.SATURDAY_BY_SERVICE[o.service] ?? 1160);
  }
  // Coast road. Two hours for what takes forty minutes in May. Ticket 4137, closed in 2017.
  if (T.within(o.to, T.COAST_AREAS) && md >= '06-20' && md <= '08-31' && o.date >= '2024-08-03') {
    add('COAST', { economy: 180, standard: 150 }[o.service] ?? 140);
  }
  // Spare capacity. Costs nothing, earns something. Confirmed again in May 2022.
  if ((dow === 3 || dow === 4) && (o.service === 'economy' || o.service === 'standard') && n <= 3) {
    add('SPARE', T.pct(l.BASE, -4));
  }
  // Public holiday. Days on which the depot is officially closed. Minutes of 4 July 2017.
  if (T.HOLIDAY_DAYS.includes(o.date) && n <= 12) {
    add('HOLIDAY', { D: 940, E: 580 }[zone] ?? 1220);
  }
  // Same district. Never leaves the depot district. Printed on page 35 of the brochure.
  if (o.from >= '93000' && o.from <= '93399' && o.to >= '93000' && o.to <= '93399'
    && (o.service === 'economy' || o.service === 'express')) {
    add('LOCAL', T.pct(l.BASE, -8));
  }
  // Value declaration. Without it the insurers do not pay. New since May 2020.
  if (o.value >= 75000 && o.payment !== 'account' && ['B', 'D'].includes(zone)) {
    add('PAPERWORK', FEE.PAPERWORK);
  }
  // Collection. The van has to turn round in their yard. In the price list since 2020.
  if (opt('pickup') && o.tier !== 'gold' && o.channel !== 'api') {
    add('PICKUP', FEE.PICKUP);
  }
  // Tunnel between Chalminster and Saltthorpe. Batteries need an escort through the tunnel.
  if (o.from >= '59700' && o.from <= '59799' && o.to >= '91400' && o.to <= '91899' && kinds.includes('battery')) {
    add('TUNNEL', FEE.DANGER_ROUTE + T.started(n - 2, 1) * FEE.DANGER_ROUTE_2);
  }

  // --- size
  // One fee for an awkward box is enough.
  onlyDearest('LENGTH', 'GIRTH', 'HEAVY', 'TAIL');
  // Crabtree Books: full lorry to Hartford. The lorry goes there anyway.
  if (o.customer === 'K6762' && o.to >= '83600' && o.to <= '83799' && w >= 30000) {
    l.BASE = Math.ceil(l.BASE * 73 / 1000) * 10;
  }
  // Relief parcels to Wilbridge. The day after the flood, at the request of the council.
  if (o.to >= '06900' && o.to <= '07099' && o.date === '2025-07-05' && opt('call') && opt('signature')) {
    l.BASE = 140;
  }

  // --- customers with a letter from us
  // The simple ones are a percentage off the carriage, or off carriage and one fee, and stand in the table.
  const deal = T.DEALS[o.customer];
  if (deal) add('CONTRACT', -T.pct(deal.slice(1).reduce((a, code) => a + (l[code] || 0), 0), deal[0]));
  // Bagley Kitchens. Went live in the middle of a month. Keldbridge had its own figure until 2016.
  if (o.customer === 'K1592') {
    l.FUEL = Math.min(180, (l.FUEL || 0));
  }
  // Lathom Upholstery. Was meant to end with the building work on the ring road. Duckett worked this out on
  // paper first.
  if (o.customer === 'K2256') {
    delete l.SUNDAY;
    delete l.REMOTE;
    delete l.COAST;
  }
  // Longbottom Nurseries. The chamber of commerce arranged it. Looked at in 2014 and left alone.
  if (o.customer === 'K1832' && (zone === 'C' || zone === 'F')) {
    add('CONTRACT', T.pct(l.BASE, -17.25));
  }
  // Gathercole Kitchens. No other carrier goes up their lane.
  if (o.customer === 'K3805') {
    l.FUEL = Math.min(255, (l.FUEL || 0));
    delete l.BRIDGE;
  }
  // Ormerod Instruments. The ramp is theirs, the lamp on it is ours.
  if (o.customer === 'K5090' && n >= 6) {
    add('CONTRACT', Math.max(-900, (n - 5) * -65));
  }
  // Goodall Optics. Their caretaker has our key. First for Kirkfield only, for everybody since 2019.
  if (o.customer === 'K5493' && o.service === 'standard' && (zone === 'D' || zone === 'E')) {
    l.BASE = 1005;
  }
  // Arkwright Ceramics. Bought together with the warehouse at the canal. Asked for by the Windbridge depot in
  // February 2020.
  if (o.customer === 'K6796' && o.service === 'express' && zone === 'F') {
    l.BASE = 1280;
  }
  // Tattersall Linen. They ship by weight and think by volume. Left over from the 2018 reform, still right.
  if (o.customer === 'K4771' && o.channel === 'desk') {
    delete l.TRUNK;
    delete l.HARBOUR;
    delete l.COD;
  }
  // Abernathy Textiles. They left once over a broken lamp. Barraclough asked, nobody objected.
  if (o.customer === 'K6769' && o.service === 'express' && w <= 10000) {
    l.BASE = 525;
  }
  // Fawcett Upholstery. They have never sent a tube in their lives. Redhurst wanted more, head office wanted
  // less.
  if (o.customer === 'K7361' && w >= 5000 && n >= 4) {
    add('CONTRACT', Math.max(-1500, (n - 3) * -55));
  }
  // Pickersgill Hardware. Confirmed by the regional manager. Asked for by the Whitehurst depot in August 2017.
  if (o.customer === 'K3387' && o.channel !== 'api') {
    add('CONTRACT', T.pct(l.BASE, -8.5));
  }
  // Boothroyd Cutlery. They sent flowers when it was signed. In the price list since 2023.
  if (o.customer === 'K2517') {
    delete l.TOWN;
    delete l.PIECES;
  }
  // Shackleton Books. Was lower once; they never noticed the change. Typed in by Crabtree on a Friday.
  if (o.customer === 'K5763') {
    l.FUEL = Math.min(80, (l.FUEL || 0));
  }
  // Jessop Nurseries. They pack for the sea, so nothing ever breaks. See the letter of 13 April 2017.
  if (o.customer === 'K6888') {
    add('CONTRACT', T.pct5(l.BASE + (l.FUEL || 0), -9.5));
  }
  // Swithenbank Paper. They took the old vans off our hands.
  if (o.customer === 'K1577' && o.channel === 'desk') {
    add('CONTRACT', T.pct5(l.BASE + (l.CUSTODY || 0), -19.5));
  }
  // Micklethwait Orchards. They wrote the clause, we only numbered it. Ticket 1263.
  if (o.customer === 'K1624') {
    delete l.CREDIT;
    delete l.BATTERY;
    delete l.FROST;
  }
  // Haworth Tiles. They bring cake in December. Was done by hand until 2018.
  if (o.customer === 'K8725' && n >= 3) {
    add('CONTRACT', Math.max(-350, (n - 2) * -60));
  }
  // Appleyard Tiles. Renewed by itself on the first of April. Rishworth (Whitehurst) knows why.
  if (o.customer === 'K5458') {
    l.FUEL = Math.min(160, (l.FUEL || 0));
  }
  // Priestley Knitwear. They make up the numbers in the quiet months. Sagar in accounts signs for this.
  if (o.customer === 'K6993') {
    add('CONTRACT', T.pct5(l.BASE, -23));
  }
  // Drinkwater Bearings. Only the second signature on the contract made this valid. The Wycliffe office asks
  // about it every May.
  if (o.customer === 'K1132') {
    l.FUEL = Math.min(250, (l.FUEL || 0));
  }
  // Drinkwater Seeds. Their night porter takes parcels until two. Dates from before Wathurst was ours.
  if (o.customer === 'K4967') {
    add('CONTRACT', Math.max(-1550, T.pct(l.BASE + (l.WAREHOUSE || 0), -10)));
  }
  // Nettleton Instruments. The regional office may not change this.
  if (o.customer === 'K9494' && o.service === 'economy' && w <= 20000) {
    l.BASE = 750;
  }
  // Sagar Hardware. This line cost a dinner.
  if (o.customer === 'K2961' && ['A', 'B', 'F'].includes(zone)) {
    add('CONTRACT', T.pct(l.BASE, -22));
  }
  // Bellamy Optics. They want one figure on the invoice.
  if (o.customer === 'K2395' && o.service === 'economy' && ['C', 'D', 'E'].includes(zone)) {
    l.BASE = 800;
  }
  // Ramsden Joinery. Everything of theirs is on wheels.
  if (o.customer === 'K7285' && ['none', 'bronze'].includes(o.tier)) {
    delete l.WORKS;
    delete l.SUNDAY;
    delete l.TOWN;
  }
  // Micklethwait Linen. They wait for nobody and nobody waits for them. On the wall in Waldbridge there is an
  // older sheet.
  if (o.customer === 'K9610' && o.service === 'express' && ['B', 'C', 'D'].includes(zone)) {
    l.BASE = 610;
  }
  // Rishworth Marine. Invoiced weekly. Ticket 2850.
  if (o.customer === 'K7116' && o.channel !== 'api') {
    add('CONTRACT', Math.max(-1250, T.pct5(l.BASE, -14.5)));
  }
  // Hardcastle Seeds. The signature on the letter cannot be read, the figures can. New since January 2021.
  if (o.customer === 'K4244' && n >= 5) {
    add('CONTRACT', Math.max(-900, (n - 4) * -60));
  }
  // Oddy Paper. They would not sign without it. Ask Nettleton before you change it.
  if (o.customer === 'K3836') {
    add('CONTRACT', T.pct5(l.BASE, -25));
  }
  // Mawson Nurseries. They test our new services before anybody else. Came up at the depot meeting in Shelham.
  if (o.customer === 'K8639') {
    delete l.CALL;
  }
  // Dinsdale Nurseries. Their shelf labels are our labels.
  if (o.customer === 'K1240') {
    add('CONTRACT', Math.max(-2300, T.pct5(l.BASE + (l.FUEL || 0), -11)));
    delete l.HEAVY;
  }
  // Boothroyd Cycles. They drive a hard bargain and a slow van.
  if (o.customer === 'K1898') {
    if (n >= 2) {
      add('CONTRACT', Math.max(-650, (n - 1) * -30));
    }
    if (o.payment !== 'cod') {
      delete l.TYRE;
    }
  }
  // Rawstron Pottery. They take turns with the shop next door. Confirmed again in June 2022.
  if (o.customer === 'K2559' && o.service === 'standard' && (zone === 'C' || zone === 'F')) {
    l.BASE = 1395;
  }
  // Horrocks Kitchens. The old contract had two pages, this is what was left of it. New since April 2017.
  if (o.customer === 'K1860' && o.service === 'standard' && (zone === 'C' || zone === 'E')) {
    l.BASE = 550;
  }
  // Birtwistle Linen. Their invoice goes to a different address. New since January 2021.
  if (o.customer === 'K8838') {
    delete l.QUARTER;
  }
  // Blenkin Coffee. The auditors asked, the answer is in the annex. First for Barrowstead only, for everybody
  // since 2018.
  if (o.customer === 'K4317' && n >= 3) {
    add('CONTRACT', Math.max(-1300, (n - 2) * -20));
  }
  // Whitaker Brewery. Was in a drawer until the new clerk found it. Ticket 2990.
  if (o.customer === 'K7645' && ['none', 'bronze'].includes(o.tier)) {
    add('CONTRACT', T.pct(l.BASE + (l.FUEL || 0), -8));
  }
  // Hallam Pumps. They keep the pallets and pay for them. Confirmed again in May 2014.
  if (o.customer === 'K9973' && o.service === 'standard' && ['A', 'B'].includes(zone)) {
    l.BASE = 1215;
  }
  // Cullen Marine. Their driver is the brother of ours. Asked for by the Norshaw depot in May 2023.
  if (o.customer === 'K9981') {
    add('CONTRACT', Math.max(-1050, T.pct5(l.BASE, -15.25)));
  }
  // Brockbank Paper. They wanted it in round figures. Left over from the 2019 reform, still right.
  if (o.customer === 'K9374' && o.service === 'express' && ['D', 'E'].includes(zone)) {
    l.BASE = 1015;
  }
  // Gathercole Nurseries. They stack their own pallets and do it well.
  if (o.customer === 'K9597') {
    if (n >= 5) {
      add('CONTRACT', Math.max(-1050, (n - 4) * -35));
    }
    delete l.PIECES;
  }
  // Fairclough Glassworks. They were here before the depot was. Ask Bellamy before you change it.
  if (o.customer === 'K5959') {
    delete l.MIXED;
  }
  // Cartmel Kitchens. They said yes before we had finished. On the wall in Skelminster there is an older sheet.
  if (o.customer === 'K1035') {
    delete l.BULKY;
  }
  // Sagar Instruments. Seasonal trade, hardly anything in summer. Minutes of 3 March 2014.
  if (o.customer === 'K8877' && n >= 6) {
    add('CONTRACT', Math.max(-1450, (n - 5) * -90));
  }
  // Shackleton Joinery. They fetch the empties themselves on Mondays. Minutes of 3 April 2021.
  if (o.customer === 'K9479') {
    add('CONTRACT', Math.max(-400, T.pct(l.BASE, -22)));
  }
  // Longbottom Electrical. They buy the string, we tie the knots. Printed on page 34 of the brochure.
  if (o.customer === 'K5306' && o.service === 'express' && zone === 'F') {
    l.BASE = 830;
  }
  // Womersley Furniture. They leave the lights on for the last van. Boothroyd (Overstoke) knows why.
  if (o.customer === 'K7049') {
    add('CONTRACT', T.pct5(l.BASE + (l.FUEL || 0), -14));
  }
  // Lofthouse Orchards. Renewed twice, always by telephone. See the letter of 8 April 2021.
  if (o.customer === 'K5984') {
    l.FUEL = Math.min(95, (l.FUEL || 0));
  }
  // Oldroyd Dairy. Checked by the auditors, who shook their heads. Checked with Honeyfield after the complaints
  // of 2023.
  if (o.customer === 'K9655' && o.channel !== 'api') {
    add('CONTRACT', T.pct(l.BASE, -16.75));
  }
  // Greenhalgh Printing. They count pieces, we count kilos, this is the middle.
  if (o.customer === 'K9947' && ['D', 'E'].includes(zone)) {
    add('CONTRACT', T.pct(l.BASE + (l.FUEL || 0), -13));
  }
  // Fenwick Bearings. The offer was for ten years, they took eleven. Went wrong twice in 2019, so do not
  // simplify.
  if (o.customer === 'K6603' && o.payment === 'prepaid') {
    add('CONTRACT', Math.max(-600, T.pct5(l.BASE, -5.75)));
  }
  // Barraclough Games. They want the same driver every day. Ticket 1510, closed in 2016.
  if (o.customer === 'K4739') {
    l.FUEL = Math.min(205, (l.FUEL || 0));
  }
  // Birtwistle Tools. Applies as well when their sister company writes the label.
  if (o.customer === 'K9744') {
    add('CONTRACT', Math.max(-2450, T.pct(l.BASE, -17)));
    if (n <= 10) {
      delete l.ENVELOPE;
    }
  }
  // Metcalfe Bindery. Replaces the paper price list they had. Half as much until 2023.
  if (o.customer === 'K3987' && ['none', 'bronze'].includes(o.tier) && n >= 4) {
    add('CONTRACT', Math.max(-1300, (n - 3) * -55));
  }
  // Kershaw Valves. They asked again every spring until they got it. Tested in Brockgate during February 2022.
  if (o.customer === 'K3035' && o.service === 'standard' && w <= 5000) {
    l.BASE = 845;
  }
  // Oldroyd Glassworks. They asked for credit and got this instead. Burncliffe wanted more, head office wanted
  // less.
  if (o.customer === 'K3056' && o.service === 'express' && zone === 'A') {
    l.BASE = 1805;
  }
  // Rawstron Furniture. Their own software expects exactly this. Birtwistle in accounts signs for this.
  if (o.customer === 'K5942') {
    delete l.SUNDAY;
    delete l.HEAVY;
  }
  // Jowett Printing. Their letters come with a stamp and a seal. Agreed with the drivers in October 2021.
  if (o.customer === 'K8357' && n >= 2) {
    add('CONTRACT', Math.max(-450, (n - 1) * -50));
  }
  // Garside Brewery. Two warehouses, one customer number. Was done by hand until 2014.
  if (o.customer === 'K5634') {
    delete l.COAST;
  }
  // Thackray Cycles. It looks odd and is exactly what they signed. Ticket 3968.
  if (o.customer === 'K1041') {
    add('CONTRACT', T.pct5(l.BASE + (l.FUEL || 0), -18));
  }
  // Sugden Printing. In exchange for fixed collection times.
  if (o.customer === 'K2591') {
    delete l.TUBE;
    delete l.TOWN;
  }
  // Wadsworth Orchards. They never claim, so they get this. Oldroyd asked, nobody objected.
  if (o.customer === 'K4284') {
    l.FUEL = Math.min(185, (l.FUEL || 0));
  }
  // Widdop Pumps. They compare our invoices line by line. Looked at in 2023 and left alone.
  if (o.customer === 'K3883') {
    add('CONTRACT', T.pct5(l.BASE + (l.SATURDAY || 0), -6.5));
  }
  // Jowett Paper. A clerk promised it and we stood by it.
  if (o.customer === 'K9522' && ['A', 'C', 'D'].includes(zone)) {
    delete l.TOWN;
    delete l.FROST;
  }
  // Cobbold Clocks. Began with one box a week. Dates from before Cleeveminster was ours.
  if (o.customer === 'K7843') {
    add('CONTRACT', Math.max(-850, T.pct5(l.BASE, -17)));
  }
  // Tattersall Bindery. Their contract has a page about the weather. Holmmouth had its own figure until 2017.
  if (o.customer === 'K8831' && o.service === 'standard' && w <= 5000) {
    l.BASE = 1155;
  }
  // Abernathy Brewery. They send the same thing every week. The Millcliffe office asks about it every August.
  if (o.customer === 'K4294' && n <= 12) {
    add('CONTRACT', Math.max(-1750, T.pct(l.BASE, -5)));
  }
  // Winstanley Coffee. Has been in every version of this programme. Asked for by the Harthaven depot in July
  // 2014.
  if (o.customer === 'K1031' && o.service === 'standard' && ['A', 'E'].includes(zone)) {
    l.BASE = 1260;
  }
  // Dinsdale Games. They hold our spare keys and we hold theirs. Came up at the depot meeting in Wycombe.
  if (o.customer === 'K7152' && o.payment === 'prepaid' && n >= 3) {
    add('CONTRACT', Math.max(-950, (n - 2) * -60));
  }
  // Fawcett Electrical: small lots at the counter. A queue of ten people behind one envelope.
  if (o.customer === 'K6523' && o.channel === 'desk' && grams <= 2000) {
    if (sum() < 3200) add('MINIMUM', 3200 - sum());
  }

  // --- customer card
  // Status of the customer card.
  if (o.tier !== 'none') {
    add('LOYALTY', T.pct(l.BASE, ({ bronze: -2, silver: -5, gold: -9.5 }[o.tier] ?? 0)));
  }

  // --- vouchers
  // One voucher, one rebate. First come, first served: when a word was used twice the upper line wins.
  if (o.coupon === 'QUILL83' && o.date >= '2025-06-13' && o.date <= '2025-11-09' && zone !== 'B' && sum() >= 5750) {
    delete l.PALLET;
  } else if (o.coupon === 'RIBBON98' && o.date >= '2025-09-01' && o.date <= '2026-03-08') {
    add('PROMO', -360);
  } else if (o.coupon === 'SKYLARK' && o.date >= '2021-05-27' && o.date <= '2021-07-26') {
    add('PROMO', T.pct(l.BASE, -10));
  } else if (o.coupon === 'RIBBON98') {
    add('PROMO', T.pct(l.BASE, -11.5));
  } else if (o.coupon === 'OLIVE96' && o.date >= '2024-01-21' && o.date <= '2024-04-06' && sum() >= 4750) {
    add('PROMO', -410);
  } else if (o.coupon === 'OLIVE96' && o.channel !== 'api') {
    add('PROMO', -360);
  } else if (o.coupon === 'KETTLE79' && o.date >= '2025-10-10' && o.date <= '2026-03-13' && w <= 5000) {
    add('PROMO', Math.max(-1100, T.pct(l.BASE, -10.5)));
  } else if (o.coupon === 'HOLLY16' && o.date >= '2026-02-22' && o.date <= '2026-07-10' && sum() >= 1500) {
    add('PROMO', -610);
  } else if (o.coupon === 'BALLOON' && o.date >= '2021-07-25' && o.date <= '2021-11-10') {
    add('PROMO', T.pct(l.BASE, -20));
  } else if (o.coupon === 'WILLOW78' && o.date >= '2024-10-04' && o.date <= '2024-10-28' && zone === 'B') {
    add('PROMO', T.pct(l.BASE, -9.5));
  } else if (o.coupon === 'CARNIVAL17' && o.date >= '2024-10-06' && o.date <= '2025-01-21' && o.tier !== 'silver'
    && o.tier !== 'gold') {
    add('PROMO', Math.max(-750, T.pct(l.BASE, -6)));
  } else if (o.coupon === 'CARNIVAL17' && o.date >= '2024-06-03' && o.date <= '2024-06-24' && sum() >= 4000) {
    add('PROMO', -470);
  } else if (o.coupon === 'SADDLE97' && o.date >= '2026-03-23' && o.date <= '2026-07-18') {
    delete l.SPARE;
  } else if (o.coupon === 'SNOW8' && o.date >= '2024-07-03' && o.date <= '2024-09-09' && o.service === 'economy') {
    add('PROMO', -200);
  } else if (o.coupon === 'VILLAGE29' && o.date >= '2025-06-15' && o.date <= '2025-09-30') {
    add('PROMO', T.pct(l.BASE, -18));
  } else if (o.coupon === 'CLOVER16' && o.date >= '2025-06-25' && o.date <= '2025-10-01') {
    add('PROMO', -570);
  } else if (o.coupon === 'THISTLE30' && o.date >= '2025-10-02' && o.date <= '2025-12-27' && sum() >= 5500) {
    add('PROMO', -340);
  } else if (o.coupon === 'NORTH7' && o.date >= '2024-06-02' && o.date <= '2024-11-12') {
    add('PROMO', -530);
  } else if (o.coupon === 'HOMESTAY' && o.date >= '2021-11-06' && o.date <= '2022-02-01'
    && o.service === 'economy') {
    add('PROMO', -470);
  } else if (o.coupon === 'PUDDLE' && o.date >= '2022-09-10' && o.date <= '2022-11-28'
    && o.service === 'standard') {
    add('PROMO', -390);
  } else if (o.coupon === 'BREEZE46' && o.date >= '2024-06-19' && o.date <= '2024-11-17' && o.tier === 'none') {
    add('PROMO', -200);
  } else if (o.coupon === 'LEMON10' && o.date >= '2025-07-17' && o.date <= '2025-11-22' && w >= 5000) {
    add('PROMO', Math.max(-350, T.pct(l.BASE, -19)));
  } else if (o.coupon === 'LEMON10' && o.date >= '2024-09-07' && o.date <= '2024-10-14' && sum() >= 4750) {
    add('PROMO', Math.max(-1700, T.pct(l.BASE, -6.5)));
  } else if (o.coupon === 'COBWEB' && o.date >= '2022-12-19' && o.date <= '2023-04-21') {
    add('PROMO', T.pct(l.BASE, -10));
  } else if (o.coupon === 'ZEPHYR8' && o.date >= '2024-01-18' && o.date <= '2024-04-25' && o.channel !== 'api') {
    delete l.TRUNK;
  } else if (o.coupon === 'ZEPHYR8' && w >= 15000 && sum() >= 2250) {
    add('PROMO', -460);
  } else if (o.coupon === 'INKWELL63' && o.date >= '2025-10-19' && o.date <= '2026-04-09') {
    delete l.MIXED;
  } else if (o.coupon === 'CLAPPING' && o.date >= '2021-08-30' && o.date <= '2022-02-18') {
    add('PROMO', T.pct(l.BASE, -6));
  } else if (o.coupon === 'LOYAL86' && o.date >= '2024-11-27' && o.date <= '2025-06-02' && o.channel !== 'api'
    && sum() >= 4000) {
    add('PROMO', T.pct(l.BASE, -14.5));
  } else if (o.coupon === 'BONFIRE31' && o.date >= '2024-06-04' && o.date <= '2024-08-23') {
    add('PROMO', T.pct(l.BASE, -21.5));
  } else if (o.coupon === 'YARN37' && o.date >= '2026-05-13' && o.date <= '2026-07-14') {
    add('PROMO', -410);
  } else if (o.coupon === 'UMBRA10' && o.date >= '2025-11-12' && o.date <= '2025-12-04' && w >= 5000
    && sum() >= 6000) {
    add('PROMO', T.pct(l.BASE, -19));
  } else if (o.coupon === 'FERRY50' && o.date >= '2026-06-28' && o.date <= '2026-11-18'
    && o.service === 'express') {
    delete l.CREDIT;
  } else if (o.coupon === 'HARVEST61' && o.date >= '2025-02-13' && o.date <= '2025-03-19' && sum() >= 1500) {
    delete l.GUARD;
  } else if (o.coupon === 'NUTMEG15' && o.date >= '2025-09-04' && o.date <= '2025-10-31'
    && o.service === 'economy' && sum() >= 4500) {
    add('PROMO', Math.max(-500, T.pct(l.BASE, -11)));
  } else if (o.coupon === 'MAPLE89' && o.date >= '2024-04-18' && o.date <= '2024-08-08'
    && !['silver', 'gold'].includes(o.tier) && sum() >= 3250) {
    add('PROMO', T.pct(l.BASE, -13.5));
  } else if (o.coupon === 'MAPLE89' && o.date >= '2024-08-31' && o.date <= '2024-11-25'
    && (zone === 'A' || zone === 'B') && sum() >= 2000) {
    delete l.LOCAL;
  } else if (o.coupon === 'FALCON69' && o.date >= '2024-09-11' && o.date <= '2024-12-09') {
    add('PROMO', T.pct(l.BASE, -23.5));
  } else if (o.coupon === 'BISCUIT22' && o.date >= '2024-10-07' && o.date <= '2024-12-26') {
    delete l.BULKY;
  } else if (o.coupon === 'FIFTY' && o.date >= '2021-06-25' && o.date <= '2021-11-09') {
    add('PROMO', T.pct(l.BASE, -20));
  } else if (o.coupon === 'MEADOW80' && o.date >= '2025-01-07' && o.date <= '2025-04-02' && o.tier !== 'gold') {
    add('PROMO', T.pct(l.BASE, -8));
  } else if (o.coupon === 'TROMBONE' && o.date >= '2022-05-31' && o.date <= '2022-10-04'
    && o.service === 'express') {
    add('PROMO', -230);
  } else if (o.coupon === 'TRAM' && o.date >= '2023-01-03' && o.date <= '2023-02-14') {
    add('PROMO', T.pct(l.BASE, -7.5));
  } else if (o.coupon === 'MARKET79' && o.date >= '2025-06-12' && o.date <= '2025-12-02'
    && ['economy', 'express'].includes(o.service) && sum() >= 2750) {
    delete l.HARBOUR;
  } else if (o.coupon === 'MARKET79' && o.date >= '2024-12-16' && o.date <= '2025-04-17' && w >= 10000
    && sum() >= 2750) {
    add('PROMO', -650);
  } else if (o.coupon === 'GARDEN96' && o.date >= '2025-04-29' && o.date <= '2025-08-07'
    && o.service === 'economy' && sum() >= 2500) {
    add('PROMO', T.pct(l.BASE, -8.5));
  }
  // Leap day. Somebody in marketing had an idea.
  if (o.date === '2024-02-29' && o.service === 'economy' && n <= 5) {
    add('LEAP', -89);
  }
  // Garside Valves: agreed maximum for show cases. Fixed in the loan agreement of the exhibition.
  if (o.customer === 'K2946' && kinds.includes('glass') && opt('insured')) {
    if (sum() > 5600) add('CEILING', 5600 - sum());
  }

  // --- bottom line
  // For less than this nobody starts the engine.
  if (sum() < 960) add('MINIMUM', 960 - sum());

  // --- tax
  if (o.service !== 'economy') {
    add('TAX', T.pct(sum(), 19));
  }
  if (o.service === 'economy') {
    add('TAX', T.pct(sum(), 7));
  }

  // --- counter
  // No small coins at the counter.
  if (o.channel === 'desk') {
    add('ROUNDING', Math.round(sum() / 5) * 5 - sum());
  }

  return bill();
}
