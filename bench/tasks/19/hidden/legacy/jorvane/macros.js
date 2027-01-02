// Macros that somebody recorded into the workbook. Each belongs to a row that looks empty on the sheet.
import { MAX, ROUND, ROUNDUP } from './functions.js';

export const MACROS = {
  // Internal mail of Widdop Coffee. Shares our roof.
  32(v) {
    if (v.customer === 'K7970' && v.kind('document') && v.payment === 'prepaid' && v.pieces <= 1) {
      v.stop();
    }
  },

  // Noise by-law. Forklifts after eight need a permit in the summer.
  35(v) {
    if (v.opt('evening') && v.heaviest >= 35000 && v.zone === 'I' && v.md >= '07-01' && v.md <= '08-31') {
      v.add('Noise', 970);
    }
  },

  // Ormerod Upholstery: goodwill on insured breakables. Goodwill after the lost chandelier.
  151(v) {
    if (v.customer === 'K2873' && v.opt('fragile') && v.opt('insured') && v.service === 'priority'
      && v.weekday === 4) {
      v.add('Goodwill', -580);
    }
  },

  // Sutcliffe Linen: voucher THANKYOU3. Apology for the lost pallet, printed on a card.
  152(v) {
    if (v.customer === 'K5154' && v.coupon === 'THANKYOU3' && v.payment === 'account') {
      v.add('Promo', MAX(-2800, ROUND(v.H('BASE'), -33)));
    }
  },

  // Relief parcels to Malshaw. The day after the flood, at the request of the council.
  183(v) {
    if (v.to >= '23500' && v.to <= '23599' && v.date === '2025-04-09' && v.opt('call') && v.opt('signature')) {
      v.put('BASE', 290);
    }
  },

  // Hallam Electrical: full lorry to Silverford. A full load needs no sorting.
  184(v) {
    if (v.customer === 'K7552' && v.to >= '19000' && v.to <= '19499' && v.weight > 25000) {
      v.put('BASE', ROUNDUP(v.H('BASE'), 84, 10));
    }
  },

  // Standing order, Bellamy Paper to Redfield. Same van, same day, same door since the start.
  186(v) {
    if (v.customer === 'K3646' && v.to === '94917' && v.weekday === 6) {
      v.put('BASE', 805);
    }
  },

  // Leap day. The radio station had announced it.
  244(v) {
    if (v.date === '2024-02-29' && v.service === 'economy' && v.pieces <= 5) {
      v.add('Leap', -89);
    }
  },

  // Two door services, one door. Gold customers complained about paying for the same door twice.
  246(v) {
    if (v.H('Call') !== 0 && v.H('Signature') !== 0 && v.tier === 'gold' && v.zone === 'V' && v.weekday === 4) {
      v.put(['Signature'], 0);
    }
  },
};
