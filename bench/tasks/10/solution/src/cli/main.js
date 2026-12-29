// The depotflow command line: parses the arguments, calls one service method and prints its result as text or JSON.
// Exit codes: 0 success, 1 business or runtime error, 2 usage error.
import fs from 'node:fs';
import path from 'node:path';
import { createDepotApp } from '../app.js';
import { ValidationError } from '../core/errors.js';
import { createMigrationAndAudit } from '../ops/migrationAndAudit.js';

class UsageError extends Error {}

const FLAGS = new Set(['--json', '--active', '--partial', '--quarantine-if-expired']);
const usage = message => { throw new UsageError(message); };

// Splits argv into positionals, single-value options and repeated options. Every option but a flag takes the next word.
function parse(argv) {
  const positionals = [], options = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    if (!word.startsWith('--')) { positionals.push(word); continue; }
    if (FLAGS.has(word)) {
      if (options.has(word)) usage(`${word} given twice`);
      options.set(word, [true]);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) usage(`${word} needs a value`);
    options.set(word, [...(options.get(word) ?? []), value]);
    index += 1;
  }
  return { positionals, options };
}

const integer = (name, text) => {
  if (!/^\d+$/.test(text)) usage(`${name} must be a whole number`);
  return Number(text);
};

function parts(name, text, count, { optional = 0 } = {}) {
  const pieces = text.split(':');
  if (pieces.length < count || pieces.length > count + optional || pieces.some(piece => piece === '')) {
    usage(`${name} must look like ${count} colon-separated parts`);
  }
  return pieces;
}

// The command table: words, positional names, allowed options (name -> 'one' | 'many' | 'flag'), required options, run.
const COMMANDS = [
  { words: ['sku', 'add'], args: ['sku'], options: { '--name': 'one', '--volume': 'one', '--reorder': 'one', '--target': 'one', '--multiple': 'one' },
    required: ['--name', '--volume'],
    run: (app, [sku], o) => app.catalog.createSku({ sku, name: o.one('--name'), unitVolume: o.int('--volume'),
      ...o.ints({ reorderPoint: '--reorder', targetStock: '--target', orderMultiple: '--multiple' }) }),
    text: (value, [sku]) => [`sku ${value.sku ?? sku} created`] },
  { words: ['sku', 'list'], args: [], options: { '--active': 'flag' },
    run: (app, args, o) => app.catalog.listSkus({ activeOnly: o.flag('--active') }),
    text: list => (list.length ? list.map(item => `${item.sku} ${item.active ? 'active' : 'inactive'} ${item.name}`) : ['no skus']) },
  { words: ['warehouse', 'add'], args: ['warehouse'], options: { '--name': 'one' }, required: ['--name'],
    run: (app, [warehouseId], o) => app.catalog.createWarehouse({ warehouseId, name: o.one('--name') }),
    text: value => [`warehouse ${value.warehouseId} created`] },
  { words: ['bin', 'add'], args: ['warehouse', 'bin'], options: { '--zone': 'one', '--max-volume': 'one', '--kind': 'one' },
    required: ['--zone', '--max-volume'],
    run: (app, [warehouseId, binCode], o) => app.catalog.createBin({ warehouseId, binCode, zone: o.one('--zone'),
      maxVolume: o.int('--max-volume'), ...(o.has('--kind') ? { kind: o.one('--kind') } : {}) }),
    text: value => [`bin ${value.warehouseId}/${value.binCode} created`] },
  { words: ['inbound', 'receive'], args: ['warehouse', 'sku', 'lot'],
    options: { '--bin': 'one', '--qty': 'one', '--expires': 'one', '--quarantine-if-expired': 'flag', '--note': 'one' },
    required: ['--bin', '--qty'],
    run: (app, [warehouseId, sku, lotCode], o) => app.inbound.receive({ warehouseId, sku, lotCode, expiresAt: o.one('--expires') ?? null,
      allocations: [{ binCode: o.one('--bin'), qty: o.int('--qty') }], quarantineIfExpired: o.flag('--quarantine-if-expired'),
      note: o.one('--note') ?? '' }),
    text: (value, [, sku, lotCode]) => [`received ${value.totalQty} ${value.lots[0]?.sku ?? sku} ${value.lots[0]?.lotCode ?? lotCode}`] },
  { words: ['stock', 'show'], args: ['warehouse', 'sku'], options: {},
    run: (app, [warehouseId, sku]) => app.allocation.getStockSummary({ warehouseId, sku }),
    text: v => [`physical=${v.physical} available=${v.available} reserved=${v.reserved} quarantined=${v.quarantined} expired=${v.expired}`] },
  { words: ['order', 'create'], args: ['warehouse', 'customer'], options: { '--line': 'many', '--note': 'one' }, required: ['--line'],
    run: (app, [warehouseId, customerId], o) => app.orders.createOrder({ warehouseId, customerId, note: o.one('--note') ?? '',
      lines: o.many('--line').map(text => { const [sku, qty] = parts('--line', text, 2); return { sku, qty: integer('--line', qty) }; }) }),
    text: value => [`order ${value.id} created`] },
  { words: ['order', 'allocate'], args: ['order'], options: { '--partial': 'flag', '--ttl': 'one' },
    run: (app, [id], o) => app.fulfillment.allocateOrder(id, { mode: o.flag('--partial') ? 'partial' : 'all_or_nothing',
      ...(o.has('--ttl') ? { ttlMinutes: o.int('--ttl') } : {}) }),
    text: value => [`order ${value.order.id} ${value.order.status}`] },
  { words: ['order', 'pack'], args: ['order'], options: { '--max-box': 'one' }, required: ['--max-box'],
    run: (app, [id], o) => {
      const maxBoxVolume = o.int('--max-box');
      const picked = app.store.readCollection('reservations').filter(item => item.orderId === id && item.status === 'active')
        .map(item => ({ sku: item.sku, lotCode: item.lotCode, binCode: item.binCode, qty: item.qty }));
      return app.fulfillment.pickAndPack(id, picked, { maxBoxVolume });
    },
    text: value => [`order ${value.order.id} packed ${value.parcels.length} parcels`] },
  { words: ['order', 'ship'], args: ['order'], options: { '--carrier': 'one', '--tracking': 'one' }, required: ['--carrier', '--tracking'],
    run: (app, [id], o) => app.fulfillment.shipOrder(id, { carrier: o.one('--carrier'), trackingNo: o.one('--tracking') }),
    text: value => [`order ${value.id} shipped`] },
  { words: ['order', 'cancel'], args: ['order'], options: { '--reason': 'one' },
    run: (app, [id], o) => app.fulfillment.cancelOrder(id, { reason: o.one('--reason') ?? '' }),
    text: value => [`order ${value.id} cancelled`] },
  { words: ['transfer', 'create'], args: ['from', 'to'], options: { '--line': 'many', '--note': 'one' }, required: ['--line'],
    run: (app, [fromWarehouseId, toWarehouseId], o) => app.transfers.createTransfer({ fromWarehouseId, toWarehouseId, note: o.one('--note') ?? '',
      lines: o.many('--line').map(text => {
        const [sku, lotCode, fromBinCode, qty] = parts('--line', text, 4);
        return { sku, lotCode, fromBinCode, qty: integer('--line', qty) };
      }) }),
    text: value => [`transfer ${value.id} created`] },
  { words: ['transfer', 'dispatch'], args: ['transfer'], options: {},
    run: (app, [id]) => app.transfers.dispatchTransfer(id), text: value => [`transfer ${value.id} in_transit`] },
  { words: ['transfer', 'receive'], args: ['transfer'], options: { '--place': 'many' }, required: ['--place'],
    run: (app, [id], o) => app.transfers.receiveTransfer(id, o.many('--place').map(text => {
      const [sku, lotCode, fromBinCode, toBinCode] = parts('--place', text, 4);
      return { sku, lotCode, fromBinCode, toBinCode };
    })),
    text: value => [`transfer ${value.id} received`] },
  { words: ['return', 'create'], args: ['order'], options: { '--line': 'many', '--reason': 'one' }, required: ['--line'],
    run: (app, [orderId], o) => app.returns.createReturn({ orderId, reason: o.one('--reason') ?? '',
      lines: o.many('--line').map(text => { const [sku, lotCode, qty] = parts('--line', text, 3); return { sku, lotCode, qty: integer('--line', qty) }; }) }),
    text: value => [`return ${value.id} created`] },
  { words: ['return', 'inspect'], args: ['return', 'sku', 'lot'], options: { '--disposition': 'one', '--bin': 'one', '--note': 'one' },
    required: ['--disposition'],
    run: (app, [id, sku, lotCode], o) => app.returns.inspectReturnLine(id, { sku, lotCode, disposition: o.one('--disposition'),
      targetBinCode: o.one('--bin') ?? null, note: o.one('--note') ?? '' }),
    text: value => [`return ${value.id} ${value.status}`] },
  { words: ['stocktake', 'open'], args: ['warehouse'], options: { '--bin': 'many', '--max-auto': 'one' },
    run: (app, [warehouseId], o) => app.stocktake.openCountSheet({ warehouseId, binCodes: o.has('--bin') ? o.many('--bin') : null,
      ...(o.has('--max-auto') ? { maxAutoAdjust: o.int('--max-auto') } : {}) }),
    text: value => [`count ${value.id} opened`] },
  { words: ['stocktake', 'record'], args: ['count'], options: { '--count': 'many' }, required: ['--count'],
    run: (app, [id], o) => app.stocktake.recordCounts(id, o.many('--count').map(text => {
      const [binCode, sku, lotCode, qty, expiresAt] = parts('--count', text, 4, { optional: 1 });
      return { binCode, sku, lotCode, countedQty: integer('--count', qty), expiresAt: expiresAt ?? null };
    })),
    text: value => [`count ${value.id} recorded`] },
  { words: ['stocktake', 'post'], args: ['count'], options: { '--approved-by': 'one' },
    run: (app, [id], o) => app.stocktake.postCountSheet(id, { approvedBy: o.one('--approved-by') ?? null }),
    text: value => [`count ${value.id} posted`] },
  { words: ['sweep'], args: [], options: { '--warehouse': 'one' },
    run: (app, args, o) => app.analytics.sweepExpiredLots(o.one('--warehouse') ?? null),
    text: v => [`expired ${v.expiredLotIds.length} lots, ${v.invalidatedReservationIds.length} reservations, ${v.revertedOrderIds.length} orders reverted`] },
  { words: ['replenish'], args: ['warehouse'], options: {},
    run: (app, [warehouseId]) => app.analytics.planReplenishment(warehouseId),
    text: list => (list.length ? list.map(item => `${item.sku} ${item.suggestedQty}`) : ['no replenishment needed']) },
  { words: ['trace'], args: ['lot'], options: { '--sku': 'one' },
    run: (app, [lotCode], o) => app.analytics.traceLot(lotCode, o.has('--sku') ? { sku: o.one('--sku') } : {}),
    text: value => value.events.map(e => `${e.seq} ${e.type} ${e.warehouseId}/${e.binCode ?? '-'} ${e.qtyDelta}`) },
  { words: ['doctor'], args: [], options: {},
    run: app => app.ops.verifyIntegrity(),
    text: value => (value.ok ? ['integrity ok'] : value.issues.map(issue => `${issue.code} ${issue.entity} ${issue.message}`)),
    code: value => (value.ok ? 0 : 1) },
  { words: ['export'], args: ['file'], options: {},
    run: (app, [file]) => {
      const inside = path.relative(app.store.getDataDir(), path.resolve(file));
      if (!inside.startsWith('..') && !path.isAbsolute(inside)) throw new ValidationError('the data folder keeps only the data files');
      fs.writeFileSync(file, JSON.stringify(app.ops.exportSnapshot(), null, 2) + '\n');
      return { ok: true, file };
    },
    text: value => [`exported ${value.file}`] },
  { words: ['import'], args: ['file'], options: {},
    run: (app, [file]) => app.ops.importSnapshot(JSON.parse(fs.readFileSync(file, 'utf8')), { mode: 'replace' }),
    text: () => ['imported'] },
  { words: ['migrate-v1'], args: ['input', 'output'], options: {}, noData: true,
    run: (ops, [input, output]) => {
      const snapshot = ops.migrateV1Snapshot(JSON.parse(fs.readFileSync(input, 'utf8')));
      fs.writeFileSync(output, JSON.stringify(snapshot, null, 2) + '\n');
      return { ok: true, file: output };
    },
    text: value => [`migrated ${value.file}`] },
];

function findCommand(positionals) {
  if (!positionals.length) usage('missing command');
  const command = COMMANDS.find(item => item.words.every((word, index) => positionals[index] === word));
  if (!command) usage(`unknown command ${positionals.slice(0, 2).join(' ')}`);
  return command;
}

function optionReader(command, options) {
  for (const [name, values] of options) {
    if (['--json', '--data-dir'].includes(name)) continue;
    const kind = command.options[name];
    if (!kind) usage(`unknown option ${name}`);
    if (kind === 'flag' && values[0] !== true) usage(`${name} takes no value`);
    if (kind !== 'flag' && values[0] === true) usage(`${name} needs a value`);
    if (kind === 'one' && values.length > 1) usage(`${name} given twice`);
  }
  for (const name of command.required ?? []) if (!options.has(name)) usage(`missing ${name}`);
  const reader = {
    has: name => options.has(name),
    flag: name => options.has(name),
    one: name => options.get(name)?.[0],
    many: name => options.get(name) ?? [],
    int: name => integer(name, reader.one(name)),
    ints: map => Object.fromEntries(Object.entries(map).filter(([, name]) => options.has(name)).map(([key, name]) => [key, reader.int(name)])),
  };
  return reader;
}

export async function runCli(argv, { dataDir, now = () => new Date(), stdout, stderr } = {}) {
  try {
    const { positionals, options } = parse(argv);
    if ((options.get('--data-dir')?.length ?? 0) > 1) usage('--data-dir given twice');
    if ((options.get('--json')?.length ?? 0) > 1) usage('--json given twice');
    const command = findCommand(positionals);
    const args = positionals.slice(command.words.length);
    if (args.length !== command.args.length) usage(`${command.words.join(' ')} takes ${command.args.length} arguments`);
    const reader = optionReader(command, options);
    const folder = options.get('--data-dir')?.[0] ?? dataDir;
    let value;
    if (command.noData) value = command.run(createMigrationAndAudit({ store: null, now }), args, reader);
    else {
      if (!folder) usage('missing --data-dir');
      value = command.run(createDepotApp({ dataDir: folder, now }), args, reader);
    }
    stdout.write(options.has('--json') ? JSON.stringify(value) + '\n' : command.text(value, args).map(line => line + '\n').join(''));
    return command.code ? command.code(value) : 0;
  } catch (error) {
    stderr.write(`error: ${error.message}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}
