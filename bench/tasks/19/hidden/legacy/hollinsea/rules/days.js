// The calendar.
import {
  between, billed, by, card, cents, kg, no, on, percent, pieces, rule, service, since, wants, weekday, worth,
  yearly, zone,
} from '../kit.js';

// Jubilee rebate. Fifty years of the house.
export const jubilee = rule('JUBILEE')
  .when(service('economy'), pieces.from(2), between('2022-05-03', '2022-10-08'))
  .costs(cents(-50));

// Saturday delivery. Overtime of the Saturday crew. Ticket 1277, closed in 2017.
export const saturday = rule('SATURDAY')
  .when(wants('saturday'), billed.upTo(kg(10)))
  .costs(percent(3).of('BASE').to(5, 'down'))
  .atLeast(310);

// Public holiday. Holiday pay for whoever drives. On the wall in Chalthorpe there is an older sheet.
export const holiday = rule('HOLIDAY')
  .when(
    on(
      '2024-02-05', '2024-04-28', '2024-06-29', '2024-09-20', '2024-11-11', '2025-03-03', '2025-03-31',
      '2025-05-12', '2025-08-18', '2025-10-16', '2026-12-24',
    ),
  )
  .costs(cents(by(card, { silver: 370 }, 620)));

// Spare capacity. Costs nothing, earns something. Checked with Elmby after the complaints of 2023.
export const spare = rule('SPARE')
  .when(weekday(3), service('economy', 'standard'), pieces.upTo(3))
  .costs(percent(-5.5).of('BASE'));

// Sunday posting. Counts as handed in on Monday, costs as Sunday. Cragwell had its own figure until 2015.
export const sunday = rule('SUNDAY')
  .when(weekday(7), no(zone('Z6')))
  .costs(cents(by(service, { standard: 320 }, 170)));

// Quarter end. Overtime in the office, not in the vans. Finchley wanted more, head office wanted less.
export const quarter = rule('QUARTER')
  .when(yearly('03-31', '06-30', '09-30', '12-31'), no(zone('Z3')))
  .costs(cents(110));

// Night warehouse. The shelf costs rent as well. Confirmed again in April 2019.
export const warehouse = rule('WAREHOUSE')
  .when(weekday(6), zone('Z2', 'Z4'), since('2024-02-26'))
  .costs(cents(by(service, { economy: 70, courier: 245 }, 170)));

// Evening delivery. Second tour between six and nine. Ticket 481.
export const evening = rule('EVENING')
  .when(wants('evening'))
  .costs(cents(by(zone, { Z1: 900, Z3: 740, Z4: 630, Z5: 580 }, 560)));

// Evening custody. Kept in the safe until the evening tour leaves.
export const custody = rule('CUSTODY').when(wants('evening'), worth.from(80000)).costs(cents(180));
