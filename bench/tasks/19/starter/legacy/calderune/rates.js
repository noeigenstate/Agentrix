// Cents by weight (rows, up to so many kg) and zone (inner, ring, outer, fell, isle).
export const ZONES = ['inner', 'ring', 'outer', 'fell', 'isle'];

// A list made from another one. Further kilos go up by the same factor, in fives.
const raise = (list, factor, add, to) => ({
  ...list,
  cents: list.cents.map((row) => row.map((x) => Math.round((x * factor / 1000 + add) / to) * to)),
  further: list.further.map((x) => Math.round(x * factor / 1000 / 5) * 5),
});

export const Saver2023Rates = {
  kg: [2, 5, 10, 20, 30],
  cents: [
    [ 370,  430,  500,  590,  655],
    [ 465,  485,  580,  675,  685],
    [ 565,  535,  635,  740,  810],
    [ 675,  640,  750,  855,  875],
    [ 740,  700,  805,  925,  945],
  ],
  every: 2, further: [35, 35, 40, 65, 75],
};

export const SavRates = {
  kg: [2, 5, 10, 20, 30],
  cents: [
    [ 400,  465,  535,  635,  705],
    [ 500,  520,  625,  725,  780],
    [ 605,  575,  685,  795,  870],
    [ 725,  690,  805,  865,  940],
    [ 795,  750,  865,  995, 1015],
  ],
  every: 2, further: [40, 35, 45, 70, 80],
};
SavRates.cents[3][ZONES.indexOf('fell')] = 920; // erratum, was 865
SavRates.cents[1][ZONES.indexOf('isle')] = 735; // erratum, was 780

// 1.085 times the other list, to full 5.
export const Sav2Rates = raise(SavRates, 1085, 0, 5);

export const Standard2023Rates = {
  kg: [1, 3, 5, 7, 10, 15, 20, 25, 30],
  cents: [
    [ 510,  675,  695,  790,  865],
    [ 585,  720,  810,  850,  925],
    [ 675,  790,  800, 1020, 1070],
    [ 770,  895,  915, 1115, 1155],
    [ 895,  940, 1090, 1170, 1295],
    [ 990,  995, 1230, 1330, 1430],
    [1095, 1165, 1425, 1475, 1555],
    [1215, 1395, 1570, 1555, 1615],
    [1470, 1575, 1790, 1680, 1850],
  ],
  every: 1, further: [30, 40, 70, 70, 75],
};

export const StdRates = {
  kg: [1, 3, 5, 7, 10, 15, 20, 25, 30],
  cents: [
    [ 550,  660,  745,  850,  930],
    [ 630,  775,  870,  970,  995],
    [ 725,  850,  925, 1095, 1150],
    [ 830,  960,  985, 1200, 1240],
    [ 965, 1010, 1170, 1260, 1390],
    [1065, 1070, 1320, 1430, 1535],
    [1175, 1250, 1530, 1585, 1670],
    [1305, 1500, 1690, 1670, 1735],
    [1580, 1695, 1925, 1805, 1990],
  ],
  every: 1, further: [30, 45, 75, 75, 80],
};
StdRates.cents[1][ZONES.indexOf('fell')] = 915; // erratum, was 970
StdRates.cents[0][ZONES.indexOf('ring')] = 725; // erratum, was 660
StdRates.cents[2][ZONES.indexOf('outer')] = 860; // erratum, was 925

export const Std2Rates = {
  kg: [1, 3, 5, 7, 10, 15, 20, 25, 30],
  cents: [
    [ 620,  720,  805,  895, 1020],
    [ 720,  815,  915,  985, 1110],
    [ 875,  950, 1080, 1120, 1265],
    [ 970, 1020, 1195, 1305, 1335],
    [1030, 1175, 1300, 1440, 1480],
    [1175, 1380, 1370, 1580, 1710],
    [1290, 1530, 1615, 1690, 1965],
    [1505, 1705, 1895, 1890, 2225],
    [1670, 1930, 2035, 2080, 2385],
  ],
  every: 1, further: [45, 55, 60, 75, 65],
};
Std2Rates.cents[6][ZONES.indexOf('outer')] = 1645; // erratum, was 1615
Std2Rates.cents[0][ZONES.indexOf('inner')] = 635; // erratum, was 620

// 1.7 times the other list and 250 on top, to full 10.
export const OvnRates = raise(StdRates, 1700, 250, 10);

// 1.65 times the other list and 300 on top, to full 10.
export const Ovn2Rates = raise(Std2Rates, 1650, 300, 10);
