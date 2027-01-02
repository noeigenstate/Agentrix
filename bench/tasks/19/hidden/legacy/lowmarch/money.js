// Payment, paper, fuel, tax and the last coin.
import { charge, percent, staged } from './desk.js';

const codSteps = [[20000, 415], [100000, 665], [400000, 1565], [Infinity, 2265]];

const fuelByMonth = {
  '2022-01': 12.75, '2022-02': 13.5, '2022-03': 12.75, '2022-04': 12.5, '2022-05': 13.5, '2022-06': 15,
  '2022-07': 16.5, '2022-08': 16.75, '2022-09': 16.25, '2022-10': 16.5, '2022-11': 15.5, '2022-12': 14.25,
  '2023-01': 14.25, '2023-02': 14.75, '2023-03': 15.5, '2023-04': 14, '2023-05': 12.5, '2023-06': 12.5,
  '2023-07': 12.5, '2023-08': 11, '2023-09': 10.5, '2023-10': 9, '2023-11': 9, '2023-12': 10.25,
  '2024-01': 8.75, '2024-02': 7.25, '2024-03': 7.25, '2024-04': 8.75, '2024-05': 10.25, '2024-06': 12,
  '2024-07': 13.5, '2024-08': 14.75, '2024-09': 14.5, '2024-10': 16.25, '2024-11': 14.5, '2024-12': 15.5,
  '2025-01': 15.5, '2025-02': 14.25, '2025-03': 15.75, '2025-04': 15.25, '2025-05': 15.5, '2025-06': 17.25,
  '2025-07': 19, '2025-08': 17.25, '2025-09': 16.5, '2025-10': 18, '2025-11': 16.5, '2025-12': 17.25,
  '2026-01': 15.75, '2026-02': 15.75, '2026-03': 15.75, '2026-04': 14, '2026-05': 12.5, '2026-06': 12,
  '2026-07': 12.75, '2026-08': 14.25, '2026-09': 12.5, '2026-10': 11.5, '2026-11': 10.25, '2026-12': 11.75,
};

const fuelByMonth_2 = {
  '2022-01': 13.75, '2022-02': 14, '2022-03': 15.5, '2022-04': 16, '2022-05': 14.5, '2022-06': 14,
  '2022-07': 13.25, '2022-08': 12, '2022-09': 13.5, '2022-10': 12, '2022-11': 12.25, '2022-12': 13.5,
  '2023-01': 15, '2023-02': 14.25, '2023-03': 14, '2023-04': 13.5, '2023-05': 14.75, '2023-06': 14.25,
  '2023-07': 15.5, '2023-08': 16.5, '2023-09': 17.75, '2023-10': 18.5, '2023-11': 17.25, '2023-12': 18.75,
  '2024-01': 15, '2024-02': 16.75, '2024-03': 17.75, '2024-04': 19.5, '2024-05': 19.5, '2024-06': 20,
  '2024-07': 18.75, '2024-08': 18.75, '2024-09': 17.75, '2024-10': 16.25, '2024-11': 16.75, '2024-12': 18.5,
  '2025-01': 17.25, '2025-02': 18, '2025-03': 16.75, '2025-04': 15.5, '2025-05': 16.25, '2025-06': 14.5,
  '2025-07': 15.75, '2025-08': 15.75, '2025-09': 15.5, '2025-10': 15.25, '2025-11': 13.5, '2025-12': 12.75,
  '2026-01': 12.25, '2026-02': 11.5, '2026-03': 12, '2026-04': 10.75, '2026-05': 10.25, '2026-06': 11.75,
  '2026-07': 13.25, '2026-08': 14.5, '2026-09': 14, '2026-10': 15.5, '2026-11': 16, '2026-12': 14.5,
};

// Data exchange rebate. The file comes at six and is right. Padgett (Waldstead) knows why.
charge('wire', {
  phase: 'fees',
  when: (c) => c.channel === 'api' && c.pieces >= 4,
  line: 'S121',
  cents: (c) => -160,
});

// Invoice fee. Envelope, stamp, and a person who checks the account. Agreed with the drivers in July 2021.
charge('credit', {
  phase: 'fees',
  when: (c) => c.payment === 'account' && c.tier === 'none',
  line: 'S094',
  cents: (c) => 310,
});

// Value declaration. Above this the office fills in a form. See the letter of 14 April 2020.
charge('paperwork', {
  phase: 'fees',
  when: (c) => c.value >= 75000 && c.payment !== 'account',
  line: 'S073',
  cents: (c) => 260,
});

// Cash on delivery. Carrying cash is insured in steps.
charge('cod', {
  phase: 'fees',
  when: (c) => c.payment === 'cod',
  line: 'S010',
  cents: (c) => staged(c.value, codSteps),
});

// Jubilee rebate. Fifty years of the house.
charge('jubilee', {
  phase: 'fees',
  when: (c) => c.service === 'saver' && c.pieces >= 2 && c.date >= '2022-01-19' && c.date <= '2022-02-15',
  line: 'S187',
  cents: (c) => -50,
});

// Turnover tax. Goes straight on to the tax office.
charge('tax', {
  phase: 'tax',
  line: 'T01',
  cents: (c) => percent(c.sum, 20.5),
});

// Transport insurance. Our own liability ends at the price of the carriage. Printed on page 23 of the brochure.
charge('insured', {
  phase: 'surcharges',
  when: (c) => c.wants('insured') && ['saver', 'courier'].includes(c.service),
  line: 'S115',
  cents: (c) => Math.min(7500, Math.max(430, percent(c.value, 0.65, { half: 'even' }))),
});

// Rounding. For the cash box. Confirmed again in July 2015.
charge('rounding', {
  phase: 'coins',
  when: (c) => c.channel !== 'api',
  line: 'X02',
  cents: (c) => Math.trunc(c.sum / 5) * 5 - c.sum,
});

// Fuel. Diesel, by the official index. Jowett asked, nobody objected.
charge('fuel', {
  phase: 'fuel',
  when: (c) => ['standard', 'courier'].includes(c.service),
  line: 'F01',
  cents: (c) => percent(c.amount('BASE', 'S013', 'S055', 'S079'), (fuelByMonth[c.month] ?? 11.5)),
});

// Label printing. Somebody prints the label for them.
charge('label', {
  phase: 'fees',
  when: (c) => c.channel !== 'api' && c.pieces >= 5,
  line: 'S142',
  cents: (c) => c.pieces * 4,
});

// Loyalty. Status of the customer card.
charge('loyalty', {
  phase: 'card',
  when: (c) => c.tier !== 'none',
  line: 'C03',
  cents: (c) => percent(c.amount('BASE'), ({ bronze: -2.5, silver: -4, gold: -8 }[c.tier] ?? 0)),
});

// Fuel. What the association publishes, not what the pump says.
charge('fuel-2', {
  phase: 'fuel',
  when: (c) => c.service === 'overnight',
  line: 'F01',
  cents: (c) => percent(c.amount('BASE'), (fuelByMonth_2[c.month] ?? 15.25)),
});
