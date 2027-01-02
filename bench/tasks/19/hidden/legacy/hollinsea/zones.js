// Hollinsea zone by zone. A postcode in no list belongs to Z6.
import { all, area, customer, sender, service } from './kit.js';

// Towns first: they lie in one district and are driven from another.
const TOWNS = {
  '03300-03300': 'Z3', // Cranmoor, from Fenshaw
  '05300-05300': 'Z6', // Quarnstoke, from Kirkthorpe
  '22750-22750': 'Z4', // Fairford, from Broadley
  '26600-26600': 'Z2', // Yarrowworth, from Blackshaw
  '27850-27859': 'Z4', // Mossby, from Lowerhurst
  '36900-36909': 'Z1', // Beckcliffe, from Brockton
  '39850-39899': 'Z1', // Ravenstoke, from Marlness
  '48050-48059': 'Z6', // Westgate, from Marlness
  '54400-54409': 'Z4', // Beckley, from Malworth
  '57550-57559': 'Z6', // Bramford, from Leighby
  '61000-61009': 'Z2', // Langfield, from Fenshaw
  '67600-67609': 'Z1', // Chalwick, from Falmouth
  '71550-71599': 'Z4', // Wybridge, from Silvershaw
  '72300-72349': 'Z1', // Overshaw, from Windwick
  '74300-74300': 'Z5', // Cranton, from Kirkhurst
  '84050-84050': 'Z5', // Corncliffe, from Chalford
  '84550-84550': 'Z4', // Keldwick, from Burnhurst
  '90200-90249': 'Z2', // Gorsewick, from Rookgate
  '91750-91750': 'Z1', // Hornhurst, from Rushhurst
  '97900-97909': 'Z6', // Gorseton, from Lincliffe
};

const DISTRICTS = {
  Z1: [
    '01900-02599', // Rookgate, tour 8
    '02600-03199', // Haremouth, tour 37
    '16400-17199', // Westcombe, tour 21
    '17200-17599', // Fairham, tour 9
    '17600-17799', // Watwick, tour 21
    '18500-18599', // Foxbridge, tour 48
    '19200-19399', // Grimsley, tour 29
    '19400-19699', // Finchbourne, tour 19
    '19700-19899', // Marlley, tour 20
    '25000-25499', // Grimswick, tour 26
    '26000-26099', // Heathham, tour 7
    '26100-26499', // Galemoor, tour 34
    '26500-26799', // Yarrowstead, tour 26
    '26900-26999', // Gorseworth, tour 5
    '40500-40999', // Oakstead, tour 11
    '41900-42999', // Halcombe, tour 6
    '48300-48499', // Strathaven, tour 40
    '48500-48699', // Honeyness, tour 35
    '48700-49499', // Rookbridge, tour 37
    '49500-49899', // Marlness, tour 45
    '49900-50099', // Torstead, tour 9
    '50100-50199', // Stanhurst, tour 29
    '58000-58299', // Hornmoor, tour 4
    '70500-70599', // Hernhurst, tour 11
    '70600-70699', // Langmouth, tour 39
    '71100-71499', // Whinthorpe, tour 17
    '71500-71899', // Broadley, tour 14
    '72000-72099', // Malworth, tour 27
    '72100-72199', // Lincliffe, tour 28
    '75300-77099', // Coldshaw, tour 38
    '77100-77299', // Lowerhurst, tour 31
    '77600-77899', // Bramwell, tour 14
    '77900-78099', // Garngate, tour 3
    '78100-78699', // Waldmouth, tour 42
    '78700-78999', // Fenfield, tour 36
    '79000-79099', // Dunwick, tour 6
    '79100-79299', // Nethermoor, tour 6
    '79300-79399', // Watgate, tour 39
    '79400-80199', // Ravenstead, tour 14
    '80300-81099', // Windhurst, tour 1
    '81100-81499', // Elmshaw, tour 37
    '81500-81599', // Bramgate, tour 32
  ],
  Z2: [
    '00500-01899', // Caldcliffe, tour 25
    '03200-03499', // Wilminster, tour 8
    '04200-04399', // Coldmoor, tour 21
    '04400-04499', // Uppercliffe, tour 18
    '04500-04699', // Longfield, tour 24
    '05000-05499', // Falmouth, tour 33
    '13100-14199', // Waldhaven, tour 16
    '14200-14299', // Elmness, tour 12
    '15400-16399', // Leighfield, tour 7
    '17800-18299', // Skelley, tour 30
    '18300-18499', // Linshaw, tour 45
    '18600-19199', // Dalwick, tour 13
    '19900-19999', // Sedgemouth, tour 11
    '23800-24999', // Gorsemoor, tour 11
    '25500-25799', // Alderbridge, tour 21
    '32700-32999', // Grimsmouth, tour 25
    '41000-41899', // Larkham, tour 35
    '43000-43099', // Rushstead, tour 4
    '43100-43699', // Mosshaven, tour 30
    '48000-48299', // Burnford, tour 40
    '50200-50399', // Kirkcombe, tour 21
    '57400-57799', // Brockton, tour 26
    '57800-57999', // Barrowworth, tour 41
    '59500-59599', // Wythorpe, tour 12
    '66600-66699', // Mereton, tour 32
    '66700-67199', // Caldhaven, tour 19
    '69100-69199', // Lowerford, tour 29
    '69200-69699', // Aldermouth, tour 11
    '71000-71099', // Burnstoke, tour 26
    '71900-71999', // Emberwell, tour 3
    '72200-72499', // Meregate, tour 45
    '73800-73999', // Cragby, tour 18
    '74100-74499', // Saltness, tour 1
    '74500-74699', // Elmminster, tour 36
    '80200-80299', // Netherwick, tour 43
    '96300-97999', // Ottermoor, tour 7
    '98000-98099', // Brockby, tour 21
  ],
  Z3: [
    '03500-04199', // Quarnley, tour 35
    '04700-04999', // Penstoke, tour 5
    '05600-06499', // Hernstead, tour 25
    '07800-07999', // Fairness, tour 14
    '20000-20099', // Ashness, tour 1
    '20100-20499', // Penminster, tour 24
    '22300-22699', // Shelthorpe, tour 37
    '22700-23099', // Stanshaw, tour 24
    '25800-25999', // Millton, tour 13
    '26800-26899', // Fordbourne, tour 18
    '27000-27199', // Millmoor, tour 15
    '31600-32299', // Grimsford, tour 37
    '32300-32699', // Saltshaw, tour 30
    '40300-40499', // Slatemouth, tour 3
    '50900-51999', // Skelstoke, tour 24
    '56400-56599', // Garnshaw, tour 33
    '56800-57099', // Beckwick, tour 19
    '57100-57399', // Chalford, tour 12
    '58300-59399', // Blackthorpe, tour 47
    '59400-59499', // Harestead, tour 6
    '59600-60299', // Cragthorpe, tour 38
    '60500-60599', // Linmoor, tour 44
    '60600-61299', // Kirkthorpe, tour 16
    '61300-62699', // Crancombe, tour 40
    '62700-62799', // Flintham, tour 23
    '66500-66599', // Glengate, tour 4
    '67200-67299', // Scarley, tour 26
    '70700-70999', // Westthorpe, tour 35
    '73700-73799', // Falcombe, tour 11
    '74000-74099', // Saltford, tour 30
    '74700-75299', // Finchley, tour 19
    '81600-81899', // Wilwick, tour 23
    '83000-83999', // Stratton, tour 14
    '84000-84299', // Leighshaw, tour 44
    '87600-88599', // Cleeveton, tour 14
  ],
  Z4: [
    '00000-00499', // Mereley, tour 5
    '06500-06999', // Rookworth, tour 33
    '08000-08199', // Yarrowwell, tour 36
    '08200-09199', // Eagleworth, tour 4
    '09200-09399', // Halstead, tour 44
    '11100-11599', // Marlgate, tour 1
    '12000-12099', // Cleevewell, tour 27
    '12100-12699', // Newness, tour 17
    '12700-13099', // Skelcombe, tour 5
    '20500-20599', // Scarmouth, tour 25
    '23100-23399', // Glenham, tour 8
    '33500-34499', // Sedgewell, tour 32
    '35400-35699', // Gorseham, tour 43
    '35700-36599', // Malmoor, tour 7
    '37300-37499', // Ashmouth, tour 7
    '38000-38399', // Southhurst, tour 20
    '38400-38999', // Thornbourne, tour 4
    '39000-40299', // Holmford, tour 33
    '44400-44699', // Dunmoor, tour 33
    '45700-45799', // Caldwell, tour 43
    '47100-47499', // Thornthorpe, tour 15
    '47500-47999', // Rushhurst, tour 3
    '50400-50899', // Oldhurst, tour 39
    '52000-52199', // Eaglemouth, tour 32
    '55400-56399', // Blackworth, tour 45
    '56600-56799', // Galeley, tour 45
    '60300-60399', // Falness, tour 37
    '60400-60499', // Stanford, tour 48
    '67300-67399', // Westwick, tour 18
    '68000-68299', // Shelton, tour 11
    '68300-68799', // Hazelby, tour 10
    '68800-69099', // Quarngate, tour 1
    '72500-72599', // Dalthorpe, tour 11
    '73000-73699', // Coldminster, tour 20
    '81900-82899', // Wilthorpe, tour 19
    '90000-90599', // Stonebourne, tour 42
    '96000-96299', // Brentwell, tour 45
    '98100-98199', // Sedgeham, tour 4
  ],
  Z5: [
    '07600-07799', // Pikecliffe, tour 20
    '09400-09899', // Otterness, tour 36
    '10100-10599', // Hartwick, tour 3
    '10600-10699', // Cragham, tour 7
    '10700-11099', // Greenness, tour 22
    '11600-11699', // Honeyford, tour 43
    '11700-11999', // Brentley, tour 20
    '20600-20999', // Burnhurst, tour 18
    '21000-21399', // Saltgate, tour 25
    '21400-21899', // Rushwell, tour 42
    '21900-22299', // Elmby, tour 20
    '27200-27699', // Sandminster, tour 6
    '27700-28899', // Fenshaw, tour 43
    '30200-30299', // Oldstead, tour 20
    '30900-31099', // Brentshaw, tour 2
    '31100-31599', // Norfield, tour 13
    '35300-35399', // Ormsby, tour 48
    '37100-37299', // Flintwick, tour 25
    '37500-37599', // Kirkhurst, tour 29
    '37900-37999', // Coombecliffe, tour 21
    '44000-44399', // Garnbridge, tour 20
    '44700-44899', // Maldale, tour 48
    '44900-45699', // Windwick, tour 38
    '45800-46199', // Skeldale, tour 23
    '46200-46299', // Windton, tour 48
    '46300-47099', // Leighby, tour 13
    '53900-54099', // Ravenford, tour 31
    '54100-54799', // Millhurst, tour 42
    '55200-55399', // Redcliffe, tour 30
    '62800-63299', // Eagleley, tour 31
    '63500-63899', // Woodwell, tour 32
    '64200-64499', // Slatehurst, tour 3
    '64500-64899', // Foxhaven, tour 12
    '66000-66499', // Silvershaw, tour 10
    '72600-72699', // Deepton, tour 4
    '72700-72999', // Cragford, tour 16
    '82900-82999', // Embermouth, tour 32
    '84300-84899', // Rookhaven, tour 11
    '84900-85399', // Fordhaven, tour 37
    '87200-87599', // Ottermouth, tour 16
    '88600-88699', // Raventon, tour 46
    '89400-89999', // Fenthorpe, tour 36
    '90600-90799', // Barrowcombe, tour 10
    '90800-90899', // Honeyshaw, tour 46
    '92800-93399', // Rushhaven, tour 36
    '94000-94199', // Hartwell, tour 25
    '98200-98399', // Blackminster, tour 31
  ],
  Z6: [
    '07000-07199', // Caldbridge, tour 31
    '07200-07599', // Grimsfield, tour 25
    '09900-10099', // Thornstead, tour 1
    '28900-29299', // Swancliffe, tour 25
    '29300-29999', // Blackshaw, tour 1
    '30000-30199', // Longstead, tour 18
    '30300-30899', // Hazelhurst, tour 43
    '34500-34599', // Woodthorpe, tour 7
    '34600-34799', // Ashton, tour 18
    '34800-35299', // Chalhurst, tour 37
    '36600-37099', // Langwell, tour 38
    '37600-37899', // Milldale, tour 30
    '52200-52999', // Foxstead, tour 13
    '53300-53699', // Carnford, tour 36
    '53700-53899', // Woodworth, tour 18
    '54800-54999', // Larkcombe, tour 31
    '55000-55199', // Fairbourne, tour 31
    '63300-63499', // Pikewell, tour 6
    '63900-64199', // Wyby, tour 7
    '64900-65799', // Carnhurst, tour 43
    '65800-65999', // Slatebridge, tour 48
    '67400-67999', // Hazeldale, tour 11
    '85400-86599', // Broadhaven, tour 22
    '86600-86899', // Merebourne, tour 35
    '86900-87099', // Torham, tour 35
    '88700-89299', // Lowerstead, tour 24
    '89300-89399', // Cornstead, tour 28
    '90900-91199', // Newham, tour 18
    '91200-91499', // Oakwell, tour 27
    '91500-91699', // Hernford, tour 40
    '91700-92499', // Langshaw, tour 30
    '92500-92599', // Otterton, tour 8
    '92600-92699', // Overfield, tour 33
    '92700-92799', // Hornstoke, tour 2
    '93400-93499', // Redshaw, tour 5
    '93500-93899', // Beckthorpe, tour 20
    '93900-93999', // Blackley, tour 35
    '94200-95499', // Watdale, tour 41
    '95900-95999', // Woodham, tour 22
    '98400-98699', // Carnmouth, tour 1
    '98700-98899', // Longmoor, tour 46
    '98900-99899', // Shelhaven, tour 35
    '99900-99999', // Leighton, tour 25
  ],
};

// The first that fits is stronger than both lists.
const SPECIAL = [
  // Cartmel Upholstery: branch in Yarrowwell. Their own depot stands beside ours.
  ['Z1', all(customer('K3980'), area('08033'), service('economy'))],
  // Chalhurst to Foxstead. These two share a lorry every evening.
  ['Z5', all(sender('34800-35299'), area('52200-52999'))],
  // Lowerstead to Rushwell. These two share a lorry every evening.
  ['Z4', all(sender('88700-89299'), area('21400-21899'))],
  // Saltness to Redcliffe. These two share a lorry every evening.
  ['Z4', all(sender('74100-74499'), area('55200-55399'))],
];

const lies = (code, range) => code >= range.slice(0, 5) && code <= range.slice(-5);

export function zoneOf(job) {
  const special = SPECIAL.find(([, fits]) => fits(job));
  if (special) return special[0];
  const town = Object.keys(TOWNS).find((range) => lies(job.to, range));
  if (town) return TOWNS[town];
  return Object.keys(DISTRICTS).find((zone) => DISTRICTS[zone].some((range) => lies(job.to, range))) ?? 'Z6';
}
