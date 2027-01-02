// Customers with terms of their own. First the plain percentages, then the letters.
import { commercially, m, percent, use } from './chain.js';

const PERCENT_OFF = [
  ['K5632', 21, ['BASE', 'S055']], // Thackray Lamps. They are to be rung before noon.
  ['K9751', 18.5, ['BASE']], // Widdop Marine. They were here before the depot was.
  ['K4882', 21.75, ['BASE']], // Jowett Upholstery. They buy the string, we tie the knots.
  ['K5162', 14.5, ['BASE']], // Duckett Upholstery. Was in a drawer until the new clerk found it.
  ['K3634', 3, ['BASE']], // Walmsley Clocks
  ['K6782', 4, ['BASE']], // Widdop Cycles
  ['K8387', 3, ['BASE']], // Illingworth Orchards
];

use(414, (q, next) => {
  const [, off, codes] = PERCENT_OFF.find(([customer]) => customer === q.customer) ?? [];
  if (off) q.charge('S148', percent(q.amounts(...codes), -off, commercially));
  return next();
});

const LETTERS = {
  // Haworth Pharmacy. They fetch the empties themselves on Mondays. Ask Tordoff before you change it.
  K6600(q) {
    q.charge('S148', percent(q.amounts('BASE', 'S022'), -26));
  },

  // Sugden Tiles. They test our new services before anybody else.
  K2291(q) {
    q.charge('S148', percent(q.amount('BASE'), -7, commercially));
    if (q.kg <= 5) {
      q.put('S025', 0);
    }
  },

  // Ramsden Pharmacy. They leave the lights on for the last van. In the price list since 2019.
  K7553(q) {
    if (q.pieces >= 5) {
      q.charge('S148', Math.max(m`-7.50`, (q.pieces - 4) * m`-0.65`));
    }
  },

  // Metcalfe Cutlery. They wait for nobody and nobody waits for them. Asked for by the Scarcliffe depot in July
  // 2016.
  K7744(q) {
    if (q.service === 'standard' && q.zone === 'S3') {
      q.put('BASE', m`5.40`);
    }
  },

  // Bannister Books. Two warehouses, one customer number.
  K6201(q) {
    q.put('S085', 0);
  },

  // Fairclough Tools. Their letters come with a stamp and a seal. Confirmed again in April 2019.
  K7844(q) {
    if (q.service === 'economy' && q.kg <= 10) {
      q.put('BASE', m`4.85`);
    }
  },

  // Dinsdale Paper. They send the parcels before the papers. Sedgehurst had its own figure until 2019.
  K6654(q) {
    if (q.pieces <= 11) {
      q.put('S136', 0);
    }
  },

  // Rawstron Optics. They hold our spare keys and we hold theirs. The Alderminster office asks about it every
  // June.
  K3773(q) {
    q.put('S010', 0);
    q.put('S091', 0);
  },

  // Whitaker Joinery. Do not extend to their subsidiaries. Typed in by Sagar on a Friday.
  K7760(q) {
    q.put('S070', 0);
    q.put('S082', 0);
  },

  // Chadwick Marine. They send the same thing every week. Dates from before Swanhaven was ours.
  K2678(q) {
    if (q.kg <= 15) {
      q.put('S010', 0);
      q.put('S016', 0);
      q.put('S124', 0);
    }
  },

  // Nettleton Upholstery. It looks odd and is exactly what they signed. First for Leighstead only, for
  // everybody since 2019.
  K7648(q) {
    if (q.pieces <= 6) {
      q.charge('S148', percent(q.amount('BASE'), -3, commercially));
    }
  },

  // Fothergill Dental Supplies. It was cheaper than repairing their fence. New since June 2020.
  K6556(q) {
    q.put('S022', 0);
    q.put('S136', 0);
  },

  // Mawson Joinery. Seasonal trade, hardly anything in summer. In the price list since 2020.
  K9387(q) {
    if (q.channel === 'web') {
      q.put('S082', 0);
      q.put('S085', 0);
    }
  },

  // Copeland Ceramics. They weigh better than we do. Winstanley in accounts signs for this.
  K8856(q) {
    q.charge('S148', Math.max(m`-15.50`, percent(q.amount('BASE'), -21, commercially)));
  },

  // Ormerod Linen. They wrote the clause, we only numbered it.
  K2453(q) {
    if (q.channel === 'desk') {
      q.charge('S148', percent(q.amount('BASE'), -20.5, commercially));
    }
  },

  // Thackray Textiles. They do the customs papers themselves. Confirmed again in November 2021.
  K4157(q) {
    q.charge('S148', Math.max(m`-4.00`, percent(q.amount('BASE'), -16.5, commercially)));
  },

  // Bannister Pumps. Their driver is the brother of ours. Printed on page 20 of the brochure.
  K5778(q) {
    if (q.date >= '2024-04-04') {
      q.put('S055', 0);
    }
  },

  // Garside Instruments. They asked again every spring until they got it.
  K2649(q) {
    if (q.card === 'none') {
      q.charge('S148', percent(q.amount('BASE'), -14, commercially));
    }
  },

  // Abernathy Footwear. The offer was for ten years, they took eleven.
  K4327(q) {
    if (q.pieces >= 2) {
      q.charge('S148', Math.max(m`-4.00`, (q.pieces - 1) * m`-0.55`));
    }
  },

  // Swithenbank Kitchens. They have never sent a tube in their lives. Agreed with the drivers in February 2017.
  K1250(q) {
    q.charge('S148', percent(q.amount('BASE'), -12, commercially));
    q.put('S037', 0);
  },

  // Arkwright Coffee. The signature on the letter cannot be read, the figures can. Minutes of 24 July 2017.
  K2978(q) {
    if (q.service === 'priority' && q.zone === 'N2') {
      q.put('BASE', m`15.90`);
    }
  },

  // Abernathy Upholstery. They stack their own pallets and do it well. Tested in Sandton during July 2019.
  K2639(q) {
    q.put('S010', 0);
    q.put('S013', 0);
    q.put('S127', 0);
    if (q.pieces <= 12) {
      q.put('S061', 0);
    }
  },

  // Fairclough Instruments. They drive a hard bargain and a slow van. New since March 2017.
  K2279(q) {
    q.put('S010', 0);
    q.put('S070', 0);
    q.put('S136', 0);
  },

  // Ramsden Printing. They count pieces, we count kilos, this is the middle.
  K6199(q) {
    q.charge('S148', Math.max(m`-10.00`, percent(q.amount('BASE'), -19)));
  },

  // Eastwood Lamps. They bring cake in December. Cobbold asked, nobody objected.
  K6238(q) {
    q.put('S010', 0);
    q.put('S112', 0);
    q.put('S136', 0);
  },

  // Redfearn Games. Their own software expects exactly this. Came up at the depot meeting in Westminster.
  K7198(q) {
    q.put('S136', Math.min(m`2.25`, q.amount('S136')));
  },

  // Hardcastle Valves. They wanted it in round figures. Ask Beckwith before you change it.
  K5168(q) {
    q.put('S136', Math.min(m`2.25`, q.amount('S136')));
  },

  // Lathom Dental Supplies. They compare our invoices line by line.
  K3134(q) {
    if (q.service === 'priority' && q.kg <= 5) {
      q.put('BASE', m`5.05`);
    }
  },

  // Bagley Bindery. Their night porter takes parcels until two. Tattersall in accounts signs for this.
  K1552(q) {
    q.put('S055', Math.min(m`0.70`, q.amount('S055')));
  },

  // Nettleton Hardware. They want one figure on the invoice. Left over from the 2020 reform, still right.
  K6314(q) {
    if (['economy', 'freight'].includes(q.service)) {
      q.put('S013', 0);
      q.put('S082', 0);
      q.put('S133', 0);
    }
  },

  // Blenkin Nurseries. Replaces the paper price list they had. Agreed with the drivers in November 2017.
  K2554(q) {
    if (q.service === 'standard' || q.service === 'freight') {
      q.charge('S148', percent(q.amount('BASE'), -19));
    }
    if (['economy', 'standard', 'priority'].includes(q.service)) {
      q.put('S112', 0);
    }
  },

  // Goodall Textiles. They pack for the sea, so nothing ever breaks. Asked for by the Gorsebourne depot in
  // November 2016.
  K2961(q) {
    if (q.date >= '2025-07-19') {
      q.charge('S148', percent(q.amount('BASE'), -9, commercially));
    }
  },

  // Wadsworth Nurseries. Their contract has a page about the weather.
  K4833(q) {
    if ((q.card === 'none' || q.card === 'bronze') && q.pieces >= 3) {
      q.charge('S148', Math.max(m`-14.50`, (q.pieces - 2) * m`-0.65`));
    }
  },

  // Cullen Upholstery. Began with one box a week. Confirmed again in November 2022.
  K4313(q) {
    if (q.pieces >= 4) {
      q.charge('S148', Math.max(m`-10.50`, (q.pieces - 3) * m`-0.35`));
    }
  },

  // Scholes Pumps. The chamber of commerce arranged it. Minutes of 18 January 2019.
  K9014(q) {
    if (q.service === 'priority' && q.kg <= 10) {
      q.put('BASE', m`17.45`);
    }
  },

  // Cullen Valves. The old contract had two pages, this is what was left of it. Confirmed again in January
  // 2014.
  K9096(q) {
    if (q.zone === 'S2') {
      q.charge('S148', Math.max(m`-11.00`, percent(q.amount('BASE'), -25, commercially)));
    }
  },

  // Murgatroyd Toys. They never claim, so they get this. The Hartley office asks about it every September.
  K3023(q) {
    q.put('S070', 0);
    q.put('S100', 0);
    q.put('S136', 0);
  },

  // Shackleton Optics. They take turns with the shop next door.
  K6542(q) {
    if (q.service === 'economy' && q.zone === 'N3') {
      q.put('BASE', m`9.05`);
    }
  },

  // Lathom Textiles. The auditors asked, the answer is in the annex. Printed on page 20 of the brochure.
  K1555(q) {
    q.charge('S148', percent(q.amount('BASE'), -17));
  },

  // Jessop Saddlery. They said yes before we had finished. In the price list since 2017.
  K8598(q) {
    if (q.card === 'none') {
      q.put('S037', 0);
      q.put('S082', 0);
      q.put('S109', 0);
    }
  },

  // Drinkwater Furniture. Renewed by itself on the first of April. Looked at in 2022 and left alone.
  K7516(q) {
    q.put('S010', 0);
    q.put('S091', 0);
    q.put('S100', 0);
    if (q.pieces <= 5) {
      q.put('S112', 0);
    }
  },

  // Askew Toys. Their invoice goes to a different address. Ticket 592, closed in 2020.
  K7986(q) {
    if (q.service === 'priority' && q.kg <= 5) {
      q.put('BASE', m`12.80`);
    }
    q.put('S133', 0);
  },

  // Stansfield Tools. They left once over a broken lamp. New since September 2020.
  K4217(q) {
    q.put('S022', 0);
    q.put('S055', 0);
    q.put('S127', 0);
  },

  // Barraclough Cycles. The regional office may not change this.
  K8961(q) {
    q.put('S082', Math.min(m`1.55`, q.amount('S082')));
  },

  // Haworth Clocks. They make up the numbers in the quiet months. Scholes (Otterthorpe) knows why.
  K5853(q) {
    q.charge('S148', percent(q.amounts('BASE', 'S061'), -6.75));
  },

  // Fenwick Saddlery. Went live in the middle of a month.
  K8527(q) {
    if (q.payment !== 'cod') {
      q.charge('S148', percent(q.amount('BASE'), -22, commercially));
    }
  },

  // Whitaker Knitwear. Bought together with the warehouse at the canal. Ticket 780.
  K3364(q) {
    q.put('S019', 0);
    q.put('S082', 0);
    q.put('S133', 0);
  },

  // Appleyard Coffee. Three lorry loads at Easter, otherwise quiet. New since April 2023.
  K7721(q) {
    q.charge('S148', percent(q.amount('BASE'), -10));
  },

  // Scholes Printing. Renewed twice, always by telephone. Ticket 1473.
  K2876(q) {
    if (q.pieces >= 5) {
      q.charge('S148', Math.max(m`-7.00`, (q.pieces - 4) * m`-0.55`));
    }
  },

  // Uttley Printing. Theirs because of the two bridges on the way. Dates from before Ravenstoke was ours.
  K6091(q) {
    if (q.service === 'priority' && ['N1', 'N3'].includes(q.zone)) {
      q.put('BASE', m`14.80`);
    }
    q.put('S070', 0);
  },

  // Oddy Lamps. A clerk promised it and we stood by it. First for Greenford only, for everybody since 2021.
  K7070(q) {
    q.charge('S148', percent(q.amount('BASE'), -15, commercially));
    if (q.pieces <= 11) {
      q.put('S124', 0);
    }
  },

  // Gathercole Furniture. They only ever complain in writing. Typed in by Birtwistle on a Friday.
  K4031(q) {
    q.charge('S148', percent(q.amount('BASE'), -14));
  },

  // Holroyd Footwear. Checked by the auditors, who shook their heads.
  K2550(q) {
    if (q.kg <= 10) {
      q.put('S025', 0);
      q.put('S127', 0);
    }
  },

  // Tordoff Games. They asked for a flat price and got this. Checked with Norcliffe after the complaints of
  // 2023.
  K9276(q) {
    if (['N3', 'S1', 'S3'].includes(q.zone)) {
      q.charge('S148', percent(q.amount('BASE'), -5, commercially));
    }
  },

  // Blenkin Hardware. Applies as well when their sister company writes the label. Tested in Linminster during
  // January 2022.
  K2736(q) {
    if (q.card === 'none') {
      q.charge('S148', percent(q.amount('BASE'), -16, commercially));
    }
  },

  // Jessop Upholstery. The ramp is theirs, the lamp on it is ours. Asked for by the Barrowwick depot in June
  // 2018.
  K5370(q) {
    q.put('S019', Math.min(m`1.05`, q.amount('S019')));
  },

  // Hebden Paper. This line cost a dinner.
  K4960(q) {
    if (q.pieces >= 4) {
      q.charge('S148', Math.max(m`-11.00`, (q.pieces - 3) * m`-0.35`));
    }
    if (q.card === 'none') {
      q.put('S112', 0);
    }
  },

  // Micklethwait Knitwear. They keep the pallets and pay for them.
  K7208(q) {
    q.put('S091', Math.min(m`1.85`, q.amount('S091')));
  },

  // Hebden Knitwear. Confirmed by the regional manager. See the letter of 27 February 2021.
  K5127(q) {
    q.charge('S148', percent(q.amount('BASE'), -4));
  },

  // Mawson Knitwear. Costs us little and pleases them a lot. Watmouth wanted more, head office wanted less.
  K4560(q) {
    if (q.payment !== 'cod') {
      q.charge('S148', percent(q.amounts('BASE', 'S061'), -22.75, commercially));
    }
  },

  // Bellamy Valves. They sent flowers when it was signed. Went wrong twice in 2014, so do not simplify.
  K5166(q) {
    if (q.service === 'standard' && ['N2', 'N3', 'S1'].includes(q.zone)) {
      q.put('BASE', m`4.85`);
    }
  },

  // Lofthouse Knitwear. They want the same driver every day. Brentton had its own figure until 2023.
  K1136(q) {
    if (q.zone !== 'S3') {
      q.charge('S148', percent(q.amount('BASE'), -16, commercially));
    }
  },
};

use(415, (q, next) => {
  if (Object.hasOwn(LETTERS, q.customer)) LETTERS[q.customer](q);
  return next();
});
