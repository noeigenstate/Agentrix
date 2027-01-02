// Which zone a postcode lies in. Written by first digit, as the sorters know it: everything below the limit belongs to
// the zone beside it, and the zone of a name that is not here is fell.
import { ZONES } from './rates.js';

const [INNER, RING, OUTER, FELL, ISLE] = ZONES;

const LIMITS = [
  ['00699', ISLE], // Fordthorpe, tour 21
  ['00999', ISLE], // Keldbridge, tour 16
  ['01099', ISLE], // Ottergate, tour 43
  ['01499', ISLE], // Ravenley, tour 21
  ['01999', OUTER], // Flintstoke, tour 9
  ['02099', FELL], // Overley, tour 26
  ['02699', OUTER], // Skelcliffe, tour 17
  ['02799', OUTER], // Fordcombe, tour 2
  ['03499', OUTER], // Honeystead, tour 30
  ['03599', OUTER], // Galeshaw, tour 38
  ['03999', ISLE], // Fordhaven, tour 24
  ['04799', FELL], // Blackwell, nobody has entered it properly
  ['05099', ISLE], // Millton, tour 16
  ['05299', ISLE], // Cleeveminster, tour 48
  ['05399', FELL], // Longford, tour 36
  ['05699', FELL], // Merebourne, tour 3
  ['06299', ISLE], // Caldford, tour 46
  ['06599', ISLE], // Silvercombe, tour 1
  ['07399', ISLE], // Oakdale, tour 48
  ['07799', OUTER], // Silvermouth, tour 5
  ['08699', ISLE], // Cleevecombe, tour 22
  ['09599', ISLE], // Horngate, tour 29
  ['10399', FELL], // Dunton, tour 1
  ['10899', ISLE], // Shelwell, tour 47
  ['11499', ISLE], // Larkdale, tour 42
  ['11599', ISLE], // Falham, tour 44
  ['11699', FELL], // Calddale, tour 46
  ['12399', OUTER], // Swanwick, tour 41
  ['12599', OUTER], // Finchminster, tour 36
  ['12799', RING], // Linhurst, tour 23
  ['12999', RING], // Ravengate, tour 12
  ['13199', OUTER], // Cragford, tour 47
  ['13599', INNER], // Leighstoke, tour 14
  ['13899', INNER], // Cleevemouth, tour 9
  ['15399', FELL], // Fencombe, nobody has entered it properly
  ['16099', INNER], // Woodham, tour 22
  ['16799', INNER], // Stanness, tour 48
  ['16899', INNER], // Windcombe, tour 31
  ['18299', INNER], // Cornworth, tour 5
  ['18399', INNER], // Pikeley, tour 47
  ['18599', INNER], // Brockhurst, tour 33
  ['18799', INNER], // Thornley, tour 16
  ['20299', INNER], // Wilshaw, tour 43
  ['20399', INNER], // Mossness, tour 45
  ['20599', RING], // Lowerworth, tour 4
  ['21399', RING], // Holmhaven, tour 26
  ['21499', OUTER], // Malmoor, tour 45
  ['21599', FELL], // Nethermouth, tour 8
  ['23099', ISLE], // Foxthorpe, tour 14
  ['23499', ISLE], // Penby, tour 2
  ['23999', ISLE], // Stanwell, tour 31
  ['24099', ISLE], // Slategate, tour 32
  ['24199', OUTER], // Carnbourne, tour 36
  ['24299', FELL], // Windhaven, tour 26
  ['24399', ISLE], // Wilfield, tour 10
  ['24499', FELL], // Whitemoor, tour 26
  ['25599', FELL], // Dunhurst, tour 26
  ['25799', FELL], // Stratley, nobody has entered it properly
  ['25899', FELL], // Sedgeton, tour 2
  ['26099', ISLE], // Pikecliffe, tour 23
  ['26499', ISLE], // Pikegate, tour 37
  ['26999', ISLE], // Fairmoor, tour 19
  ['29099', ISLE], // Elmmoor, tour 9
  ['29299', ISLE], // Newgate, tour 29
  ['29799', ISLE], // Blackton, tour 18
  ['30199', ISLE], // Stratness, tour 4
  ['30599', ISLE], // Mossley, tour 4
  ['30799', ISLE], // Oakminster, tour 36
  ['31099', FELL], // Torfield, tour 23
  ['31499', OUTER], // Langbourne, tour 5
  ['31699', FELL], // Deepley, tour 41
  ['31799', ISLE], // Malham, tour 35
  ['32199', ISLE], // Gorseton, tour 1
  ['32499', FELL], // Foxby, tour 41
  ['32799', OUTER], // Leighness, tour 22
  ['35899', FELL], // Ormsgate, tour 35
  ['36099', FELL], // Netherstead, tour 16
  ['36199', OUTER], // Westbridge, tour 12
  ['36899', OUTER], // Brentworth, tour 8
  ['37899', OUTER], // Uppercombe, tour 23
  ['37999', FELL], // Cranton, nobody has entered it properly
  ['38299', INNER], // Cragbourne, tour 37
  ['38899', INNER], // Brentfield, tour 17
  ['39099', INNER], // Fenbridge, tour 11
  ['39599', INNER], // Hornwell, tour 22
  ['40099', INNER], // Glenstoke, tour 20
  ['40199', INNER], // Langhurst, tour 46
  ['40399', INNER], // Marlbridge, tour 16
  ['41199', INNER], // Cornwell, tour 45
  ['41699', INNER], // Wystoke, tour 12
  ['41799', INNER], // Sandton, tour 15
  ['42799', OUTER], // Marlthorpe, tour 22
  ['43199', OUTER], // Penmoor, tour 36
  ['43299', RING], // Linstoke, tour 40
  ['43499', INNER], // Fairmouth, tour 30
  ['43899', INNER], // Greenshaw, tour 14
  ['43999', INNER], // Oakthorpe, tour 25
  ['44099', RING], // Penbridge, tour 25
  ['44399', RING], // Reddale, tour 17
  ['44799', OUTER], // Finchbridge, tour 8
  ['45299', ISLE], // Whinby, tour 41
  ['45999', ISLE], // Hareham, tour 31
  ['46299', ISLE], // Leighwell, tour 19
  ['46399', FELL], // Rookshaw, nobody has entered it properly
  ['46499', ISLE], // Galehurst, tour 21
  ['46599', ISLE], // Carnby, tour 43
  ['47699', FELL], // Milldale, tour 42
  ['47999', ISLE], // Galestoke, tour 34
  ['48099', ISLE], // Emberworth, tour 33
  ['48199', ISLE], // Eagledale, tour 31
  ['48299', ISLE], // Oldgate, tour 25
  ['48599', ISLE], // Caldham, tour 12
  ['48799', ISLE], // Elmshaw, tour 2
  ['49399', ISLE], // Ashby, tour 48
  ['49499', OUTER], // Newley, tour 34
  ['49899', OUTER], // Stonefield, tour 16
  ['50599', INNER], // Whinton, tour 23
  ['50799', INNER], // Finchmouth, tour 33
  ['51099', OUTER], // Beckstoke, tour 32
  ['51299', ISLE], // Normoor, tour 14
  ['52099', ISLE], // Oakworth, tour 27
  ['52199', ISLE], // Overness, tour 15
  ['52499', OUTER], // Yarrowstead, tour 43
  ['52799', RING], // Wybourne, tour 36
  ['52999', RING], // Hernwick, tour 44
  ['53199', FELL], // Burnmoor, tour 20
  ['54199', FELL], // Holmham, nobody has entered it properly
  ['54399', RING], // Broadley, tour 42
  ['54499', INNER], // Duncombe, tour 1
  ['54599', RING], // Chalham, tour 15
  ['55799', OUTER], // Netherminster, tour 48
  ['55899', RING], // Slatemouth, tour 11
  ['56499', INNER], // Slatethorpe, tour 15
  ['56699', OUTER], // Overstoke, tour 3
  ['57099', OUTER], // Stancliffe, tour 14
  ['57299', ISLE], // Torby, tour 36
  ['58099', FELL], // Glenshaw, tour 26
  ['58299', FELL], // Saltdale, tour 24
  ['58399', ISLE], // Watthorpe, tour 24
  ['58899', OUTER], // Waldness, tour 27
  ['59399', OUTER], // Southcliffe, tour 20
  ['59699', RING], // Sedgefield, tour 28
  ['60399', OUTER], // Netherstoke, tour 4
  ['60499', FELL], // Whinstead, tour 13
  ['60699', OUTER], // Swanstead, tour 6
  ['60799', INNER], // Hobshaw, tour 18
  ['61999', RING], // Emberfield, tour 44
  ['62399', INNER], // Langton, tour 24
  ['62499', INNER], // Deepwick, tour 34
  ['63399', FELL], // Ashwick, nobody has entered it properly
  ['63599', INNER], // Shelby, tour 23
  ['63699', INNER], // Stonegate, tour 16
  ['63899', INNER], // Barrowbridge, tour 19
  ['64499', OUTER], // Saltwick, tour 46
  ['64799', FELL], // Ravenness, tour 23
  ['65399', RING], // Nordale, tour 14
  ['65499', OUTER], // Harestead, tour 17
  ['65599', FELL], // Hornminster, tour 1
  ['66299', FELL], // Thornton, tour 8
  ['66599', ISLE], // Eaglehurst, tour 33
  ['67499', OUTER], // Rookwick, tour 47
  ['67799', FELL], // Barrowley, tour 24
  ['67899', FELL], // Whitehurst, tour 34
  ['68399', FELL], // Dunmouth, tour 44
  ['69399', FELL], // Heathfield, tour 3
  ['71499', RING], // Blackminster, tour 17
  ['71699', INNER], // Gorsewell, tour 43
  ['72099', RING], // Brentton, tour 46
  ['72199', INNER], // Hazelford, tour 38
  ['72299', INNER], // Falbridge, tour 30
  ['72499', INNER], // Deepton, tour 43
  ['72599', INNER], // Glenmoor, tour 7
  ['72899', INNER], // Oldmoor, tour 44
  ['73299', RING], // Westhurst, tour 41
  ['73599', FELL], // Ashmoor, tour 24
  ['73799', ISLE], // Blackworth, tour 22
  ['75399', FELL], // Whinness, tour 19
  ['76199', ISLE], // Longmoor, tour 6
  ['76599', ISLE], // Fairthorpe, tour 39
  ['76699', ISLE], // Hobstoke, tour 42
  ['76799', ISLE], // Halgate, tour 27
  ['76999', OUTER], // Silverton, tour 14
  ['78199', OUTER], // Yarrowham, tour 28
  ['78799', RING], // Galeton, tour 40
  ['79699', RING], // Cranthorpe, tour 21
  ['80099', RING], // Fairdale, tour 39
  ['80799', OUTER], // Scarton, tour 36
  ['81599', FELL], // Eaglefield, tour 9
  ['81799', ISLE], // Southby, tour 38
  ['81899', ISLE], // Sheldale, tour 10
  ['82299', FELL], // Mossbridge, tour 6
  ['82599', ISLE], // Mossham, tour 43
  ['82999', ISLE], // Garnbridge, tour 34
  ['83499', OUTER], // Hazelwick, tour 26
  ['83999', OUTER], // Millness, tour 30
  ['84199', FELL], // Gorsewick, nobody has entered it properly
  ['84799', ISLE], // Rookness, tour 12
  ['85399', ISLE], // Rushmoor, tour 42
  ['85699', FELL], // Brockstoke, tour 35
  ['85799', FELL], // Bramton, tour 16
  ['85899', OUTER], // Watdale, tour 2
  ['86599', OUTER], // Garncombe, tour 38
  ['86699', FELL], // Birchmouth, tour 19
  ['87399', ISLE], // Quarnworth, tour 47
  ['88099', FELL], // Fairford, tour 46
  ['88299', OUTER], // Cranness, tour 23
  ['88399', INNER], // Alderhurst, tour 18
  ['88899', INNER], // Stonehaven, tour 10
  ['89199', RING], // Waldbridge, tour 16
  ['89599', RING], // Norworth, tour 42
  ['89699', RING], // Wygate, tour 1
  ['90099', INNER], // Sandfield, tour 34
  ['90499', RING], // Kirkmoor, tour 14
  ['90999', FELL], // Hobness, tour 45
  ['91799', OUTER], // Sandmoor, tour 41
  ['91899', RING], // Oakbourne, tour 19
  ['92599', OUTER], // Halham, tour 27
  ['92799', FELL], // Holmton, tour 37
  ['92999', FELL], // Malbridge, nobody has entered it properly
  ['93399', ISLE], // Redfield, tour 18
  ['94099', ISLE], // Elmhaven, tour 8
  ['94799', FELL], // Winddale, tour 25
  ['95599', ISLE], // Cornness, tour 23
  ['95799', FELL], // Overhaven, tour 10
  ['95999', ISLE], // Greenstead, tour 11
  ['96899', FELL], // Rushmouth, tour 34
  ['97199', ISLE], // Lowergate, tour 20
  ['97899', ISLE], // Emberhaven, tour 24
  ['97999', OUTER], // Stoneby, tour 8
  ['98099', FELL], // Alderworth, tour 12
  ['98199', FELL], // Flintfield, tour 38
  ['98599', FELL], // Newthorpe, tour 33
  ['98699', ISLE], // Honeymouth, tour 46
  ['99999', ISLE], // Redby, tour 47
];

// Towns that are driven from the neighbouring district.
const TOWNS = [
  ['02350', '02359', 'ring'], // Scargate, from Galehurst
  ['08350', '08359', 'fell'], // Stoneton, from Dunmouth
  ['18950', '18950', 'outer'], // Carnthorpe, from Halgate
  ['22000', '22009', 'fell'], // Larkwick, from Wystoke
  ['38100', '38100', 'fell'], // Holmstead, from Holmham
  ['44300', '44349', 'inner'], // Honeycliffe, from Cranthorpe
  ['44950', '44959', 'outer'], // Rookhaven, from Barrowley
  ['50000', '50009', 'fell'], // Stratworth, from Scarton
  ['51850', '51859', 'fell'], // Upperley, from Fencombe
  ['52650', '52659', 'outer'], // Deepfield, from Stratness
  ['58550', '58550', 'inner'], // Forddale, from Finchbridge
  ['68200', '68200', 'ring'], // Hornworth, from Beckstoke
  ['69050', '69059', 'isle'], // Foxness, from Windhaven
  ['72750', '72759', 'isle'], // Garnshaw, from Shelby
  ['79850', '79859', 'fell'], // Burncombe, from Eaglefield
  ['85000', '85000', 'outer'], // Broadworth, from Yarrowham
  ['89050', '89099', 'outer'], // Saltford, from Eagledale
  ['90650', '90699', 'outer'], // Mosswell, from Cragbourne
];

export function zoneOf(postcode) {
  const town = TOWNS.find(([low, high]) => postcode >= low && postcode <= high);
  return town ? town[2] : LIMITS.find(([last]) => postcode <= last)[1];
}
