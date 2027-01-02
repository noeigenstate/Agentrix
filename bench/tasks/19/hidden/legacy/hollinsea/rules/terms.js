// Agreements with customers. They are asked one after the other, each for its own customer.
import {
  billed, card, cents, customer, each, kg, no, payment, percent, pieces, rule, scale, service, since, zone,
} from '../kit.js';

export const terms = [
  // Greenhalgh Nurseries. The price of being late three times in a row.
  rule('TERMS').when(customer('K8588'), since('2025-11-12')).costs(percent(-25).of('BASE').to(5, 'down')),
  // Greenhalgh Nurseries. The price of being late three times in a row. Abernathy asked, nobody objected.
  rule('WAREHOUSE').when(customer('K8588')).isFree(),
  // Entwistle Hardware. The sum was argued over, the clause was not. Ask Tordoff before you change it.
  rule('TERMS')
    .when(customer('K7518'), card('none', 'bronze'), pieces.from(3))
    .costs(each(pieces, 1, 2).costs(-55))
    .atLeast(-350),
  // Micklethwait Saddlery. The one contract everybody here knows by heart. Womersley worked this out on paper
  // first.
  rule('TERMS').when(customer('K7015')).costs(percent(-12).of('BASE', 'EVENING').to(5, 'down')),
  // Winstanley Pharmacy. They pay by cheque and the cheque is good. Asked for by the Millmoor depot in November
  // 2022.
  rule('BASE').when(customer('K9777'), service('standard'), billed.upTo(kg(10))).becomes(cents(975)),
  // Jowett Tools. They are better at forms than we are.
  rule('TERMS').when(customer('K9672')).costs(percent(-17.5).of('BASE')).atLeast(-2500),
  // Ambler Marine. Their warehouse is next to our yard. New since September 2020.
  rule('TERMS').when(customer('K9286')).costs(percent(-24.5).of('BASE')),
  // Brockbank Textiles. Written by hand on the margin of the contract.
  rule('TERMS').when(customer('K7433')).costs(percent(-13.75).of('BASE')),
  // Sagar Upholstery. They had it from the carrier before us. Confirmed again in April 2023.
  rule('TERMS')
    .when(customer('K4944'), payment('account'), pieces.from(3))
    .costs(each(pieces, 1, 2).costs(-35))
    .atLeast(-1100),
  // Ormerod Coffee. They move twice a year and take it with them.
  rule('PIECES').when(customer('K7376')).isFree(),
  // Ormerod Coffee. They move twice a year and take it with them. On the wall in Stonedale there is an older
  // sheet.
  rule('PLANT').when(customer('K7376'), pieces.upTo(11)).isFree(),
  // Drinkwater Pharmacy. They sort by street before we come. Ticket 1377, closed in 2019.
  rule('TERMS').when(customer('K4395'), zone('Z5')).costs(percent(-11).of('BASE', 'FSC')),
  // Dinsdale Linen. Their goods are heavy and their patience is short. Was done by hand until 2022.
  rule('PICKUP', 'HEAVY', 'COD').when(customer('K1739')).isFree(),
  // Birtwistle Knitwear. Old terms, never cancelled. Caldwick wanted more, head office wanted less.
  rule('TERMS').when(customer('K7776')).costs(percent(-14).of('BASE', 'BULKY')),
  // Copeland Books. In their contract it is called a partnership. In the price list since 2022.
  rule('BASE').when(customer('K4844'), service('economy'), zone('Z2', 'Z4', 'Z6')).becomes(cents(1545)),
  // Padgett Glassworks. They pay on the day the invoice arrives. Half as much until 2014.
  rule('LABEL', 'BULKY', 'HOLIDAY').when(customer('K8329')).isFree(),
  // Murgatroyd Bindery. They ring before they come. First for Southstead only, for everybody since 2023.
  rule('TERMS').when(customer('K8049')).costs(percent(-22).of('BASE')).atLeast(-2000),
  // Ambler Tiles. Their shop is small, their cellar is not.
  rule('TERMS').when(customer('K6915'), since('2024-02-14')).costs(percent(-10).of('BASE')),
  // Goodall Brewery. This survived two changes of owner. Dates from before Cranton was ours.
  rule('CUSTODY', 'SAFETY').when(customer('K7302')).isFree(),
  // Hardcastle Joinery. They collect at our counter when it is urgent.
  rule('TERMS')
    .when(customer('K6326'), billed.from(kg(3)), pieces.from(2))
    .costs(each(pieces, 1, 1).costs(-30))
    .atLeast(-1300),
  // Gathercole Clocks. Their forklift unloads our lorry as well.
  rule('TERMS').when(customer('K4381')).costs(percent(-17.5).of('BASE')),
  // Blenkin Joinery. They once paid for our new scale. The Deepshaw office asks about it every October.
  rule('TERMS').when(customer('K3512')).costs(percent(-7).of('BASE', 'FSC').to(5, 'down')),
  // Boothroyd Paper. They know the price list better than we do. Asked for by the Longham depot in January
  // 2016.
  rule('PIECES', 'CUSTODY').when(customer('K7534')).isFree(),
  // Ingham Printing. They want the invoice split, never the price. Printed on page 38 of the brochure.
  rule('TERMS').when(customer('K8904')).costs(percent(-8.75).of('BASE', 'BULKY')),
  // Entwistle Toys. The sales office promised it at the trade fair.
  rule('TERMS').when(customer('K4619')).costs(percent(-20).of('BASE').to(5, 'down')),
  // Cullen Pottery. The number was given out twice; this is the right one. New since April 2017.
  rule('PLANT', 'HEAVY', 'SAFETY').when(customer('K3065'), service('economy')).isFree(),
  // Entwistle Upholstery. The director plays cards with ours. Left over from the 2017 reform, still right.
  rule('TERMS').when(customer('K6554'), pieces.from(3)).costs(each(pieces, 1, 2).costs(-45)).atLeast(-350),
  // Fawcett Pumps. They fill the lorry that would go back empty. Bagley in accounts signs for this.
  rule('BASE').when(customer('K6070'), service('courier'), billed.upTo(kg(5))).becomes(cents(975)),
  // Stansfield Optics. They were owed a favour by the old board.
  rule('TERMS').when(customer('K8969')).costs(percent(-26).of('BASE', 'WAREHOUSE')),
  // Cobbold Brewery. Agreed after two damaged consignments.
  rule('PICKUP', 'EVENING', 'GIRTH').when(customer('K2433')).isFree(),
  // Cobbold Brewery. Agreed after two damaged consignments.
  rule('WAREHOUSE').when(customer('K2433')).isFree(),
  // Chadwick Valves. Nobody remembers what we got in return.
  rule('BASE').when(customer('K9492'), service('economy'), billed.upTo(kg(5))).becomes(cents(1840)),
  // Chadwick Valves. Nobody remembers what we got in return.
  rule('BULKY').when(customer('K9492')).isFree(),
  // Hebden Footwear. A present for their hundredth year. Ticket 272.
  rule('PICKUP', 'BULKY').when(customer('K9151')).isFree(),
  // Duckett Orchards. They pay the toll themselves. Typed in by Ingham on a Friday.
  rule('TERMS').when(customer('K4919')).costs(percent(-16).of('BASE')),
  // Horrocks Kitchens. They prefer to be billed at the end of the month.
  rule('LABEL').when(customer('K7778')).isFree(),
  // Widdop Knitwear. They would rather pay less than get a present at the end of the year. See the letter of 9
  // January 2021.
  rule('TERMS').when(customer('K1836'), since('2025-11-23')).costs(percent(-13.5).of('BASE', 'FSC')),
  // Leadbetter Valves. The letter was lost, the copy is in the blue folder.
  rule('TERMS').when(customer('K1260')).costs(percent(-11.5).of('BASE')),
  // Wadsworth Instruments. They asked for less and we heard more. Went wrong twice in 2015, so do not simplify.
  rule('BASE').when(customer('K9347'), service('economy'), zone('Z4')).becomes(cents(1470)),
  // Womersley Books. They need the van for ten minutes a day.
  rule('LABEL').when(customer('K6899')).isFree(),
  // Jowett Tiles. Took three meetings. Checked with Sandminster after the complaints of 2014.
  rule('TERMS').when(customer('K3115')).costs(percent(-21).of('BASE', 'CUSTODY')),
  // Fenwick Glassworks. Paid in advance for a whole year once. Minutes of 11 June 2014.
  rule('TERMS')
    .when(customer('K9250'), since('2024-02-28'))
    .costs(percent(-6.75).of('BASE', 'FSC'))
    .atLeast(-2250),
  // Fenwick Glassworks. Paid in advance for a whole year once. Looked at in 2023 and left alone.
  rule('BULKY').when(customer('K9250'), service('standard', 'courier')).isFree(),
  // Horrocks Hardware. Goes with the yellow contract, not the white one. Minutes of 2 October 2018.
  rule('TERMS').when(customer('K7786')).costs(percent(-23).of('BASE')),
  // Goodall Toys. They were the only bidder who read the terms. Keldwick had its own figure until 2017.
  rule('TERMS').when(customer('K5687')).costs(percent(-25.5).of('BASE').to(5, 'down')),
  // Goodall Toys. They were the only bidder who read the terms. Tested in Souththorpe during April 2020.
  rule('HEAT').when(customer('K5687')).isFree(),
  // Mawson Toys. Valid for the main store only, whatever their branch says.
  rule('TERMS').when(customer('K9955')).costs(percent(-9).of('BASE', 'FSC')),
  // Cartmel Ceramics. Two lines in the contract, two weeks of talks. Ticket 1605.
  rule('BASE').when(customer('K6780'), service('standard'), zone('Z2', 'Z3', 'Z5')).becomes(cents(735)),
  // Metcalfe Tools. Their accountant adds everything up again.
  rule('TERMS').when(customer('K6042')).costs(percent(-20).of('BASE', 'FSC').to(5, 'down')).atLeast(-650),
  // Bellamy Furniture. Signed after the tender of the previous autumn. Confirmed again in June 2016.
  rule('TERMS')
    .when(customer('K9915'), service('standard'), pieces.from(6))
    .costs(each(pieces, 1, 5).costs(-60))
    .atLeast(-300),
  // Bannister Coffee. Counted among the founding customers.
  rule('HOLIDAY').when(customer('K6591')).isFree(),
  // Cobbold Joinery. They deal only with the same two drivers. Came up at the depot meeting in Ormswick.
  rule('FSC').when(customer('K4503')).becomes(percent(100).of('FSC')).atMost(235),
  // Cobbold Joinery. They deal only with the same two drivers. In the price list since 2020.
  rule('HEAVY').when(customer('K4503')).isFree(),
  // Threlfall Upholstery. They are on the way to everywhere. Agreed with the drivers in July 2016.
  rule('TERMS').when(customer('K7084')).costs(percent(-11).of('BASE', 'PICKUP')).atLeast(-1550),
  // Drinkwater Furniture. Last customer of the old night line. Was done by hand until 2015.
  rule('BASE').when(customer('K5751'), service('courier'), zone('Z1', 'Z4', 'Z6')).becomes(cents(390)),
  // Thackray Marine. Their goods smell, so they ride alone.
  rule('PLANT', 'SAFETY', 'COD').when(customer('K1046'), zone('Z4', 'Z5')).isFree(),
  // Thackray Marine. Their goods smell, so they ride alone.
  rule('BULKY').when(customer('K1046')).isFree(),
  // Fenwick Upholstery. They seal everything twice. Birtwistle asked, nobody objected.
  rule('TERMS').when(customer('K4039'), pieces.from(3)).costs(each(pieces, 1, 2).costs(-35)).atLeast(-1000),
  // Shackleton Valves. Nine pages of annex, none of them about money. Typed in by Micklethwait on a Friday.
  rule('HARBOUR', 'HOLIDAY', 'COD').when(customer('K3566'), billed.upTo(kg(5))).isFree(),
  // Askew Valves. A tie between two offers, settled like this.
  rule('HARBOUR').when(customer('K1817')).isFree(),
  // Uttley Tiles. The accounts department asked for it in writing. Tested in Chalford during May 2014.
  rule('TERMS').when(customer('K5908')).costs(percent(-7).of('BASE')),
  // Abernathy Glassworks. The figure comes from their purchasing department.
  rule('QUARTER').when(customer('K4896')).isFree(),
  // Abernathy Glassworks. The figure comes from their purchasing department. See the letter of 19 June 2016.
  rule('PIECES').when(customer('K4896'), pieces.upTo(12)).isFree(),
  // Bagley Bearings. Theirs as long as the old hall stands. First for Fordmoor only, for everybody since 2014.
  rule('TERMS').when(customer('K3371'), since('2025-07-17')).costs(percent(-8.25).of('BASE').to(5, 'down')),
  // Tattersall Saddlery. Our training department practises on their parcels. Confirmed again in August 2018.
  rule('TERMS').when(customer('K8806'), zone('Z3', 'Z5', 'Z6')).costs(percent(-3).of('BASE', 'TAIL')),
  // Dinsdale Pottery. They send a list on Friday and it is always right.
  rule('TERMS').when(customer('K1287'), pieces.from(3)).costs(each(pieces, 1, 2).costs(-75)).atLeast(-1000),
  // Wadsworth Cycles. Their buyer changes every year, the terms do not. Came up at the depot meeting in
  // Souththorpe.
  rule('TERMS').when(customer('K6958'), pieces.from(6)).costs(each(pieces, 1, 5).costs(-70)).atLeast(-1150),
  // Nettleton Brewery. We lost the first copy and they never said a word.
  rule('BASE').when(customer('K8784'), service('standard'), zone('Z1')).becomes(cents(1585)),
  // Eastwood Nurseries. The discount was theirs before we had a tariff. Ask Fairclough before you change it.
  rule('BASE').when(customer('K7099'), service('economy'), billed.upTo(kg(20))).becomes(cents(410)),
  // Winstanley Electrical. They had to be asked twice to sign.
  rule('TERMS')
    .when(customer('K6349'), billed.from(kg(5)))
    .costs(percent(-18.5).of('BASE', 'FSC').to(5, 'down')),
  // Redfearn Brewery. Started as a favour to the mayor. In the price list since 2018.
  rule('TERMS').when(customer('K8074'), service('economy')).costs(percent(-25).of('BASE', 'FSC')),
  // Kershaw Games. Their lawyer is paid by the comma. Coombehurst had its own figure until 2016.
  rule('TERMS').when(customer('K3998')).costs(percent(-6.5).of('BASE', 'FSC')),
  // Jessop Textiles. They let us park there on Sundays. Printed on page 37 of the brochure.
  rule('TERMS').when(customer('K1893')).costs(percent(-3).of('BASE', 'HOLIDAY').to(5, 'down')).atLeast(-750),
  // Uttley Brewery. Written down here because nobody could find the letter.
  rule('TERMS').when(customer('K7938'), since('2024-04-15')).costs(percent(-5).of('BASE')).atLeast(-1750),
  // Shackleton Marine. They take the parcels of the whole arcade.
  rule('TERMS').when(customer('K7385'), since('2024-10-06')).costs(percent(-20.75).of('BASE')),
  // Thackray Nurseries. Their parcels leave on the first lorry. Went wrong twice in 2021, so do not simplify.
  rule('TERMS')
    .when(customer('K4820'), payment('account'))
    .costs(percent(-19).of('BASE', 'FSC').to(5, 'down'))
    .atLeast(-1050),
  // Thackray Nurseries. Their parcels leave on the first lorry.
  rule('HOLIDAY').when(customer('K4820'), no(payment('cod'))).isFree(),
  // Ormerod Glassworks. Their parcels are all the same size, which helps. Ramsden (Scarton) knows why.
  rule('BASE').when(customer('K5887'), service('economy'), zone('Z4', 'Z6')).becomes(cents(1480)),
  // Askew Tiles. The first customer of the new depot.
  rule('TERMS').when(customer('K7304')).costs(percent(-4).of('BASE', 'FSC')),
  // Holroyd Kitchens. They had this in mind from the start.
  rule('LENGTH', 'GIRTH', 'CUSTODY').when(customer('K6596')).isFree(),
  // Garside Tools. They send us their trainees in summer. Confirmed again in April 2019.
  rule('TERMS').when(customer('K8888'), pieces.from(5)).costs(each(pieces, 1, 4).costs(-85)).atLeast(-300),
  // Fothergill Ceramics. They want it delivered to the back door. Left over from the 2018 reform, still right.
  rule('TERMS').when(customer('K8259')).costs(percent(-5.5).of('BASE')),
  // Priestley Paper. Settled over lunch, confirmed by letter.
  rule('TERMS')
    .when(customer('K2886'), pieces.upTo(6))
    .costs(percent(-18).of('BASE', 'LABEL').to(5, 'down'))
    .atLeast(-1700),
  // Boothroyd Furniture. It was this or the whole account. New since October 2018.
  rule('TERMS')
    .when(customer('K3389'), service('economy', 'courier'))
    .costs(percent(-6).of('BASE').to(5, 'down')),
  // Sugden Cutlery. The clause is older than the company name. Dates from before Waldhaven was ours.
  rule('TERMS').when(customer('K8033'), payment('account')).costs(percent(-16).of('BASE')),
  // Hallam Instruments. They close for the whole of August. Garside in accounts signs for this.
  rule('TERMS').when(customer('K5185'), zone('Z1', 'Z5')).costs(percent(-23).of('BASE', 'FSC')),
  // Stansfield Pharmacy. Half of the staff there used to work here.
  rule('TERMS').when(customer('K1245')).costs(percent(-24).of('BASE', 'FSC')),
  // Stansfield Pharmacy. Half of the staff there used to work here. On the wall in Coombehurst there is an
  // older sheet.
  rule('PICKUP').when(customer('K1245')).isFree(),
  // Barraclough Seeds. They send more back than they send out.
  rule('BASE').when(customer('K1548'), service('economy'), zone('Z3')).becomes(cents(630)),
];
