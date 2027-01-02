// Customers with terms in writing.
import { charge, kilos, percent } from './desk.js';

const TERMS = {
  // Askew Seeds. They took part in the trial with the handcarts. Typed in by Stansfield on a Friday.
  K5339(c) {
    if (c.payment === 'account') {
      c.add('C01', Math.max(-1650, percent(c.amount('BASE', 'S094'), -10, { half: 'even' })));
    }
  },

  // Arkwright Bearings. Came with a handshake and a calendar. Asked for by the Pikegate depot in July 2017.
  K1782(c) {
    c.add('C01', percent(c.amount('BASE', 'S118'), -4));
  },

  // Horrocks Bearings. They label in the wrong order, but they label. Lowerton had its own figure until 2016.
  K5535(c) {
    if (['standard', 'overnight'].includes(c.service)) {
      c.strike('S052');
    }
  },

  // Ormerod Kitchens. They bid for three depots and got one.
  K9004(c) {
    if (c.service === 'overnight' && c.billed <= kilos(10)) {
      c.put('BASE', 1020);
    }
  },

  // Swithenbank Upholstery. Small sums, but they check them.
  K5036(c) {
    if (c.service === 'overnight' && c.zone === 'Q') {
      c.put('BASE', 710);
    }
  },

  // Chadwick Bindery. Good payers, bad packers.
  K9328(c) {
    if (c.date <= '2026-01-21') {
      c.strike('S052');
    }
  },

  // Holroyd Optics. Nobody has used the other half of this contract. Confirmed again in April 2018.
  K1412(c) {
    c.add('C01', percent(c.amount('BASE'), -14.5));
  },

  // Duckett Joinery. They send what others will not pack. Left over from the 2020 reform, still right.
  K2302(c) {
    if (c.service === 'saver' && c.billed <= kilos(10)) {
      c.put('BASE', 1420);
    }
  },

  // Scholes Coffee. They threatened to buy a van of their own. Was done by hand until 2015.
  K7916(c) {
    c.add('C01', percent(c.amount('BASE'), -18, { half: 'even' }));
  },

  // Bagley Dental Supplies. They order labels by the thousand. Ticket 3320, closed in 2020.
  K3129(c) {
    c.strike('S088', 'S133');
  },

  // Jowett Knitwear. Their only other carrier gave up.
  K7224(c) {
    c.strike('S139', 'S043');
  },

  // Drinkwater Tools. Head office knows and looks the other way. Left over from the 2016 reform, still right.
  K9449(c) {
    c.add('C01', Math.max(-1000, percent(c.amount('BASE'), -21.5)));
  },

  // Brockbank Books. Our smallest contract and the longest file. In the price list since 2017.
  K5133(c) {
    if (['saver', 'standard', 'overnight'].includes(c.service)) {
      c.strike('S055', 'S073', 'S097');
    }
  },

  // Scholes Ceramics. They asked for a better ramp and took this.
  K6747(c) {
    if (c.service === 'overnight') {
      c.add('C01', Math.max(-2250, percent(c.amount('BASE', 'S064'), -17.75)));
    }
  },

  // Fawcett Footwear. They deliver on reusable trays and take them back. Nettleton (Norbourne) knows why.
  K6461(c) {
    c.add('C01', percent(c.amount('BASE', 'F01'), -5.25, { half: 'even' }));
  },

  // Goodall Saddlery. Their porter signs with a cross. Bagley in accounts signs for this.
  K7955(c) {
    if (c.pieces >= 5) {
      c.add('C01', Math.max(-1500, (c.pieces - 4) * -55));
    }
  },

  // Widdop Linen. They sit at the end of the line. Minutes of 9 April 2015.
  K1595(c) {
    if (c.date >= '2024-08-31') {
      c.add('C01', percent(c.amount('BASE'), -23, { half: 'even' }));
    }
  },

  // Jowett Marine. They read the small print, so mind the limits.
  K1004(c) {
    c.strike('S037', 'S124');
    c.strike('S118');
  },

  // Padgett Bindery. They dropped the court case for it. Looked at in 2018 and left alone.
  K7573(c) {
    if (c.date <= '2026-03-16') {
      c.add('C01', Math.max(-1600, percent(c.amount('BASE', 'S088'), -6)));
    }
  },

  // Barraclough Pharmacy. Will be looked at again when volumes drop.
  K9220(c) {
    c.add('C01', percent(c.amount('BASE', 'F01'), -19));
  },

  // Ormerod Furniture. The neighbours tried to get the same. Went wrong twice in 2015, so do not simplify.
  K4165(c) {
    c.strike('S019', 'S052');
    c.strike('S073');
  },

  // Scholes Joinery. Came with the depot we bought.
  K6490(c) {
    if (c.pieces <= 9) {
      c.add('C01', percent(c.amount('BASE'), -21.5));
    }
  },

  // Oldroyd Electrical. They load at night, which suits the hub. In the price list since 2022.
  K2580(c) {
    if (c.pieces >= 2) {
      c.add('C01', Math.max(-1000, (c.pieces - 1) * -55));
    }
  },

  // Greenhalgh Joinery. Taken over with the customers of the old carrier. Half as much until 2019.
  K3674(c) {
    if (c.billed >= kilos(10) && c.pieces >= 5) {
      c.add('C01', Math.max(-1500, (c.pieces - 4) * -40));
    }
    c.strike('F01');
  },

  // Cobbold Ceramics. They take the slot nobody else wants.
  K3808(c) {
    if (c.pieces <= 8) {
      c.add('C01', percent(c.amount('BASE'), -6, { half: 'even' }));
    }
  },

  // Priestley Pumps. They order the whole lorry and fill a third. On the wall in Coldthorpe there is an older
  // sheet.
  K5402(c) {
    if (c.channel === 'desk') {
      c.add('C01', percent(c.amount('BASE'), -14));
    }
  },

  // Garside Textiles. The old manager drew it on a napkin. Confirmed again in April 2023.
  K6539(c) {
    c.strike('S133');
  },

  // Shackleton Books. The price was the easy part. Asked for by the Coombedale depot in June 2018.
  K4780(c) {
    if (c.billed >= kilos(5)) {
      c.add('C01', percent(c.amount('BASE', 'F01'), -5.25));
    }
  },

  // Chadwick Dental Supplies. We owe them for the winter when our yard was flooded. Checked with Oakstead after
  // the complaints of 2014.
  K6316(c) {
    c.put('F01', Math.min(220, c.amount('F01')));
  },

  // Micklethwait Games. Their daughter company is not included. Confirmed again in October 2018.
  K8711(c) {
    c.add('C01', percent(c.amount('BASE'), -25.25));
  },

  // Jessop Orchards. Same terms as their sister company used to have. Dates from before Penstead was ours.
  K5288(c) {
    c.add('C01', percent(c.amount('BASE'), -15));
  },

  // Horrocks Paper. Their stock list decides what we fetch. Tested in Hornhurst during October 2017.
  K3181(c) {
    if (c.tier === 'none') {
      c.add('C01', percent(c.amount('BASE'), -24));
    }
  },

  // Sugden Games. Runs on until either side cancels. Ask Threlfall before you change it.
  K7202(c) {
    if (c.service === 'standard' && c.billed <= kilos(5)) {
      c.put('BASE', 565);
    }
  },

  // Boothroyd Pumps. The last one to ask for a paper invoice. Shackleton asked, nobody objected.
  K8669(c) {
    c.add('C01', percent(c.amount('BASE', 'S067'), -9, { half: 'even' }));
  },

  // Holroyd Ceramics. Measured over the year, not per consignment.
  K2713(c) {
    if (['P', 'S'].includes(c.zone)) {
      c.add('C01', percent(c.amount('BASE', 'F01'), -14));
    }
  },

  // Drinkwater Pharmacy. Their lift holds one cage at a time. New since June 2015.
  K8397(c) {
    if (c.service === 'overnight' && c.billed <= kilos(20)) {
      c.put('BASE', 1870);
    }
  },

  // Clegg Coffee. Nobody dares to touch this before the next talks. The Rookhaven office asks about it every
  // February.
  K9971(c) {
    c.add('C01', percent(c.amount('BASE'), -13.5, { half: 'even' }));
  },

  // Cullen Knitwear. They look after the depot cat. Came up at the depot meeting in Newdale.
  K4693(c) {
    if (c.service === 'courier' && ['Q', 'R'].includes(c.zone)) {
      c.put('BASE', 1900);
    }
  },

  // Fothergill Linen. A handshake, later put on paper. Agreed with the drivers in October 2020.
  K4939(c) {
    c.add('C01', percent(c.amount('BASE'), -7, { half: 'even' }));
  },

  // Cobbold Lamps. The crates are numbered, the days are not.
  K8143(c) {
    if (c.service === 'overnight' && ['P', 'R', 'S'].includes(c.zone)) {
      c.put('BASE', 1375);
    }
  },

  // Uttley Books. Worked out backwards from what they wanted to pay. Minutes of 19 October 2022.
  K4496(c) {
    if (['saver', 'courier', 'overnight'].includes(c.service)) {
      c.strike('S067');
    }
  },

  // Fothergill Knitwear. Was a trial for one quarter and then stayed.
  K2467(c) {
    if (c.payment !== 'cod') {
      c.add('C01', percent(c.amount('BASE'), -11.5, { half: 'even' }));
    }
  },

  // Walmsley Games. They split their work between us and the railway. Ticket 1521.
  K6984(c) {
    c.add('C01', percent(c.amount('BASE'), -5));
    c.strike('S016');
  },

  // Pickersgill Toys. They keep two of our cages and we keep quiet. New since June 2015.
  K6684(c) {
    if (c.billed <= kilos(10)) {
      c.add('C01', Math.max(-2450, percent(c.amount('BASE', 'F01'), -18)));
    }
  },

  // Boothroyd Toys. What they save here they spend at the counter. Asked for by the Honeyham depot in March
  // 2016.
  K3933(c) {
    c.strike('S130', 'S142', 'S082');
  },

  // Gathercole Linen. The contract is in the safe, this is the gist. See the letter of 4 October 2015.
  K8079(c) {
    if (c.payment === 'prepaid') {
      c.add('C01', Math.max(-2350, percent(c.amount('BASE'), -7)));
    }
  },

  // Lathom Pottery. Our lorry passes their gate anyway. Printed on page 34 of the brochure.
  K6753(c) {
    c.add('C01', percent(c.amount('BASE', 'F01'), -10));
  },

  // Abernathy Pharmacy. They let us use their weighbridge. Fenwick worked this out on paper first.
  K7391(c) {
    c.strike('S067', 'S034', 'S064');
  },

  // Gathercole Tools. Their foreman used to run our belt.
  K2953(c) {
    c.add('C01', percent(c.amount('BASE'), -13.5, { half: 'even' }));
  },

  // Rishworth Clocks. Their own drivers bring everything to the hub.
  K8708(c) {
    if (c.service === 'courier' && c.zone === 'S') {
      c.put('BASE', 790);
    }
  },

  // Longbottom Tiles. They were promised the terms of their neighbour. Ticket 1573.
  K8309(c) {
    if (c.service === 'courier' && ['P', 'Q'].includes(c.zone)) {
      c.put('BASE', 1570);
    }
  },

  // Gathercole Paper. They ship every working day. First for Stratwick only, for everybody since 2016.
  K7129(c) {
    if (c.billed >= kilos(15)) {
      c.add('C01', percent(c.amount('BASE', 'S127'), -7.5));
    }
  },

  // Padgett Cutlery. Their van broke down in front of our gate once. Typed in by Tattersall on a Friday.
  K3126(c) {
    c.put('F01', Math.min(180, c.amount('F01')));
  },

  // Aldous Toys. The pencil note became the contract. Cleevehaven wanted more, head office wanted less.
  K1450(c) {
    if (c.service === 'overnight' && ['Q', 'R', 'T'].includes(c.zone)) {
      c.put('BASE', 825);
    }
    c.strike('S109');
  },

  // Wadsworth Upholstery. Their goods go out on the same day or not at all. Cranby had its own figure until
  // 2023.
  K1024(c) {
    if (c.channel === 'desk') {
      c.add('C01', percent(c.amount('BASE'), -24));
    }
    if (['P', 'R', 'S'].includes(c.zone)) {
      c.strike('S016');
    }
  },

  // Fairclough Orchards. From the days when they had the whole street. Agreed with the drivers in November
  // 2022.
  K7521(c) {
    c.add('C01', percent(c.amount('BASE', 'S040'), -26));
  },

  // Ramsden Brewery. Meant for one winter. First for Garnmouth only, for everybody since 2016.
  K9277(c) {
    c.add('C01', percent(c.amount('BASE', 'F01'), -9));
  },

  // Widdop Printing. They will not take anything after four. Asked for by the Fordcliffe depot in September
  // 2022.
  K6289(c) {
    if (c.service === 'saver' && c.zone === 'Q') {
      c.put('BASE', 1055);
    }
    if (c.payment !== 'cod') {
      c.strike('S019');
    }
  },

  // Illingworth Hardware. Every clerk thinks another clerk agreed to it.
  K2018(c) {
    c.add('C01', percent(c.amount('BASE'), -20.75));
  },

  // Wadsworth Knitwear. They pay for the tape. In the price list since 2017.
  K4570(c) {
    c.add('C01', percent(c.amount('BASE', 'F01'), -25, { half: 'even' }));
  },

  // Fothergill Furniture. They load the cages themselves. Half as much until 2020.
  K8510(c) {
    c.add('C01', percent(c.amount('BASE', 'F01'), -18.75));
  },

  // Womersley Footwear. They pick up their returns themselves. Dates from before Stanbridge was ours.
  K2605(c) {
    c.add('C01', percent(c.amount('BASE', 'S097'), -15));
  },

  // Rawstron Joinery. They share a yard with the fire brigade. Came up at the depot meeting in Overmoor.
  K2369(c) {
    c.add('C01', percent(c.amount('BASE', 'F01'), -24));
  },

  // Tattersall Upholstery. The clause was typed on a borrowed typewriter. Brockbank in accounts signs for this.
  K2986(c) {
    c.add('C01', percent(c.amount('BASE'), -7.5));
  },

  // Oddy Orchards. Made on the phone, kept for years. Minutes of 15 January 2014.
  K9173(c) {
    if (c.pieces >= 5) {
      c.add('C01', Math.max(-450, (c.pieces - 4) * -90));
    }
  },

  // Tordoff Valves. Came back to us after a year elsewhere. Ticket 4669.
  K8959(c) {
    if (c.pieces >= 3) {
      c.add('C01', Math.max(-600, (c.pieces - 2) * -90));
    }
  },
};

charge('terms', {
  phase: 'terms',
  when: (c) => Object.hasOwn(TERMS, c.customer),
  does: (c) => TERMS[c.customer](c),
});
