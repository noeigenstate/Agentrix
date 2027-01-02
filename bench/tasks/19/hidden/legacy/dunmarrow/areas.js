// Dunmarrow by postcode. Every line starts a stretch that runs to the next line.
import { use } from './chain.js';

const STRETCHES = [
  [    0, 'N1'], // Shelthorpe, tour 20
  [  100, 'N2'], // Kirkshaw, tour 13
  [  700, 'N1'], // Coldminster, tour 23
  [  900, 'N1'], // Chalstoke, tour 7
  [ 1100, 'N1'], // Lowerfield, tour 28
  [ 1800, 'N1'], // Barrowhurst, tour 10
  [ 2000, 'N1'], // Carnwell, tour 31
  [ 2600, 'N2'], // Malmouth, tour 40
  [ 2700, 'N2'], // Grimsdale, tour 8
  [ 3000, 'N2'], // Whitemoor, tour 38
  [ 3100, 'N3'], // Eagledale, tour 39
  [ 3500, null], // Dalcliffe, not surveyed
  [ 3600, 'N1'], // Oakthorpe, tour 4
  [ 4400, 'N2'], // Dalwick, a town in Oakthorpe, driven from Honeyness
  [ 4410, 'N1'], // Oakthorpe again
  [ 4900, 'N1'], // Stonebourne, tour 16
  [ 5500, 'N1'], // Westcliffe, tour 40
  [ 7400, 'N1'], // Heathley, tour 18
  [ 7500, 'N1'], // Skelwell, tour 8
  [ 7700, 'N1'], // Emberthorpe, tour 2
  [ 8100, 'N2'], // Glenley, tour 28
  [ 8150, 'N3'], // Blackthorpe, a town in Glenley, driven from Heathley
  [ 8151, 'N2'], // Glenley again
  [ 8800, 'N1'], // Torness, tour 1
  [ 9000, 'N1'], // Cragcombe, tour 9
  [ 9500, 'N1'], // Hartley, tour 2
  [ 9600, 'N1'], // Malhurst, tour 5
  [10000, 'N1'], // Whinshaw, tour 36
  [10300, 'N1'], // Flintstead, tour 40
  [10400, 'N1'], // Heathminster, tour 4
  [10500, 'N1'], // Upperstead, tour 26
  [10900, 'N3'], // Holmton, tour 13
  [11100, 'N2'], // Linminster, tour 27
  [11300, 'N1'], // Hobham, tour 41
  [11900, 'N2'], // Southdale, tour 29
  [12000, 'N2'], // Gorsemouth, tour 37
  [12100, 'N3'], // Thornham, tour 20
  [12300, 'N3'], // Stratdale, tour 21
  [12500, null], // Cleevegate, not surveyed
  [12700, 'S1'], // Brockford, tour 31
  [12800, 'S3'], // Thornbridge, tour 6
  [12900, 'S3'], // Longgate, tour 36
  [13000, 'S3'], // Foxminster, tour 8
  [13300, 'S1'], // Mereby, tour 29
  [13400, 'S3'], // Windcombe, tour 9
  [14100, 'S1'], // Fordton, tour 8
  [14200, 'N3'], // Scarwick, tour 1
  [14300, 'N3'], // Leighmouth, tour 43
  [16100, 'N3'], // Windby, tour 8
  [16300, 'N2'], // Falcombe, tour 41
  [16900, 'N3'], // Alderby, tour 48
  [17000, 'N2'], // Emberbourne, tour 41
  [17600, 'N3'], // Watmouth, tour 47
  [18100, 'N3'], // Whiteton, tour 25
  [18200, 'N1'], // Oakford, tour 36
  [18600, 'N1'], // Saltworth, tour 35
  [18800, 'N1'], // Whinhurst, tour 28
  [19000, 'N1'], // Cranhaven, tour 29
  [19200, 'N1'], // Hernmoor, tour 23
  [19300, 'N2'], // Netherham, tour 43
  [19900, 'N2'], // Harebourne, tour 13
  [20000, null], // Scarstoke, not surveyed
  [20400, 'N2'], // Sedgehaven, tour 8
  [20600, 'S1'], // Fencombe, tour 30
  [21100, 'S1'], // Marlcliffe, tour 28
  [21300, 'N3'], // Langley, tour 5
  [21400, 'N2'], // Hernthorpe, tour 42
  [22300, 'N3'], // Hareworth, tour 14
  [22650, 'N1'], // Millstead, a town in Hareworth, driven from Lowerstoke
  [22700, 'N3'], // Hareworth again
  [22900, 'N2'], // Pikewick, tour 4
  [23000, 'N3'], // Penhurst, tour 2
  [23300, 'S1'], // Dalham, tour 11
  [24500, 'S3'], // Falstoke, tour 14
  [24600, 'S2'], // Millthorpe, tour 10
  [24650, 'N1'], // Eagleley, a town in Millthorpe, driven from Brentminster
  [24700, 'S2'], // Millthorpe again
  [25000, 'S3'], // Fordwell, tour 37
  [25300, 'S3'], // Carncliffe, tour 25
  [25400, 'S3'], // Fairness, tour 12
  [26300, 'S3'], // Coldness, tour 5
  [26700, 'S3'], // Ravenham, tour 23
  [27100, 'S3'], // Upperworth, tour 1
  [28500, 'S3'], // Stratbourne, tour 27
  [28600, 'S3'], // Greenminster, tour 15
  [28800, 'S2'], // Otterbridge, tour 13
  [29300, 'N3'], // Coldby, tour 27
  [29400, 'N3'], // Larkby, tour 15
  [29600, null], // Newhaven, not surveyed
  [29800, 'N3'], // Heathby, tour 37
  [30000, 'S1'], // Cranworth, tour 6
  [30300, 'S2'], // Otterwick, tour 29
  [30800, 'S1'], // Fairwell, tour 21
  [31100, 'S1'], // Stoneley, tour 39
  [31300, 'S1'], // Skelwick, tour 33
  [31600, 'S2'], // Quarnstoke, tour 31
  [31800, 'S3'], // Elmby, tour 19
  [32000, 'S3'], // Penfield, tour 44
  [32600, 'S3'], // Fordmoor, tour 17
  [33000, 'S3'], // Hobwell, tour 1
  [33100, 'S3'], // Cornmoor, tour 39
  [33300, 'S3'], // Oakstead, tour 15
  [34000, 'S3'], // Lowerley, tour 43
  [34600, 'S3'], // Sedgestead, tour 43
  [34900, 'S3'], // Alderminster, tour 32
  [35100, 'S3'], // Larkhurst, tour 31
  [35200, 'S2'], // Lowerstoke, tour 43
  [35400, 'S2'], // Honeymoor, tour 39
  [36900, 'N3'], // Falwell, tour 39
  [37000, 'S1'], // Elmstoke, tour 22
  [37150, 'S3'], // Alderthorpe, a town in Elmstoke, driven from Emberbourne
  [37160, 'S1'], // Elmstoke again
  [37500, 'N3'], // Birchcliffe, tour 47
  [37700, null], // Ravenworth, not surveyed
  [37800, 'S2'], // Honeyness, tour 1
  [38300, 'S3'], // Slatebourne, tour 7
  [38700, 'S2'], // Hobcliffe, tour 21
  [38800, 'N3'], // Hazelwell, tour 18
  [39700, 'S2'], // Stoneminster, a town in Hazelwell, driven from Watwell
  [39710, 'N3'], // Hazelwell again
  [40000, 'S2'], // Burndale, tour 17
  [40100, 'N3'], // Fenmoor, tour 40
  [40600, 'N2'], // Marlwell, tour 22
  [40700, 'N1'], // Keldness, tour 36
  [40900, 'N1'], // Holmham, tour 29
  [41000, 'N1'], // Elmgate, tour 35
  [41100, 'N1'], // Ashstoke, tour 15
  [41200, 'N2'], // Woodminster, tour 19
  [41700, 'N2'], // Westcombe, tour 1
  [41800, 'N1'], // Torstoke, tour 27
  [42000, 'N3'], // Kirkford, tour 33
  [42200, 'S2'], // Grimsshaw, tour 16
  [42900, 'N3'], // Ashwick, a town in Grimsshaw, driven from Caldstoke
  [42901, 'S2'], // Grimsshaw again
  [43900, 'S3'], // Upperwick, tour 21
  [44200, 'S3'], // Finchstead, tour 10
  [45000, 'S3'], // Finchcombe, tour 45
  [45200, 'S3'], // Crandale, tour 10
  [45700, 'S2'], // Glenmouth, tour 27
  [46000, 'S2'], // Watminster, tour 48
  [46300, 'S3'], // Norcliffe, tour 14
  [46550, 'N1'], // Southley, a town in Norcliffe, driven from Finchley
  [46600, 'S3'], // Norcliffe again
  [47200, 'S2'], // Broadwick, tour 27
  [47400, 'S3'], // Newbourne, tour 36
  [47500, 'S3'], // Longstead, tour 8
  [47600, 'S3'], // Marlhaven, tour 44
  [47700, 'S3'], // Dunmoor, tour 41
  [47850, 'N2'], // Garncliffe, a town in Dunmoor, driven from Galehurst
  [47860, 'S3'], // Dunmoor again
  [48100, 'S3'], // Skelton, tour 31
  [48400, 'S3'], // Overmouth, tour 13
  [48600, 'N3'], // Brenthaven, a town in Overmouth, driven from Malmouth
  [48650, 'S3'], // Overmouth again
  [49000, 'S3'], // Ravenbridge, tour 5
  [50600, 'S1'], // Westminster, tour 6
  [51000, 'S1'], // Windton, tour 30
  [51200, 'S2'], // Watwell, tour 25
  [53000, 'S3'], // Whiteham, tour 30
  [53100, 'S3'], // Larkshaw, tour 33
  [53600, 'S2'], // Foxwell, tour 4
  [53950, 'S1'], // Linbridge, a town in Foxwell, driven from Birchcliffe
  [53960, 'S2'], // Foxwell again
  [54100, 'S2'], // Shelfield, tour 42
  [54400, 'S2'], // Galehurst, tour 23
  [54800, 'S2'], // Dunminster, tour 47
  [55100, 'N3'], // Mossham, tour 19
  [55200, 'N3'], // Chalford, tour 24
  [55900, 'S2'], // Linfield, tour 17
  [56000, 'S1'], // Fenley, tour 47
  [56200, 'N2'], // Wyhaven, a town in Fenley, driven from Scarstoke
  [56201, 'S1'], // Fenley again
  [56300, 'S1'], // Barrowworth, tour 6
  [56400, null], // Stanley, not surveyed
  [56600, 'N2'], // Shelbourne, tour 13
  [56800, 'N2'], // Silvergate, tour 2
  [57000, 'N2'], // Swanton, tour 28
  [57200, 'S2'], // Dalshaw, a town in Swanton, driven from Keldton
  [57210, 'N2'], // Swanton again
  [57300, 'N1'], // Coombeworth, tour 27
  [57800, 'N1'], // Keldton, tour 9
  [58200, 'N1'], // Silverthorpe, tour 46
  [58400, 'N3'], // Deepstoke, tour 14
  [58900, 'N3'], // Brockley, tour 36
  [59000, 'N2'], // Heathbridge, tour 22
  [59300, 'S1'], // Emberstoke, a town in Heathbridge, driven from Dunminster
  [59350, 'N2'], // Heathbridge again
  [59400, 'N2'], // Haldale, tour 24
  [60400, 'N2'], // Barrowham, tour 47
  [60600, 'N3'], // Harewell, tour 13
  [60700, 'S1'], // Garnby, tour 34
  [61500, 'S1'], // Redmouth, tour 45
  [61550, 'S2'], // Cragby, a town in Redmouth, driven from Skelwell
  [61551, 'S1'], // Redmouth again
  [61800, 'S3'], // Westbridge, tour 34
  [62000, 'S3'], // Burnworth, tour 9
  [62400, 'S2'], // Halwell, tour 32
  [62500, 'S2'], // Overdale, tour 38
  [62700, 'S3'], // Millfield, tour 41
  [63100, 'S3'], // Barrowness, tour 25
  [63200, 'S3'], // Hornbridge, tour 26
  [63800, 'S3'], // Brentminster, tour 13
  [64100, null], // Ormsfield, not surveyed
  [64200, 'S3'], // Gorseness, tour 22
  [64350, 'N3'], // Yarrowshaw, a town in Gorseness, driven from Coldminster
  [64360, 'S3'], // Gorseness again
  [64500, 'S3'], // Broadhurst, tour 46
  [64700, 'S3'], // Burnbourne, tour 43
  [65000, 'S1'], // Mossfield, tour 28
  [65200, 'S1'], // Birchgate, tour 35
  [65700, 'S1'], // Deepminster, tour 15
  [65900, 'S1'], // Sandthorpe, tour 23
  [66600, 'S2'], // Longstoke, tour 38
  [66900, 'S1'], // Finchley, tour 16
  [67200, 'S1'], // Hazelham, tour 13
  [67400, 'S3'], // Wilhurst, tour 8
  [67600, 'S3'], // Garnley, tour 10
  [68600, 'S3'], // Sedgehurst, tour 10
  [68900, 'S2'], // Ormsford, tour 3
  [69400, 'N2'], // Newton, a town in Ormsford, driven from Hobcliffe
  [69410, 'S2'], // Ormsford again
  [69700, 'S1'], // Kirkworth, tour 22
  [70000, 'S1'], // Merebridge, tour 27
  [70100, 'N2'], // Hobstead, tour 7
  [70200, 'N3'], // Caldstoke, tour 43
  [70300, 'S1'], // Kirkton, tour 44
  [70700, 'N3'], // Grimsthorpe, tour 44
  [71100, 'N1'], // Bramgate, tour 22
  [71300, 'N3'], // Dunworth, tour 45
  [71500, null], // Caldton, not surveyed
  [71600, 'N3'], // Greenford, tour 46
  [71800, 'N2'], // Wygate, tour 48
  [72100, 'N1'], // Pencombe, tour 36
  [72500, 'N1'], // Blackhaven, tour 44
  [72600, 'N2'], // Yarrowhurst, tour 23
  [73100, 'N3'], // Blackbridge, tour 42
  [73300, 'S2'], // Otterham, tour 35
  [73900, 'S2'], // Broadley, tour 35
  [74600, 'S2'], // Ormsminster, tour 35
  [74900, 'S2'], // Carnham, tour 28
  [75400, 'S3'], // Galeminster, tour 40
  [75900, 'S3'], // Broadworth, tour 4
  [77000, 'S3'], // Hernbridge, tour 22
  [77200, 'S3'], // Malgate, tour 35
  [77600, 'S1'], // Coombeness, tour 41
  [79700, 'S3'], // Millmoor, tour 30
  [80000, 'S3'], // Overbridge, tour 26
  [80300, 'S2'], // Marlness, tour 26
  [81000, 'S3'], // Hernwell, tour 47
  [81700, 'S3'], // Whiteworth, tour 45
  [82100, 'S1'], // Aldermoor, tour 36
  [82700, 'S1'], // Redfield, tour 47
  [83500, null], // Blackstead, not surveyed
  [84100, 'S1'], // Greenham, tour 31
  [84300, 'N2'], // Falhaven, tour 20
  [84600, 'N3'], // Skelgate, tour 13
  [84700, 'N3'], // Wilcliffe, tour 18
  [85100, 'N2'], // Netherness, tour 38
  [85200, 'N1'], // Windthorpe, tour 15
  [85350, 'S2'], // Brentton, a town in Windthorpe, driven from Dunminster
  [85360, 'N1'], // Windthorpe again
  [85600, 'N1'], // Horndale, tour 39
  [85900, 'N2'], // Chalbourne, tour 5
  [86200, 'N2'], // Silverness, tour 22
  [86300, 'N2'], // Rookham, tour 25
  [86800, 'N1'], // Cleevehurst, tour 41
  [86900, 'N1'], // Skelby, tour 18
  [87000, 'N1'], // Mosshurst, tour 47
  [87600, 'N1'], // Beckworth, tour 38
  [88200, 'N3'], // Woodby, tour 4
  [88800, 'N3'], // Rookstead, tour 29
  [89700, 'S1'], // Hobhaven, tour 3
  [90100, 'S3'], // Larkton, tour 34
  [91500, 'S3'], // Slatethorpe, tour 45
  [93500, 'S3'], // Langshaw, tour 6
  [93700, 'S3'], // Netherwell, tour 18
  [93900, 'S3'], // Stancliffe, tour 36
  [94200, 'S3'], // Greenmoor, tour 29
  [95400, 'S2'], // Dalbourne, a town in Greenmoor, driven from Carnwell
  [95410, 'S3'], // Greenmoor again
  [95600, 'S3'], // Heaththorpe, tour 18
  [96300, 'S3'], // Keldstead, tour 45
  [96900, 'S3'], // Mereley, tour 8
  [97100, 'S3'], // Rushhurst, tour 12
  [97200, 'S2'], // Dunham, tour 15
  [98000, 'S2'], // Norbourne, tour 24
  [98500, 'S1'], // Ormswick, tour 19
  [99300, 'S1'], // Beckbourne, tour 40
  [99500, 'N1'], // Burnmouth, a town in Beckbourne, driven from Wygate
  [99501, 'S1'], // Beckbourne again
  [99700, 'S1'], // Rushbourne, tour 26
  [99900, 'N3'], // Millford, tour 16
];

function zoneOf(postcode) {
  let low = 0, high = STRETCHES.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (STRETCHES[middle][0] <= Number(postcode)) low = middle;
    else high = middle - 1;
  }
  return STRETCHES[low][1] ?? 'S3'; // as far as it gets
}

use(10, (q, next) => {
  q.zone = zoneOf(q.receiver);
  return next();
});

// Carncliffe to Silvergate. These two share a lorry every evening.
use(14, (q, next) => {
  if (q.sender >= '25300' && q.sender <= '25399' && q.receiver >= '56800' && q.receiver <= '56999') {
    q.zone = 'N1';
  }
  return next();
});

// Millthorpe to Stanley. These two share a lorry every evening.
use(13, (q, next) => {
  if (q.sender >= '24600' && q.sender <= '24999' && q.receiver >= '56400' && q.receiver <= '56599') {
    q.zone = 'S2';
  }
  return next();
});

// Haldale to Penhurst. These two share a lorry every evening.
use(12, (q, next) => {
  if (q.sender >= '59400' && q.sender <= '60399' && q.receiver >= '23000' && q.receiver <= '23299') {
    q.zone = 'N2';
  }
  return next();
});
