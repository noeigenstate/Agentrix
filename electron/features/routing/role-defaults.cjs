const { createHash } = require('node:crypto');
const shipped = require('./role-defaults.json');
const retiredRoles = require('./retired-roles.json');
const { REPORT_RULE } = require('../agents/role-definition.cjs');

// SHA-256 digests of earlier shipped definitions (including pre-unified-report and JSON-report defaults) so untouched copies upgrade silently.
const LEGACY_DEFAULT_DIGESTS = Object.fromEntries(Object.entries({
  orchestrator: [
    'ebcadf8ab8f1d99cbc1c3777302164b52a0c800c3d4d8c0c31da16aad11ade7c', 'afd3922dcd62f6c9d3bbfeea8eb6553652523e1b96edc07e496925ead7729ab1',
    '2e8b87c6193ccaf8fe18823b3194b2c7b5aacf2bffd00a160cb4fb92c2021051', '56603b875fc807abb2aebe80b09fb82a2956016382caecda7f73e71f3fd9c1bf',
    'ed9c91198851f95dea163b81dc24400ed0058600790acb5559462eed483198cb', '7049f9b0ba8f1997867e4fdd029d01c872f37a3ba004c9f002f81417bcb862c2',
    '83c4eadf7c72865aeb5609edac23460a9cf3a889e8768f5fd00e26ca8fb435b0', 'a02bbeb4adb906d512997a5af4d8aeb913e05574a80aebeb36a03463c53bc4b0',
    '8b6e197632f26ecf39030d359e36e77bc6b63e99fa4560af9b1ee9df4f6690ed', '466fef12106621faa83c3c4a08c82b0424a98864bbe6511b0274e0556b321316',
  ],
  product: [
    '047ffb795cbfe48b705477e90d028a0700ff8aade1c66b45428276929c1aa843', '6a22c0cc9c578f9a83347f4f81217b860022e1d45a1e5757e98d6fc8d524c02c',
    '8a55691103c435e3741e57c123b56cc972795927b8a17d095136b5bb515b3f7a', 'd16cf3530033786172c5437a02806adb17991b3b356b2ccf84503229300a2d43',
  ],
  architect: [
    'c152e03a8bf5ed484ee812826d487dbc16ebfbdbed17dbf1901a984a4e5ddcf9', 'd657577236dc7c637f8f0eeca86bb1990a61bae4f311d12f5cff40b26583a68a',
    'cead910928960d72cbb89f2c0fdd2a66ac0db25d68523541930a6317cc5244f6', '50f08237c141fa4993900cee071a3d4a8305296d4f0900bd0ec01b82da6630d8',
    '16dacd6479a3869ea73987bbe123cee5994098e48bbce4f2b7fd143d4ae1525c', '79ebe329b9d9be64f94e89671194cf14d50dfa79190b31a3c86b6586f0189536',
  ],
  designer: [
    'c3410f286f264aa2c4ca22b8450e86a5ab06305bdedba9cdd6a3d356cded9b3c', 'ac1b32e45ff92be49f17f1d05f858b7beb21992a341623b0bd1e3ce4221b37f5',
    '435f3693cccb4730745a723ca923adfd4b01d38bc1ad8d7a0aac4c7a7ce55160', '2586fb82cd9771557c3b99c561c0a183c7dc1666ae2ae1a3f5cbb4c3c5ed4ec4',
  ],
  developer: [
    'f25eab22dc10ce106a838e4f4b16df18a1d56071e5ce66e04e86ea6622436b6b', '52f9490f10e33a6a5c418f1af0ba520a6716be75db13d7ef75d1cee5fa6ab68d',
    'ecdd5afab534e7796547eb52923d45743727ab4aa2e21956686dc2e84c03ced3', '6e24abdac03aa66564b37b82e381f3488f1aaf98a2a85ddc8e17e11b6786ea98',
    'd70db832178e17a622ff1fce518d6dd666b68ef426455b2fb01a787707f2ccb3', 'ddb6561546a3c17d63a2d51a6dbc03a8838b2e762976ce1d64d6ffc97cd9f8b1',
  ],
  reviewer: [
    '47434791923fe486afdd4e5553ce5d24c35d9becd151e8dcd3da1d881d4eea37', '1708e09e5d2ca84f0d87d040c9319301bd5f3a87d34ff9095e8b9a2bf8b12a77',
    'f0e08d1917f872052b9c08da70b7de8ab91ec2ab1e09f42f5c6fe45f7bbb0506', 'e89c47fb7d74485d05dad9da359a4dbd9c5a4272669eb788a39408bc5fc2b9c2',
    'c2c9033057d2038983350f3f84379bc1734e64a31aea3f39deed525ff5bd6acb', '0473cceb0236aba55cc07008d8c11ab241bb9b3593ffa4cf980ca18fa770ecdd',
    '69ce817497425eddacc38aed7d179315e1318c314abc4225e64d289884059960', 'f659c1113704a6d9984b1dc0a7ed0e96c54b83dfc89f67f0de280ce8dc7334ba',
  ],
  qa: [
    '920349df04c85a3e1f826aea05d35273d713d1f4f7e3ec116058b120c23a7fe0', 'b6aa6cb38d5a7347184e13d7f7de996b62fc9e63916225923b1b98a5195f4004',
    '7024757699062dee36ef637e70f6021184a94aa9962fcf50755491dc7e9b3853', 'b09c053419d3245c4bd5bd24a95334968daf3916b0e67bfc9269f393c3bf19aa',
    '3fe3bb497653f31fe60c9a7312e649e2539534fb21b00b104d5756608b51ef7a', '82ce74cdf7184e74b8ad604d892ceb4ecd2f354b7579b546a60f6753bc86ba4e',
  ],
  devops: [
    'f2bafc0af33fbcc79f66cb2b92468ed17497e643a8889d1cf1e06b95e55a16a9', 'ef9a4d9c913c2820f26451e937531a98d7f1641daccdc315481db45d1c37eb96',
    'f4e838c0ad76ffed3679b08b6910b4e7ec33f791723e93e854c5f97453e1fa58', '5dff4890447484858be30a13a688aba7d68acbc466528ecd3ddf60c01c48afae',
    'b9a31182fabf815b3f2da3a20c49e5daca50cb4f9024f0e46c49670ea056371f', 'a3471a02865edc1aecaba428bb80eb05a1fb4fa7092a8f1fa15489ad41ae4fef',
  ],
  security: [
    '57845d6014d49f4b0ffe3910b1f7d84c6b7b56c0a5914c2d52a6bafc49a9628b', '4dd2d767763ebece6ff993201be1dc4873a77d0c873887fd67dd5e0c2e9ea1b9',
    '6ebfbb6e63a56c3310065af9d9587a96fe23873999418ffc25134f3279fad0dc', '7f3d14efdcbc35e84f7aa3fc275d8fdb28c5876cebcc2071a51bb97db7f450ad',
    '94f1845c03d43f0ac62f7f79686a5b33e84a4d350e8c7a98248fd1dac061a2fc', 'd775ece3a9d66c2fb5c99e73557ad78d1bf82718f15938af43c7b7aefdca088b',
  ],
  frontend: [
    '88c6b7e4b5a81f1eaddf3df92492af95afe99a53e19be85b7a4a2d5b3b7abe20', '39f1240f9c2b76407d58c8e42387f590c0bead3ff62d5663a1e6d6beb80c5cfc',
    'be9a9952e2cd8e3ccc8d4b0c2ded6b9e20bcf2351b8f24afbccc0727e96ca019', '0d0b6ec5592d529e5236b986ce6cd37442ac7611b5e6caaf98bad4c7cb39f8c7',
    '4c757eb99d321da6e57d192798db3467d08d20793bde5f67e169038c8e7cad09', '2177af4e9dbdd0abd06f47fe54ec4ccbd02b8fb4f06ce778504781a8d762fc80',
  ],
  backend: [
    '02a5f516087d38c75f9048c12338ec94f2b376bdb24de682157b66439ce327f7', 'c1ac224f79d14c4323181998eac53afaada8cc190c3d60e0026d168b95765396',
    'b501c5fed3504cce9a9b67e36ccceabbfe17a87ad3ab1881d1e48bb24f2a9aad', '0a257a06a49525afeed17200149cd0eb175a99e89a42463ceb6922d421d2e8f2',
    'f73fe2e517f053b2774d9f57dcaebba0c631f6e10528b9ffe3d48db9c4fcc634', '78fad3247c8a357e5decf6c7667a823971f06315fb719a366f71660a2866aa48',
  ],
  performance: [
    'aaf1fa66b9f1cbfbb9d61cc8b11874f21aced380d98bddf2a04571431b614b30', '991e0feea15e71c40728736d49a88daff71be48ea8527ef517f6eeeac2807103',
    'ff02cbf06f65f84c39dd8c8f82999758ca5e68f40d8a7ec1e69d168d0dd87480', '81409c24d69731a9f078807c2205a55bade160bfe7bc19104afbf6007c3fb88f',
    'a6110a57c9c3286a333230d26b0fe2af0fb984098735af30ea45c910f091be19', '89cb3cd1677454aaf163f9455c49a9733090b15ef8f000377971c885621011e1',
  ],
  'game-designer': [
    'f958546a2e4d1d5ac347cda1914ee7b6e541dcc7a2f99c9b6d9ebb3aeeb8c195', '74c2716c4d1e8e6eff9d3a415ad4bda77b4caacc718cf2417f0afc21040e06c7',
    '0ae7bf78dd306f9ba44299aa9a40bcc4c811f51d7a69b8009a5d5776b5bca81e', '7cab8bb1c1f0747cdf02638b3173f6d881d104a975bab670cb1731fe424a13e2',
  ],
  gameplay: [
    '8f66805c1aeea4e040dc3b5770eca3b44b6a9b1289c7da94306dfb5ec4433643', '8c7dfc2bda76d0a2b194803011cba7106aab32146e28485cda1d614dba11ca67',
    '725ab703f0340bec3aaf7eb07f173ad3f3b6cc8d5a577674e15ee3beeba6df61', '9a45f6a1eaf12baf944a91477cf871e4dd39d2436ae4786707a6f862b82bf6f2',
    '150ca07f2d01cf5a701c693ea0ba2c39bbf3dd49a675204fe08e91f2cfcb5b27', '2f4599dc156be39ecad1d40732fd508efec23a3435926758b140d2bac71c847c',
  ],
  'engine-tools': [
    '750e749e5a30b4d698d8ff283dab08efebea75486f4fbc45d3f1a7940dd16eb4', 'e434c10f9da26da6f3e9fc4b327d83bfa88907fcf0e51b8a79022838a9936427',
    '9bb15c813f705eb8918f2f7311a91fc1cca321228a662d8fb543080884f65773', 'a62aa2b18da1ce5967b597faf63a47aee3f23aec789762bfd392907dfce2317a',
    '54115329c34f04bc4fba2ab9919ba7c6dcec60bc0b5a1e53451de8a61afcd7d3', 'a4ea17aa00a22e1cf8d2ce484f7b51744e2968fce38993b34c3029c94b9f6cfc',
  ],
  'game-qa': [
    'a350d32351e9ed00ab91e638f53f583e2f31247df797cc80f25ef1bcbb023873', '3e42a4c62ddc4c1b0b30a07e562ac63d5e08ec9db24ad699b04b7de6fc8e8bee',
    'bb7a4f8467a93feaa3435309715cd418746e2599c1417c6a60046d87a6f01fdd', '2b862603f3a73467c1da110cf48ac9938969c615925bdbfa55d59bfe91c83602',
    '416c9563b6a8ea351d9e0b549519af53bd58aaa6a47e00f8a18403dd5f41f531', 'fa50ef09a8d7ab884aad3d84c7dd38e3110cb4be8c4eb2fe83ff4ccfe0014f53',
  ],
  'tech-art': [
    'ada62317ebcd89636b198c0cc5fd6cb956c3fab8f2625d8b5305d9687802790e', 'df7213eb78247393028f17c8b8eec2b7e2e6729ca39648fb259564a902dff685',
    '9aa21b5ed238502d014377666316232fdc10a41369447b16bf5775311964df44', 'df67d36ae834aa7ff36ea8ee02595922b262c975c75794be29c383215b1447dc',
    'a8ec1e760b2b599968c08b4543db5609077a97e34559d163ea19d5fdd6f52455', '2e98b8016dcd77ed88d7d386df731b7eb9ca9cde6ab71b43264004ead964099e',
  ],
  'level-content': [
    '47a9c3dcd993324dd9b07310af871f8ae7361cd5aa9be1e709b98494400bc717', 'f378c7be26779b79a8955a7ed70c222f8b1c27abc7535a4278cd13c4b5edfb22',
    '108b9777b5a12dd72c5dd1c3e7083a92ce8c80b77b0eecf73e734f728585ba46', '2e37fb0654d394efbbd10e7f770e2bbdf992c55c18a076d19903f9f07be339af',
    '2ec8808ced4d877a1427c0615f494a6d886fc9e5466a1a0d73997ff0e6d48b38', 'e3babdb47e78faa2a5f1539bba0704750b755126a69dc04354da10e8f86c46ff',
  ],
  'concept-art': [
    '86f897dcf87753133e163b0fa4be8258533fcd18248f74a2353fa1107a4614e0', 'ec258de90de52bef3909462425b3c97e741624f51b03ac14d5d96235a7b32d90',
  ],
  researcher: [
    'd3e22078b04cdd5401d6207be53e48a93889c470ec191122fed6c48e8848406a', '429bbc56b98f3ae13401b576f4219ff375a388d8ba1a67e3340cc963a28e2cb8',
    'f5d4198c89695b2bc79ac57103efd1ac60d99413eaeb53010feea52a59988b8b', '51fd3644ca2fea0caa4e0dfda32421e93d0bc3570a80023b9827a8e8a6e359f6',
  ],
  desktop: [
    'c91c12558bbaec54cbba293cd3ddc6e2a75a3fd4543e859e1f5280410f3e56d5', 'a0aad266e6c9f70ce8b028e2cadefd002066baac0bf218982e294315f30f3387',
    'c8653747db5de813c0fcad79039fd4e43f3c5881ad1e781084b59554538fdfac', '1aae37a2934442615bd42f85ecdcf69de234142048f57378b6799017a4c56b4d',
  ],
  database: [
    '702791622399d81daab37f73eb6a70ddfd4198fe270ce5996ccf048eec2c7a94', 'ecfb3781289b8aead83b4156e90938248b11ece7b600850cdb3f060c6de7e636',
    '38c87269fc030d0471ff5761865e091a069a74367da30da6b312dc68c4896a2f', 'b755d8a919f6aae6534d8bb3de763944ec799cfdc6ad9436cd3fc57345e8eeee',
  ],
  ai: [
    'af90b8bf2111a05fa6119b4dc8439bf491816471bd307cd409df08cab3042291', '41bfb6cce5e4b0719fe8e8b91a9016695ba470584c281a125c05134680bbb894',
    'dff8c8dda00f43401e0c5f84bdb14f6952ed1434f8f12040b550dba4f155129b', 'cb02dd4642b7a7e45b2e2ec051a70090e6c39979d755fe235f387443a8e92760',
  ],
  docs: [
    '46ac97d7be05912611fc8a9f2722cb45eace0f417e6ff68ae9dd6b053c37f07f', 'e44f628ff78446bc0745b8a987f58d33edb771ea551d50acb3910d7f4ce10c62',
    'ef61dea3701c24f5b23deaeaa9300898b6f5fc1d696c94c21eecf860664b73de', '3dbf64afed63c824481cc7eb06a196d1fa19ebe2de39061e9386f379af04b5ac',
  ],
  a11y: [
    '8d4719e37b5735e6b5721a76d8d8bd9c39a113b74403f2dcc8d28c79163d74d2', 'd0be77ab08a757a048cdcc3a16148bdcccd589841695d170e81c71160ab0d18d',
  ],
}).map(([id, digests]) => [id, new Set(digests)]));

function definitionDigest(definition) {
  const { objective, upstream, downstream, doNot, inputs, workflow, output, tools, doneWhen, escalateWhen } = definition;
  return createHash('sha256').update(JSON.stringify({
    doneWhen, doNot, downstream, escalateWhen, inputs, objective, output,
    tools: tools && { commands: tools.commands, write: tools.write }, upstream, workflow,
  })).digest('hex');
}

function isLegacyDefaultDefinition(id, definition) {
  return !!definition && Object.hasOwn(LEGACY_DEFAULT_DIGESTS, id) && LEGACY_DEFAULT_DIGESTS[id].has(definitionDigest(definition));
}

const retiredRole = id => Object.hasOwn(retiredRoles, id) ? retiredRoles[id] : undefined;
const roleIds = entry => [...new Set([...entry.seats, ...entry.library || [], ...Object.keys(retiredRoles)])];

function factoryDefinition(entry, id, locale = 'zh') {
  const definition = Object.hasOwn(shipped, id) ? shipped[id][locale] : retiredRole(id)?.definition[locale];
  if (definition) {
    const copy = structuredClone(definition);
    if (id === 'orchestrator') copy.output = REPORT_RULE[locale] ?? REPORT_RULE.en;
    return copy;
  }
  const role = entry.roles?.find(role => role.id === id);
  const writes = (entry.authors ?? ['developer']).includes(id);
  const tests = id === 'qa' || id === 'game-qa';
  return {
    objective: locale === 'zh' && role?.duty || 'Deliver the assigned ' + id + ' work', upstream: id === 'orchestrator' ? ['owner'] : ['orchestrator'],
    downstream: writes ? ['qa', 'orchestrator'] : [id === 'orchestrator' ? 'owner' : 'orchestrator'],
    doNot: [tests ? 'Do not fix product code' : writes ? 'Do not run broad regressions, all guards or repeated environment checks' : 'Do not change project files'],
    inputs: ['Use the task brief and the attached evidence'],
    workflow: ['Identify the requested deliverable', 'Check the relevant evidence', writes ? 'Run a focused functional check' : 'Record the result'],
    output: id === 'orchestrator'
      ? REPORT_RULE[locale] ?? REPORT_RULE.en
      : tests || id === 'reviewer' || id === 'security'
        ? 'Lead with Pass or Fail, list what was checked by category, and explain each failure with its symptom, cause, and responsible role.'
        : 'State what was done, how it behaves now, whether checks passed, and why anything failed or could not be done.',
    tools: { write: writes ? 'scoped' : 'none', commands: !['product', 'orchestrator'].includes(id) },
    doneWhen: 'The requested deliverable and evidence are ready for handoff',
    escalateWhen: ['Required information is missing or a prerequisite is unmet'],
  };
}

module.exports = { factoryDefinition, isLegacyDefaultDefinition, retiredRole, roleIds };
