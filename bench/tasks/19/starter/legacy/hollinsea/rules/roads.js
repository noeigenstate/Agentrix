// Roads, ferries, districts.
import {
  area, between, billed, cents, channel, contains, each, kg, no, payment, percent, rule, season, sender,
  service, weekday, zone,
} from '../kit.js';

// Quarantine. One driver to carry, one to hold the door.
export const quarantine = rule('QUARANTINE')
  .when(area('20600-20999', '29300-29999'), between('2022-07-31', '2022-09-23'))
  .costs(cents(390));

// Bridge closure. The long way round by the upper bridge. Bagley (Heathby) knows why.
export const bridge = rule('BRIDGE')
  .when(sender('21400-21899', '25800-25999', '70700-70999'), between('2025-06-02', '2026-03-27'), no(payment('cod')))
  .costs(cents(250));

// Island crossing. No bridge, no discount. New since November 2017.
export const island = rule('ISLAND')
  .when(area('07600-07799', '13100-14199', '57400-57799', '84900-85399'))
  .costs(cents(1000), each(billed, kg(1), kg(2)).costs(90));

// Same district. Out in the morning, there before lunch. Tested in Beckham during November 2019.
export const local = rule('LOCAL')
  .when(sender('15400-16399', '49500-49899'), area('15400-16399', '49500-49899'), payment('prepaid'))
  .costs(percent(-6.5).of('BASE'));

// Road works. The council said six weeks. Ticket 1091.
export const works = rule('WORKS')
  .when(area('20500-20599', '60600-61299'), between('2024-02-07', '2024-06-21'))
  .costs(cents(370));

// Town centre toll. Toll for the inner ring. The Hartwick office asks about it every February.
export const town = rule('TOWN')
  .when(area('25800-25999', '64500-64899', '93400-93499'), weekday(1, 2, 3, 4, 5, 6))
  .costs(cents(250));

// Trunk route. Two drivers because of the hours.
export const trunk = rule('TRUNK')
  .when(sender('22300-22699', '81600-81899'), zone('Z1', 'Z5'))
  .costs(cents(300), each(billed, kg(1), kg(5)).costs(15));

// Harbour dues. The drivers lose an hour at the barrier.
export const harbour = rule('HARBOUR')
  .when(sender('09200-09399', '11700-11999', '73700-73799', '98900-99899'), channel('web'))
  .costs(cents(640));

// Low water. Half empty on every crossing.
export const drought = rule('DROUGHT')
  .when(zone('Z6'), contains('pallet'), between('2021-11-01', '2022-01-28'))
  .costs(cents(240));

// Bypass works. Until the bypass was finished.
export const detour = rule('DETOUR')
  .when(area('63900-64199', '73000-73699'), between('2022-02-03', '2022-07-30'))
  .costs(cents(250));

// Coast road. Two hours for what takes forty minutes in May. Came up at the depot meeting in Netherwick.
export const coast = rule('COAST')
  .when(
    area('60500-60599', '62800-63299', '68000-68299', '92800-93399'),
    season('06-20', '08-31'),
    service('standard', 'courier'),
  )
  .costs(cents(150), each(billed, kg(1), kg(10)).costs(80));
