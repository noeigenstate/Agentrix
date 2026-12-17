import { randomInt, randomUUID } from 'node:crypto';
import { ErrorCode, RaftKVError } from '../errors.js';
import { AdminHttpClient } from '../admin/http-client.js';
import { AdminHttpServer, toWireError } from '../admin/http-server.js';
import { NodeHost } from '../cluster/node-host.js';
import { TcpTransport } from '../net/tcp-transport.js';
import { FsDisk } from '../storage/disk.js';
import { RealClock } from '../util/clock.js';
import { createPrng } from '../util/prng.js';

const TICK_MS = 20;
const WRITE_OPTIONS = ['client-id', 'seq-no', 'epoch'];

function invalid(message) {
  return new RaftKVError(ErrorCode.INVALID_ARGUMENT, message);
}

function parseArgs(args, { required, optional = [], flags = [] }) {
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const name = args[i].startsWith('--') ? args[i].slice(2) : '';
    const known = required.includes(name) || optional.includes(name) || flags.includes(name);
    if (!known || Object.hasOwn(options, name)) throw invalid(`Unexpected argument ${args[i]}`);
    if (flags.includes(name)) {
      options[name] = true;
    } else if (i + 1 < args.length) {
      options[name] = args[++i];
    } else {
      throw invalid(`Missing value for --${name}`);
    }
  }
  const missing = required.find((name) => !Object.hasOwn(options, name));
  if (missing) throw invalid(`Missing --${missing}`);
  return options;
}

function parseInteger(text, name, min) {
  if (text === undefined) return undefined;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < min) throw invalid(`Invalid --${name}`);
  return Number(text);
}

function parseJson(text, name) {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw invalid(`--${name} is not valid JSON`);
  }
}

function parseBool(text, name) {
  if (text === undefined) return undefined;
  if (text !== 'true' && text !== 'false') throw invalid(`Invalid --${name}`);
  return text;
}

function query(params) {
  const entries = Object.entries(params).filter(([, value]) => value !== undefined);
  return entries.length ? `?${new URLSearchParams(entries)}` : '';
}

function kvPath(key) {
  if (!key) throw invalid('--key must be non-empty');
  return `/kv/${encodeURIComponent(key)}`;
}

async function sendWrite(client, method, options, body) {
  const path = kvPath(options.key);
  const hasClient = options['client-id'] !== undefined;
  if (hasClient !== (options['seq-no'] !== undefined)) throw invalid('--client-id and --seq-no must be given together');
  if (hasClient && !options['client-id']) throw invalid('Invalid --client-id');
  const clientId = hasClient ? options['client-id'] : `cli-${randomUUID()}`;
  const seqNo = hasClient ? parseInteger(options['seq-no'], 'seq-no', 1) : 1;
  let epoch = parseInteger(options.epoch, 'epoch', 1);
  if (epoch === undefined) epoch = (await client.request('GET', '/admin/status')).shardMap.epoch;
  return client.request(method, path, { ...body, clientId, seqNo, epoch });
}

const COMMANDS = {
  status: {
    required: [], optional: ['group'],
    run: (client, o) => client.request('GET', `/admin/status${query({ group: o.group })}`)
  },
  get: {
    required: ['key'], optional: ['epoch', 'linearizable'],
    run: (client, o) => {
      const params = { linearizable: parseBool(o.linearizable, 'linearizable'), epoch: parseInteger(o.epoch, 'epoch', 1) };
      return client.request('GET', `${kvPath(o.key)}${query(params)}`);
    }
  },
  put: {
    required: ['key', 'value'], optional: WRITE_OPTIONS,
    run: (client, o) => sendWrite(client, 'PUT', o, { value: o.value })
  },
  del: {
    required: ['key'], optional: WRITE_OPTIONS,
    run: (client, o) => sendWrite(client, 'DELETE', o, {})
  },
  txn: {
    required: ['ops'], optional: ['txn-id', 'ts'],
    run: (client, o) => client.request('POST', '/txn', { ops: parseJson(o.ops, 'ops'), txnId: o['txn-id'], ts: parseInteger(o.ts, 'ts', 1) })
  },
  split: {
    required: ['shard-id', 'split-key'], optional: ['target-group-id', 'target-peers'],
    run: (client, o) => client.request('POST', '/admin/split', {
      shardId: parseInteger(o['shard-id'], 'shard-id', 0),
      splitKey: o['split-key'],
      targetGroupId: o['target-group-id'],
      targetPeers: parseJson(o['target-peers'], 'target-peers')
    })
  },
  'add-node': {
    required: ['group', 'node-id', 'tcp-addr'], optional: ['http-addr'], flags: ['as-learner'],
    run: (client, o) => client.request('POST', '/admin/add-node', {
      groupId: o.group, nodeId: o['node-id'], tcpAddr: o['tcp-addr'], httpAddr: o['http-addr'], asLearner: o['as-learner'] === true
    })
  },
  'remove-node': {
    required: ['group', 'node-id'],
    run: (client, o) => client.request('POST', '/admin/remove-node', { groupId: o.group, nodeId: o['node-id'] })
  },
  'transfer-leader': {
    required: ['group', 'target-node-id'],
    run: (client, o) => client.request('POST', '/admin/transfer-leader', { groupId: o.group, targetNodeId: o['target-node-id'] })
  }
};

const NODE_START = { required: ['id', 'data-dir', 'tcp', 'http', 'peers'], optional: ['http-peers', 'groups'] };

function jsonObject(text, name) {
  const value = parseJson(text, name);
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw invalid(`--${name} must be a JSON object`);
  return value;
}

function untilSignal(cleanup) {
  return new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      cleanup().then(() => resolve(0), () => resolve(1));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

async function startNode(args, stdout) {
  const o = parseArgs(args, NODE_START);
  const peers = jsonObject(o.peers, 'peers');
  const httpPeers = jsonObject(o['http-peers'], 'http-peers') ?? {};
  const groups = jsonObject(o.groups, 'groups');
  const transport = new TcpTransport({ nodeId: o.id, tcpAddr: o.tcp, peers });
  let host = null;
  let admin = null;
  let timer = null;
  const cleanup = async () => {
    clearInterval(timer);
    await admin?.close();
    host?.stop();
    await transport.close();
  };
  try {
    const tcpAddr = await transport.listen();
    const prng = createPrng(randomInt(2 ** 32));
    const settings = { peers: { ...peers, [o.id]: tcpAddr }, httpPeers, groups, tickMs: TICK_MS };
    host = new NodeHost({ nodeId: o.id, disk: new FsDisk(o['data-dir']), transport, clock: new RealClock(), prng, ...settings });
    admin = new AdminHttpServer({ host, httpAddr: o.http });
    const httpAddr = await admin.listen();
    timer = setInterval(() => host.tick(), TICK_MS);
    stdout.write(`READY ${JSON.stringify({ nodeId: o.id, tcpAddr, httpAddr })}\n`);
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
  return untilSignal(cleanup);
}

export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const [name, ...args] = argv;
    if (name === 'node-start') return await startNode(args, stdout);
    const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null;
    if (!command) throw invalid(`Unknown command ${name ?? ''}`.trim());
    const options = parseArgs(args, { ...command, required: ['http', ...command.required] });
    const result = await command.run(new AdminHttpClient({ httpAddr: options.http }), options);
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`${JSON.stringify({ error: toWireError(error) })}\n`);
    return 1;
  }
}
