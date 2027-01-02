// Vouchers.
import {
  between, billed, card, cents, channel, kg, no, oneOf, percent, rule, service, soFar, voucher, zone,
} from '../kit.js';

// At most one of these: the list is asked from the top and the first that fits ends the asking.
export const gifts = oneOf([
  rule('GIFT')
    .when(voucher('FIFTY'), between('2023-01-14', '2023-02-10'), service('economy'))
    .costs(cents(-100)),
  rule('GIFT')
    .when(voucher('VILLAGE'), between('2024-07-23', '2024-08-22'), soFar.from(2250))
    .costs(cents(-490)),
  rule('GIFT').when(voucher('THISTLE'), between('2025-06-08', '2025-10-17')).costs(cents(-140)),
  rule('GIFT').when(voucher('THISTLE'), no(zone('Z1'))).costs(percent(-6.5).of('BASE')),
  rule('GIFT')
    .when(voucher('CANDLE'), between('2025-03-15', '2025-08-08'), card('none', 'bronze'))
    .costs(cents(-430)),
  rule('GIFT')
    .when(voucher('SADDLE'), between('2025-08-18', '2026-02-01'), channel('web'), soFar.from(5750))
    .costs(percent(-13).of('BASE'))
    .atLeast(-1150),
  rule('GIFT')
    .when(voucher('SADDLE'), between('2025-06-03', '2025-10-28'), service('standard', 'courier'), soFar.from(3750))
    .costs(cents(-370)),
  rule('GIFT')
    .when(voucher('QUILL'), between('2026-03-15', '2026-04-24'))
    .costs(percent(-19).of('BASE'))
    .atLeast(-650),
  rule('GIFT')
    .when(voucher('OLIVE'), between('2025-07-19', '2025-12-30'), zone('Z4'))
    .costs(percent(-23).of('BASE')),
  rule('GIFT').when(voucher('LEMON'), between('2025-09-16', '2026-02-16')).costs(percent(-20).of('BASE')),
  rule('GIFT')
    .when(voucher('GINGER'), between('2025-12-13', '2026-05-11'), soFar.from(5000))
    .costs(cents(-470)),
  rule('GIFT')
    .when(voucher('SKYLARK'), between('2023-03-02', '2023-07-18'), service('courier'))
    .costs(cents(-160)),
  rule('GIFT').when(voucher('EMBER'), between('2025-05-08', '2025-06-07')).costs(cents(-270)),
  rule('GIFT').when(voucher('EMBER'), soFar.from(6000)).costs(percent(-14).of('BASE')),
  rule('GIFT')
    .when(voucher('KETTLE'), between('2024-08-16', '2024-12-07'))
    .costs(percent(-11).of('BASE'))
    .atLeast(-700),
  rule('GIFT')
    .when(voucher('RIVER'), between('2025-09-28', '2026-02-01'))
    .costs(percent(-8.5).of('BASE'))
    .atLeast(-850),
  rule('GIFT').when(voucher('PEBBLE'), between('2025-05-25', '2025-09-20')).costs(cents(-520)),
  rule('GIFT').when(voucher('MEADOW'), between('2024-12-29', '2025-06-14')).costs(cents(-410)),
  rule('GIFT').when(voucher('ROBIN'), between('2025-11-28', '2026-02-18')).costs(cents(-570)),
  rule('GIFT')
    .when(voucher('BONFIRE'), between('2026-02-16', '2026-06-06'), soFar.from(5500))
    .costs(cents(-430)),
  rule('GIFT').when(voucher('PUDDLE'), between('2021-03-05', '2021-06-24')).costs(percent(-15.5).of('BASE')),
  rule('GIFT').when(voucher('BONFIRE'), soFar.from(6000)).costs(percent(-17.5).of('BASE')),
  rule('GIFT').when(voucher('BALLOON'), between('2022-02-09', '2022-03-31')).costs(percent(-9.5).of('BASE')),
  rule('GIFT')
    .when(voucher('ACORN'), between('2025-03-19', '2025-06-02'), soFar.from(4500))
    .costs(percent(-23).of('BASE'))
    .atLeast(-1200),
  rule('GIFT')
    .when(voucher('NUTMEG'), between('2024-05-11', '2024-10-03'), billed.upTo(kg(10)))
    .costs(cents(-440)),
  rule('GIFT')
    .when(voucher('DOORSTEP'), between('2026-01-05', '2026-07-02'), billed.from(kg(10)))
    .costs(percent(-10.5).of('BASE'))
    .atLeast(-850),
  rule('GIFT').when(voucher('COBWEB'), between('2022-10-30', '2023-01-21')).costs(percent(-7.5).of('BASE')),
  rule('GIFT').when(voucher('ORCHARD'), between('2024-04-18', '2024-06-06')).costs(cents(-130)),
  rule('GIFT')
    .when(voucher('ZEPHYR'), between('2025-07-11', '2025-11-02'), billed.upTo(kg(15)))
    .costs(cents(-350)),
  rule('GIFT')
    .when(voucher('TRAM'), between('2022-05-09', '2022-06-02'), service('economy'))
    .costs(cents(-490)),
  rule('GIFT')
    .when(voucher('CLOVER'), between('2025-10-11', '2026-01-25'), no(card('silver', 'gold')), soFar.from(4250))
    .costs(cents(-430)),
  rule('GIFT').when(voucher('OPENING'), between('2021-11-07', '2021-12-09')).costs(percent(-7.5).of('BASE')),
  rule('GIFT')
    .when(voucher('RIBBON'), between('2024-04-05', '2024-05-04'))
    .costs(percent(-8.5).of('BASE'))
    .atLeast(-1800),
  rule('GIFT').when(voucher('TROMBONE'), between('2022-02-25', '2022-05-29')).costs(percent(-5).of('BASE')),
  rule('GIFT').when(voucher('GARDEN'), between('2024-03-07', '2024-06-25')).costs(cents(-170)),
  rule('GIFT')
    .when(voucher('DRIFT'), between('2026-05-25', '2026-08-13'), soFar.from(2750))
    .costs(percent(-12.5).of('BASE')),
  rule('GIFT')
    .when(voucher('JUBILEE'), between('2026-01-18', '2026-06-22'), zone('Z3', 'Z4'))
    .costs(percent(-22).of('BASE'))
    .atLeast(-1600),
  rule('GIFT')
    .when(voucher('TEACUP'), between('2025-03-06', '2025-04-10'), billed.upTo(kg(5)))
    .costs(percent(-23.5).of('BASE')),
  rule('GIFT')
    .when(voucher('JASPER'), between('2026-03-15', '2026-07-30'), channel('desk'))
    .costs(percent(-14.5).of('BASE')),
  rule('GIFT').when(voucher('LOYAL'), between('2025-01-11', '2025-07-07')).costs(percent(-6.5).of('BASE')),
  rule('GIFT').when(voucher('LOYAL'), billed.upTo(kg(5))).costs(cents(-210)),
  rule('GIFT')
    .when(voucher('KITE'), between('2025-08-16', '2026-01-18'), soFar.from(2500))
    .costs(percent(-19.5).of('BASE'))
    .atLeast(-900),
  rule('GIFT')
    .when(voucher('NORTH'), between('2025-01-09', '2025-03-06'), zone('Z2'), soFar.from(3750))
    .costs(cents(-170)),
  rule('GIFT').when(voucher('MITTEN'), between('2022-05-16', '2022-08-06')).costs(percent(-19).of('BASE')),
  rule('GIFT').when(voucher('NORTH'), between('2025-10-13', '2025-12-16')).costs(percent(-12).of('BASE')),
]);
