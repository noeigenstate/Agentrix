// Postcodes, one shelf for each first digit, as in the card index. Four digits are left: 0417 on shelf 3 is 30417.
// A card that is missing means zone T.
const SHELVES = [
  { // 0
    '0000-0199': 'Q', // Silverford, tour 18
    '0200-1399': 'P', // Redmouth, tour 17
    '1400-1899': 'Q', // Dalworth, tour 8
    '1900-1999': 'P', // Malthorpe, tour 24
    '2000-2299': 'P', // Ashgate, tour 20
    '2300-2399': 'Q', // Shelwell, tour 6
    '2400-2899': 'Q', // Uppershaw, tour 16
    '2900-3999': 'Q', // Finchdale, tour 6
    '4000-4299': 'P', // Watwick, tour 33
    '4300-4999': 'P', // Marlgate, tour 29
    '5000-5199': 'P', // Foxstead, tour 38
    '5300-5899': 'P', // Cragwell, tour 40
    '5900-7099': 'P', // Woodfield, tour 16
    '7100-7199': 'P', // Windwell, tour 41
    '7200-7599': 'R', // Falfield, tour 47
    '7600-7699': 'P', // Birchstoke, tour 31
    '7700-7899': 'R', // Newwick, tour 11
    '7900-7999': 'R', // Glenfield, tour 44
    '8000-8099': 'S', // Wilness, tour 23
    '8100-8299': 'T', // Elmshaw, tour 11
    '8300-8399': 'S', // Sedgethorpe, tour 27
    '8400-8599': 'S', // Heathworth, tour 46
    '8600-8799': 'R', // Coombestoke, tour 47
    '8800-8899': 'T', // Whinford, tour 19
    '8900-9799': 'T', // Newford, tour 16
    '9800-9999': 'S', // Fairmoor, tour 1
  },
  { // 1
    '0000-0299': 'S', // Fairmoor, the rest
    '0300-0799': 'R', // Pikeworth, tour 24
    '0800-0899': 'R', // Flintmouth, tour 9
    '0900-0999': 'T', // Larkcliffe, tour 20
    '1000-1099': 'R', // Sedgecombe, tour 42
    '1100-1399': 'S', // Hobcombe, tour 45
    '1400-2099': 'R', // Holmfield, tour 1
    '2100-2699': 'Q', // Gorsehurst, tour 36
    '2900-3099': 'P', // Hornbourne, tour 18
    '3100-3599': 'Q', // Yarrowwell, tour 48
    '3600-4299': 'S', // Cranmouth, tour 7
    '4300-4599': 'S', // Leighthorpe, tour 38
    '4600-4699': 'S', // Saltbourne, tour 1
    '4700-5099': 'S', // Langbridge, tour 16
    '5100-5599': 'T', // Stratmouth, tour 17
    '5600-6999': 'T', // Nethercombe, tour 2
    '7000-7099': 'T', // Upperthorpe, tour 42
    '7100-7199': 'T', // Grimsstoke, tour 42
    '7200-7599': 'T', // Ravenwick, tour 33
    '7600-8299': 'T', // Sedgemouth, tour 39
    '8300-8399': 'S', // Stanworth, tour 10
    '8400-9399': 'Q', // Rookgate, tour 12
    '9400-9499': 'R', // Barrowgate, tour 34
    '9500-9599': 'R', // Penton, tour 43
    '9600-9999': 'S', // Kirkfield, tour 15
  },
  { // 2
    '0000-0699': 'S', // Kirkfield, the rest
    '0700-0999': 'S', // Langstoke, tour 32
    '1000-2199': 'T', // Brockness, tour 16
    '2200-2299': 'R', // Chalstoke, tour 1
    '2300-3599': 'R', // Blackfield, tour 39
    '3600-3999': 'P', // Meremoor, tour 24
    '4600-4799': 'Q', // Ottermouth, tour 46
    '4800-6099': 'P', // Fenford, tour 24
    '6100-6699': 'P', // Malbridge, tour 40
    '6700-6799': 'P', // Swanwick, tour 47
    '6800-7199': 'P', // Cragcliffe, tour 7
    '7200-7299': 'P', // Stratwick, tour 7
    '7300-7599': 'P', // Grimsworth, tour 10
    '7600-8399': 'P', // Uppercombe, tour 44
    '8400-8599': 'P', // Stanford, tour 42
    '8600-9099': 'R', // Yarrowhaven, tour 3
    '9100-9999': 'Q', // Holmminster, tour 39
  },
  { // 3
    '0000-0199': 'Q', // Holmminster, the rest
    '0200-0699': 'P', // Rookton, tour 16
    '0700-2499': 'Q', // Mosston, tour 39
    '2500-2999': 'Q', // Coombewell, tour 46
    '3000-3699': 'R', // Pikewick, tour 4
    '3700-4099': 'S', // Ashminster, tour 26
    '4100-4199': 'S', // Alderthorpe, tour 19
    '4200-4399': 'S', // Alderley, tour 43
    '4400-4499': 'T', // Stonebridge, tour 12
    '4500-4899': 'T', // Caldworth, tour 7
    '4900-4999': 'T', // Haregate, tour 41
    '5000-5099': 'T', // Elmstoke, tour 20
    '5200-5299': 'T', // Birchbridge, tour 21
    '5300-5899': 'T', // Ottermoor, tour 34
    '5900-6099': 'T', // Hobhurst, tour 19
    '6100-6499': 'T', // Fordley, tour 27
    '6500-6799': 'T', // Fairhurst, tour 4
    '6800-6999': 'T', // Deepwell, tour 7
    '7000-7099': 'T', // Lincombe, tour 21
    '7100-7599': 'T', // Elmworth, tour 3
    '7600-8099': 'T', // Elmcliffe, tour 4
    '8100-8199': 'S', // Cragminster, tour 33
    '8200-8399': 'R', // Marlstoke, tour 38
    '8400-8799': 'Q', // Broadcliffe, tour 40
    '8800-9899': 'P', // Tormouth, tour 24
    '9900-9999': 'Q', // Ormsley, tour 1
  },
  { // 4
    '0000-0099': 'P', // Brockmouth, tour 48
    '0100-0199': 'P', // Quarnness, tour 29
    '0200-0399': 'P', // Honeythorpe, tour 43
    '0400-1199': 'Q', // Barrowford, tour 26
    '1200-2799': 'S', // Blackworth, tour 32
    '2800-3599': 'Q', // Redstoke, tour 26
    '3600-3699': 'P', // Overstead, tour 10
    '3700-4099': 'Q', // Stratbridge, tour 29
    '4500-4899': 'P', // Emberfield, tour 39
    '4900-5099': 'P', // Garnmouth, tour 7
    '5100-6699': 'P', // Deepford, tour 46
    '6700-6799': 'P', // Bramstead, tour 4
    '6800-6999': 'R', // Windcombe, tour 29
    '7000-7099': 'P', // Lowerley, tour 24
    '7100-7399': 'P', // Dalwick, tour 35
    '7400-7699': 'P', // Brammoor, tour 33
    '7700-7799': 'P', // Keldcliffe, tour 2
    '7800-8099': 'P', // Halworth, tour 12
    '8100-8399': 'Q', // Swanhaven, tour 22
    '8400-8699': 'Q', // Beckminster, tour 12
    '8700-8999': 'S', // Torhurst, tour 13
    '9000-9999': 'Q', // Caldminster, tour 11
  },
  { // 5
    '0000-0699': 'Q', // Caldminster, the rest
    '0700-1099': 'Q', // Whinwick, tour 17
    '1100-1599': 'Q', // Deepton, tour 37
    '1600-1899': 'P', // Skelthorpe, tour 22
    '1900-2099': 'Q', // Westhaven, tour 23
    '2100-2399': 'P', // Wilton, tour 17
    '2400-2799': 'P', // Lowershaw, tour 33
    '2800-2899': 'P', // Coombecliffe, tour 33
    '2900-3399': 'P', // Coombeworth, tour 20
    '3600-3799': 'P', // Quarnley, tour 13
    '3800-4099': 'P', // Falwick, tour 11
    '4100-4299': 'P', // Birchhurst, tour 35
    '4300-4499': 'P', // Chalminster, tour 38
    '4500-4699': 'P', // Millwell, tour 47
    '4700-5299': 'P', // Ottergate, tour 21
    '5300-5699': 'P', // Torham, tour 34
    '5700-6299': 'R', // Eaglestoke, tour 42
    '6300-6599': 'R', // Wathurst, tour 47
    '6600-7599': 'Q', // Rushwell, tour 46
    '7600-7899': 'Q', // Halham, tour 24
    '7900-9599': 'Q', // Fendale, tour 6
    '9600-9899': 'Q', // Rushdale, tour 38
    '9900-9999': 'R', // Lowerton, tour 13
  },
  { // 6
    '0000-0999': 'T', // Larkhurst, tour 37
    '1000-1099': 'T', // Deephaven, tour 32
    '1100-1299': 'T', // Whitemouth, tour 21
    '1300-2499': 'T', // Scarminster, tour 30
    '2500-2599': 'T', // Galehurst, tour 22
    '2600-3399': 'S', // Hornhurst, tour 4
    '3400-3799': 'S', // Slatestoke, tour 46
    '3800-3999': 'Q', // Longby, tour 39
    '4200-4399': 'T', // Stoneness, tour 45
    '4400-4599': 'R', // Finchstoke, tour 47
    '4600-4699': 'T', // Broadbridge, tour 19
    '4700-5399': 'S', // Ormshaven, tour 41
    '5400-5499': 'S', // Broadfield, tour 16
    '5500-5899': 'T', // Waldhurst, tour 33
    '5900-5999': 'R', // Oakcombe, tour 23
    '6000-6399': 'Q', // Slatewick, tour 19
    '6400-6599': 'P', // Ormsgate, tour 10
    '6600-7899': 'Q', // Caldstoke, tour 5
    '7900-7999': 'R', // Cornham, tour 32
    '8000-8799': 'S', // Thornfield, tour 25
    '8800-9099': 'R', // Hernfield, tour 23
    '9100-9599': 'R', // Netherby, tour 21
    '9600-9999': 'Q', // Garndale, tour 42
  },
  { // 7
    '0000-0899': 'S', // Halford, tour 16
    '0900-1099': 'T', // Kirkness, tour 3
    '1100-1899': 'R', // Sandness, tour 35
    '1900-1999': 'P', // Caldmoor, tour 43
    '2000-2299': 'Q', // Hazelgate, tour 31
    '2300-2799': 'P', // Stanbourne, tour 14
    '2800-3999': 'P', // Hornstead, tour 28
    '4000-4699': 'Q', // Carnhaven, tour 10
    '4700-5299': 'Q', // Bramford, tour 32
    '5300-5599': 'P', // Keldley, tour 18
    '5600-5799': 'P', // Whincliffe, tour 30
    '5800-5899': 'Q', // Sandmouth, tour 19
    '5900-5999': 'R', // Galemouth, tour 43
    '6000-6099': 'S', // Wilhurst, tour 32
    '6100-6499': 'T', // Silverbridge, tour 43
    '6500-6799': 'R', // Coldthorpe, tour 19
    '6800-6899': 'S', // Heathness, tour 37
    '6900-7399': 'T', // Cleeveshaw, tour 15
    '7400-7999': 'S', // Carnness, tour 32
    '8000-8499': 'Q', // Caldham, tour 5
    '8500-8599': 'R', // Whitehurst, tour 22
    '8600-8699': 'R', // Hazelworth, tour 45
    '8700-8799': 'P', // Gorsestoke, tour 11
    '8800-8899': 'R', // Heaththorpe, tour 14
    '8900-9299': 'R', // Raventon, tour 28
    '9300-9899': 'S', // Longton, tour 23
    '9900-9999': 'S', // Torley, tour 38
  },
  { // 8
    '0000-0899': 'S', // Torley, the rest
    '0900-0999': 'S', // Southmoor, tour 17
    '1000-1099': 'S', // Foxstoke, tour 43
    '1100-1199': 'S', // Mereminster, tour 30
    '1800-1999': 'R', // Lowercombe, tour 23
    '2000-2299': 'T', // Larkworth, tour 31
    '2300-2499': 'T', // Newstoke, tour 18
    '2500-2999': 'R', // Harethorpe, tour 24
    '3000-3299': 'R', // Kirkford, tour 40
    '3300-3499': 'R', // Blackstoke, tour 44
    '3500-3799': 'R', // Norhurst, tour 27
    '3800-3899': 'R', // Blackminster, tour 35
    '3900-4399': 'S', // Skelgate, tour 34
    '4400-5599': 'S', // Beckmouth, tour 31
    '5600-5799': 'S', // Norstead, tour 31
    '5800-5899': 'Q', // Hartford, tour 15
    '5900-6199': 'S', // Leighhaven, tour 39
    '6200-6599': 'T', // Larkgate, tour 32
    '6600-7099': 'T', // Dalhurst, tour 22
    '7100-7499': 'S', // Aldergate, tour 37
    '7500-7899': 'R', // Barrowcliffe, tour 40
    '7900-8299': 'T', // Gorseby, tour 9
    '8300-8399': 'T', // Waldcombe, tour 2
    '8400-8699': 'R', // Hernham, tour 41
    '8700-9099': 'Q', // Bramfield, tour 13
    '9100-9399': 'Q', // Flintwell, tour 14
    '9600-9699': 'Q', // Emberbridge, tour 30
    '9700-9899': 'S', // Stratham, tour 2
    '9900-9999': 'S', // Millfield, tour 40
  },
  { // 9
    '0000-1099': 'T', // Quarnstead, tour 3
    '1100-1399': 'T', // Cleevehaven, tour 40
    '1400-1699': 'R', // Stonemoor, tour 5
    '1700-4499': 'P', // Herncombe, tour 28
    '4500-5099': 'P', // Brentgate, tour 31
    '5100-6999': 'P', // Broadgate, tour 6
    '7000-7399': 'P', // Slatebridge, tour 21
    '7400-7599': 'P', // Wyhaven, tour 6
    '7600-7899': 'Q', // Garnhurst, tour 22
    '7900-7999': 'P', // Flinthaven, tour 20
    '8000-8299': 'Q', // Whinton, tour 11
    '8300-9999': 'Q', // Hernley, tour 1
  },
];

// Served from elsewhere.
const TOWNS = [
  ['S', '04150', '04199'], // Pendale, from Elmcliffe
  ['S', '09400', '09409'], // Pikegate, from Falwick
  ['Q', '14800', '14849'], // Oldfield, from Birchhurst
  ['Q', '26600', '26609'], // Flintcliffe, from Barrowgate
  ['R', '36650', '36699'], // Skelworth, from Hazelgate
  ['R', '47550', '47559'], // Newdale, from Slatewick
  ['Q', '48900', '48900'], // Wybridge, from Hobcombe
  ['R', '51750', '51750'], // Netherfield, from Torham
  ['Q', '54000', '54009'], // Brentwell, from Gorsehurst
  ['Q', '61750', '61759'], // Cleeveton, from Dalwick
  ['S', '65750', '65759'], // Galemoor, from Larkhurst
  ['Q', '69400', '69409'], // Blackcliffe, from Honeyham
  ['R', '74200', '74249'], // Emberthorpe, from Rushwell
  ['Q', '76250', '76259'], // Heathhaven, from Swanwick
  ['P', '85000', '85049'], // Sandbridge, from Larkcliffe
  ['S', '86400', '86449'], // Quarnmouth, from Quarnley
  ['R', '86650', '86659'], // Silverbourne, from Deepford
  ['S', '98050', '98050'], // Oldness, from Stoneness
  ['S', '99000', '99000'], // Ravenmoor, from Windcombe
];

export function zoneByPostcode(postcode) {
  const town = TOWNS.find(([, low, high]) => postcode >= low && postcode <= high);
  if (town) return town[0];
  const shelf = SHELVES[Number(postcode[0])], rest = postcode.slice(1);
  const card = Object.keys(shelf).find((range) => rest >= range.slice(0, 4) && rest <= range.slice(5));
  return shelf[card] ?? 'T';
}
