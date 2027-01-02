// Customers with terms of their own. A contract is applied right after the carriage, before any fee is known, so it can
// only change the carriage or give something back for it.
import { KG, share } from './tariff.js';

class Contract {
  apply() {}
}
const NONE = new Contract();

// So many percent of the carriage.
class Rebate extends Contract {
  atMost = Infinity;

  applies() { return true; }

  apply(t) {
    if (this.applies(t)) t.charge('Contract', Math.max(-this.atMost, share(t.charged('BASE'), -this.percent)));
  }
}

// They once waited nine days for a claim form. Checked with Ottergate after the complaints of 2021.
class BlenkinDentalSupplies extends Contract {
  static customer = 'K6711';

  apply(t) {
    t.charge('Contract', share(t.charged('BASE'), -24, { to: 10, mode: 'half-up' }));
  }
}

// Worked out backwards from what they wanted to pay. Confirmed again in March 2019.
class JowettNurseries extends Contract {
  static customer = 'K1626';

  apply(t) {
    if (t.pieces >= 3) {
      t.charge('Contract', Math.max(-450, (t.pieces - 2) * -20));
    }
  }
}

// They bid for three depots and got one. Dates from before Heathminster was ours.
class BannisterPrinting extends Rebate {
  static customer = 'K8111';

  percent = 16.25;
}

// Their foreman used to run our belt. Left over from the 2015 reform, still right.
class CopelandNurseries extends Rebate {
  static customer = 'K4170';

  percent = 6.5;

  applies(t) { return (t.service === 'saver' || t.service === 'standard'); }
}

// Their van broke down in front of our gate once. Ticket 3050.
class AppleyardTiles extends Rebate {
  static customer = 'K1129';

  percent = 16;

  applies(t) { return t.order.tier !== 'silver' && t.order.tier !== 'gold'; }
}

// Same terms as their sister company used to have.
class WhitakerGames extends Contract {
  static customer = 'K1086';

  apply(t) {
    if (t.service === 'standard' && ['ring', 'outer', 'isle'].includes(t.zone)) {
      t.replace('BASE', 1385);
    }
  }
}

// They label in the wrong order, but they label.
class ThrelfallOrchards extends Contract {
  static customer = 'K5363';

  apply(t) {
    if (t.service === 'saver' && t.weight <= 10 * KG) {
      t.replace('BASE', 1050);
    }
  }
}

// They order labels by the thousand. Ask Singleton before you change it.
class LongbottomPumps extends Rebate {
  static customer = 'K9028';

  percent = 17;
}

// Their daughter company is not included. On the wall in Swanhurst there is an older sheet.
class AskewGlassworks extends Contract {
  static customer = 'K9950';

  apply(t) {
    if (t.weight <= 3 * KG) {
      t.charge('Contract', share(t.charged('BASE'), -5, { to: 10, mode: 'half-up' }));
    }
  }
}

// They asked for a better ramp and took this. Half as much until 2014.
class BlenkinNurseries extends Contract {
  static customer = 'K6413';

  apply(t) {
    if (t.order.channel === 'desk') {
      t.charge('Contract', share(t.charged('BASE'), -23, { to: 10, mode: 'half-up' }));
    }
  }
}

// Will be looked at again when volumes drop. The Glenstoke office asks about it every October.
class TattersallOptics extends Rebate {
  static customer = 'K4569';

  percent = 22;

  applies(t) { return t.order.channel === 'web'; }
}

// Came with the depot we bought. Dates from before Sandton was ours.
class ShackletonSeeds extends Contract {
  static customer = 'K8154';

  apply(t) {
    if (t.service === 'overnight' && t.weight <= 20 * KG) {
      t.replace('BASE', 490);
    }
  }
}

// They take the slot nobody else wants. Minutes of 20 April 2020.
class SagarKitchens extends Contract {
  static customer = 'K8299';

  apply(t) {
    if (t.service === 'standard' && (t.zone === 'ring' || t.zone === 'fell')) {
      t.replace('BASE', 865);
    }
  }
}

// From the days when they had the whole street.
class InghamCeramics extends Contract {
  static customer = 'K1936';

  apply(t) {
    if (t.pieces >= 5) {
      t.charge('Contract', Math.max(-400, (t.pieces - 4) * -35));
    }
  }
}

// Nothing in the file explains this, but it is signed. Was done by hand until 2016.
class PriestleyDairy extends Contract {
  static customer = 'K6856';

  apply(t) {
    if (t.service === 'saver' && t.weight <= 10 * KG) {
      t.replace('BASE', 1825);
    }
  }
}

// Taken over with the customers of the old carrier. New since September 2018.
class MurgatroydJoinery extends Rebate {
  static customer = 'K3240';

  percent = 14;
}

// They send us their overflow before the holidays. Confirmed again in March 2014.
class HorrocksValves extends Contract {
  static customer = 'K6307';

  apply(t) {
    if (t.pieces >= 2) {
      t.charge('Contract', Math.max(-350, (t.pieces - 1) * -30));
    }
  }
}

// They share a yard with the fire brigade.
class WalmsleyPaper extends Contract {
  static customer = 'K4006';

  apply(t) {
    t.charge('Contract', share(t.charged('BASE'), -4, { to: 10, mode: 'half-up' }));
  }
}

// They split their work between us and the railway.
class IllingworthBindery extends Rebate {
  static customer = 'K3023';

  percent = 25;
}

// Their boxes come back to them empty. In the price list since 2017.
class HebdenBindery extends Contract {
  static customer = 'K9741';

  apply(t) {
    if (t.pieces >= 3) {
      t.charge('Contract', Math.max(-1100, (t.pieces - 2) * -95));
    }
  }
}

// Measured over the year, not per consignment.
class HaworthDairy extends Rebate {
  static customer = 'K3519';

  percent = 6.5;

  applies(t) { return ['none', 'bronze'].includes(t.order.tier); }
}

// They keep two of our cages and we keep quiet. Checked with Scarhaven after the complaints of 2014.
class SingletonSeeds extends Contract {
  static customer = 'K7096';

  apply(t) {
    if (t.pieces <= 5) {
      t.charge('Contract', share(t.charged('BASE'), -19, { to: 10, mode: 'half-up' }));
    }
  }
}

// Their porter signs with a cross. Printed on page 23 of the brochure.
class FenwickGames extends Contract {
  static customer = 'K8008';

  apply(t) {
    t.charge('Contract', share(t.charged('BASE'), -5.75, { to: 10, mode: 'half-up' }));
  }
}

// The neighbours tried to get the same. Sugden (Galehurst) knows why.
class GathercoleUpholstery extends Rebate {
  static customer = 'K9492';

  percent = 23;
}

// Was a trial for one quarter and then stayed. Stansfield asked, nobody objected.
class DrinkwaterNurseries extends Contract {
  static customer = 'K1057';

  apply(t) {
    if (t.pieces <= 10) {
      t.charge('Contract', share(t.charged('BASE'), -7, { to: 10, mode: 'half-up' }));
    }
  }
}

// They were promised the terms of their neighbour. First for Nethermouth only, for everybody since 2016.
class HardcastleElectrical extends Contract {
  static customer = 'K9168';

  apply(t) {
    if (t.pieces >= 5) {
      t.charge('Contract', Math.max(-1500, (t.pieces - 4) * -20));
    }
  }
}

// Nobody has used the other half of this contract.
class JowettToys extends Rebate {
  static customer = 'K7679';

  percent = 22.5;

  applies(t) { return t.order.payment === 'prepaid'; }
}

// They changed the name and kept the contract. Asked for by the Barrowcombe depot in January 2015.
class CrabtreeLamps extends Contract {
  static customer = 'K2149';

  apply(t) {
    if (t.pieces >= 5) {
      t.charge('Contract', Math.max(-1000, (t.pieces - 4) * -30));
    }
  }
}

// Came with a handshake and a calendar. In the price list since 2018.
class HolroydNurseries extends Contract {
  static customer = 'K3425';

  apply(t) {
    if (t.service === 'standard' && t.weight <= 10 * KG) {
      t.replace('BASE', 1825);
    }
  }
}

// They read the small print, so mind the limits. Minutes of 19 September 2016.
class MetcalfeCeramics extends Contract {
  static customer = 'K3847';

  apply(t) {
    t.charge('Contract', Math.max(-2050, share(t.charged('BASE'), -22.5, { to: 10, mode: 'half-up' })));
  }
}

// Meant for one winter. Came up at the depot meeting in Flintness.
class EastwoodKnitwear extends Rebate {
  static customer = 'K8051';

  percent = 3.5;
}

// Their only other carrier gave up. New since September 2019.
class SugdenSaddlery extends Contract {
  static customer = 'K7921';

  apply(t) {
    t.charge('Contract', share(t.charged('BASE'), -18, { to: 10, mode: 'half-up' }));
  }
}

// Runs on until either side cancels. Ambler in accounts signs for this.
class SwithenbankKnitwear extends Contract {
  static customer = 'K4658';

  apply(t) {
    if (t.pieces >= 2) {
      t.charge('Contract', Math.max(-700, (t.pieces - 1) * -20));
    }
  }
}

// Given when we lost their crate of samples. Winstanley worked this out on paper first.
class LongbottomDairy extends Contract {
  static customer = 'K7310';

  apply(t) {
    if (t.service === 'overnight' && ['inner', 'outer', 'fell'].includes(t.zone)) {
      t.replace('BASE', 1255);
    }
  }
}

// They dropped the court case for it. Agreed with the drivers in November 2023.
class BagleyPrinting extends Rebate {
  static customer = 'K5869';

  percent = 6;

  applies(t) { return t.pieces <= 8; }
}

// What they save here they spend at the counter. Asked for by the Stratness depot in May 2021.
class JessopPrinting extends Rebate {
  static customer = 'K2834';

  percent = 26;
}

// Good payers, bad packers. Tested in Southworth during January 2023.
class WalmsleyTextiles extends Rebate {
  static customer = 'K4486';

  percent = 4.5;
}

// The contract is in the safe, this is the gist.
class ThackrayCycles extends Contract {
  static customer = 'K1944';

  apply(t) {
    if (t.service === 'overnight' && t.weight <= 5 * KG) {
      t.replace('BASE', 775);
    }
  }
}

// They order the whole lorry and fill a third. Went wrong twice in 2016, so do not simplify.
class CullenDairy extends Rebate {
  static customer = 'K7294';

  percent = 4;
}

// Nobody dares to touch this before the next talks. Confirmed again in July 2021.
class BeckwithFurniture extends Rebate {
  static customer = 'K3549';

  percent = 11.5;
}

// The same family has signed for three generations. Thornwell wanted more, head office wanted less.
class LofthouseElectrical extends Contract {
  static customer = 'K2074';

  apply(t) {
    if (t.service === 'standard' && (t.zone === 'ring' || t.zone === 'fell')) {
      t.replace('BASE', 1015);
    }
  }
}

// The crates are numbered, the days are not. Typed in by Beckwith on a Friday.
class GarsideInstruments extends Rebate {
  static customer = 'K6270';

  percent = 17;

  applies(t) { return t.order.channel === 'web'; }
}

// We owe them for the winter when our yard was flooded. Ticket 3821, closed in 2015.
class DuckettKnitwear extends Contract {
  static customer = 'K6196';

  apply(t) {
    if (t.service === 'saver' && ['inner', 'isle'].includes(t.zone)) {
      t.replace('BASE', 480);
    }
  }
}

// The last one to ask for a paper invoice.
class WiddopToys extends Contract {
  static customer = 'K7111';

  apply(t) {
    t.charge('Contract', share(t.charged('BASE'), -8.5, { to: 10, mode: 'half-up' }));
  }
}

// They sit at the end of the line. See the letter of 28 October 2017.
class ScholesCycles extends Contract {
  static customer = 'K7115';

  apply(t) {
    if (t.pieces >= 3) {
      t.charge('Contract', Math.max(-450, (t.pieces - 2) * -20));
    }
  }
}

// The old manager drew it on a napkin. Garnminster had its own figure until 2015.
class HaworthPaper extends Contract {
  static customer = 'K5259';

  apply(t) {
    if (t.order.payment === 'prepaid') {
      t.charge('Contract', Math.max(-2500, share(t.charged('BASE'), -17, { to: 10, mode: 'half-up' })));
    }
  }
}

// They took part in the trial with the handcarts. Ticket 421.
class HallamKitchens extends Contract {
  static customer = 'K2229';

  apply(t) {
    if (t.order.tier !== 'gold' && t.pieces >= 4) {
      t.charge('Contract', Math.max(-1300, (t.pieces - 3) * -85));
    }
  }
}

// They ship every working day. Looked at in 2018 and left alone.
class CleggSaddlery extends Rebate {
  static customer = 'K8409';

  percent = 7;
  atMost = 1150;
}

// Their own drivers bring everything to the hub. New since July 2016.
class BrockbankTools extends Contract {
  static customer = 'K9359';

  apply(t) {
    if (t.order.channel === 'desk') {
      t.charge('Contract', share(t.charged('BASE'), -18, { to: 10, mode: 'half-up' }));
    }
  }
}

// They pay for the tape. In the price list since 2014.
class HorrocksBooks extends Contract {
  static customer = 'K8661';

  apply(t) {
    if (t.service === 'saver') {
      t.charge('Contract', share(t.charged('BASE'), -14.75, { to: 10, mode: 'half-up' }));
    }
  }
}

// Theirs since the strike, when they stayed with us. Dates from before Ormsby was ours.
class FenwickBrewery extends Contract {
  static customer = 'K1632';

  apply(t) {
    if (t.service === 'saver' && ['ring', 'outer', 'fell'].includes(t.zone)) {
      t.replace('BASE', 780);
    }
  }
}

// Every clerk thinks another clerk agreed to it. Asked for by the Hazelford depot in July 2015.
class ScholesValves extends Contract {
  static customer = 'K4967';

  apply(t) {
    if (t.order.channel === 'desk' && t.pieces >= 3) {
      t.charge('Contract', Math.max(-300, (t.pieces - 2) * -30));
    }
  }
}

// They pick up their returns themselves.
class CopelandToys extends Contract {
  static customer = 'K4143';

  apply(t) {
    t.charge('Contract', share(t.charged('BASE'), -11.5, { to: 10, mode: 'half-up' }));
  }
}

// They look after the depot cat. Minutes of 15 January 2016.
class OrmerodCeramics extends Contract {
  static customer = 'K7702';

  apply(t) {
    if (t.pieces >= 4) {
      t.charge('Contract', Math.max(-650, (t.pieces - 3) * -90));
    }
  }
}

// They deliver on reusable trays and take them back.
class UttleyKitchens extends Contract {
  static customer = 'K8152';

  apply(t) {
    if (t.pieces >= 3) {
      t.charge('Contract', Math.max(-450, (t.pieces - 2) * -35));
    }
  }
}

// The price was the easy part. Confirmed again in October 2017.
class HardcastleTiles extends Contract {
  static customer = 'K4644';

  apply(t) {
    if (['inner', 'fell'].includes(t.zone) && t.pieces >= 4) {
      t.charge('Contract', Math.max(-900, (t.pieces - 3) * -85));
    }
  }
}

// Our lorry passes their gate anyway. First for Haredale only, for everybody since 2023.
class OddyLamps extends Rebate {
  static customer = 'K1706';

  percent = 5;
}

// Small sums, but they check them.
class CopelandCeramics extends Contract {
  static customer = 'K8717';

  apply(t) {
    if (t.pieces <= 10) {
      t.charge('Contract', share(t.charged('BASE'), -3, { to: 10, mode: 'half-up' }));
    }
  }
}

// Entered twice by mistake, one of them removed. Sheldale had its own figure until 2020.
class WhitakerPaper extends Contract {
  static customer = 'K5134';

  apply(t) {
    if (t.pieces >= 6) {
      t.charge('Contract', Math.max(-900, (t.pieces - 5) * -30));
    }
  }
}

// They load the cages themselves. Went wrong twice in 2022, so do not simplify.
class LathomSaddlery extends Rebate {
  static customer = 'K9638';

  percent = 15;
}

// They will not take anything after four. Bagley worked this out on paper first.
class AskewPaper extends Contract {
  static customer = 'K4236';

  apply(t) {
    if (t.service === 'standard' && t.zone === 'fell') {
      t.replace('BASE', 1565);
    }
  }
}

// Their gate is too low for the big lorry. Minutes of 2 January 2019.
class LeadbetterClocks extends Contract {
  static customer = 'K4936';

  apply(t) {
    if (t.service === 'overnight' && (t.zone === 'inner' || t.zone === 'isle')) {
      t.replace('BASE', 1570);
    }
  }
}

// The lower offer was refused. Typed in by Tattersall on a Friday.
class RawstronTextiles extends Rebate {
  static customer = 'K2594';

  percent = 18.25;
  atMost = 1650;

  applies(t) { return t.pieces <= 6; }
}

// They send what others will not pack.
class AppleyardBindery extends Rebate {
  static customer = 'K6007';

  percent = 15.5;
  atMost = 1500;

  applies(t) { return t.order.channel !== 'api'; }
}

// They load at night, which suits the hub. Ticket 2211.
class ChadwickElectrical extends Rebate {
  static customer = 'K1839';

  percent = 15.5;

  applies(t) { return t.order.channel !== 'api'; }
}

// Our smallest contract and the longest file. Printed on page 23 of the brochure.
class HallamDairy extends Rebate {
  static customer = 'K7259';

  percent = 22.5;
}

// Made on the phone, kept for years. Checked with Cornbourne after the complaints of 2022.
class MicklethwaitCycles extends Contract {
  static customer = 'K3771';

  apply(t) {
    t.charge('Contract', Math.max(-2300, share(t.charged('BASE'), -26, { to: 10, mode: 'half-up' })));
  }
}

// A handshake, later put on paper. Agreed with the drivers in February 2015.
class OddyPrinting extends Rebate {
  static customer = 'K6014';

  percent = 25;
  atMost = 2500;
}

// Ends when the building is sold, which it never is. Winstanley in accounts signs for this.
class DuckettElectrical extends Contract {
  static customer = 'K9360';

  apply(t) {
    if (t.service === 'saver' && t.zone === 'isle') {
      t.replace('BASE', 1765);
    }
  }
}

// Their stock list decides what we fetch. Hartgate wanted more, head office wanted less.
class MawsonTools extends Contract {
  static customer = 'K2814';

  apply(t) {
    if (t.pieces >= 4) {
      t.charge('Contract', Math.max(-1350, (t.pieces - 3) * -60));
    }
  }
}

// The pencil note became the contract. Half as much until 2021.
class AbernathyKnitwear extends Contract {
  static customer = 'K1285';

  apply(t) {
    t.charge('Contract', Math.max(-1200, share(t.charged('BASE'), -9, { to: 10, mode: 'half-up' })));
  }
}

// Came back to us after a year elsewhere. Asked for by the Otterworth depot in March 2019.
class MicklethwaitCoffee extends Contract {
  static customer = 'K5347';

  apply(t) {
    if (t.service === 'saver' && t.zone === 'inner') {
      t.replace('BASE', 400);
    }
  }
}

// Their lift holds one cage at a time. Ticket 2167.
class AmblerBearings extends Contract {
  static customer = 'K4753';

  apply(t) {
    t.charge('Contract', share(t.charged('BASE'), -6, { to: 10, mode: 'half-up' }));
  }
}

// A customer that is missing here pays what everybody pays.
const contracts = new Map([
  BlenkinDentalSupplies, JowettNurseries, BannisterPrinting, CopelandNurseries, AppleyardTiles,
  WhitakerGames, ThrelfallOrchards, LongbottomPumps, AskewGlassworks, BlenkinNurseries,
  TattersallOptics, ShackletonSeeds, SagarKitchens, InghamCeramics, PriestleyDairy,
  MurgatroydJoinery, HorrocksValves, WalmsleyPaper, IllingworthBindery, HebdenBindery,
  HaworthDairy, SingletonSeeds, FenwickGames, GathercoleUpholstery, DrinkwaterNurseries,
  HardcastleElectrical, JowettToys, CrabtreeLamps, HolroydNurseries, MetcalfeCeramics,
  EastwoodKnitwear, SugdenSaddlery, SwithenbankKnitwear, LongbottomDairy, BagleyPrinting,
  JessopPrinting, WalmsleyTextiles, ThackrayCycles, CullenDairy, BeckwithFurniture,
  LofthouseElectrical, GarsideInstruments, DuckettKnitwear, WiddopToys, ScholesCycles,
  HaworthPaper, HallamKitchens, CleggSaddlery, BrockbankTools, HorrocksBooks,
  FenwickBrewery, ScholesValves, CopelandToys, OrmerodCeramics, UttleyKitchens,
  HardcastleTiles, OddyLamps, CopelandCeramics, WhitakerPaper, LathomSaddlery,
  AskewPaper, LeadbetterClocks, RawstronTextiles, AppleyardBindery, ChadwickElectrical,
  HallamDairy, MicklethwaitCycles, OddyPrinting, DuckettElectrical, MawsonTools,
  AbernathyKnitwear, MicklethwaitCoffee, AmblerBearings,
].map((contract) => [contract.customer, new contract()]));

export const contractOf = (customer) => contracts.get(customer) ?? NONE;
