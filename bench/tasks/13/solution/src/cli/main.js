// The chronomesh command line.
import fs from 'node:fs';
import { systemClock } from '../core/clock.js';
import { AuthenticationError, ChronoMeshError } from '../core/errors.js';
import { authorize } from '../security/rbac.js';
import { createChronoMeshApp } from '../app.js';

const GLOBAL_OPTIONS = ['data-dir', 'token'];
const NUMBER = /^\d+$/;

class UsageError extends Error {}

const lines = rows => rows.map(row => `${row}\n`).join('');
const resultLine = run => `${run.runId} ${run.status}\n`;

// Each command: positional names, allowed options, numeric options, permission (null = local) and the action.
const COMMANDS = {
  'tenant create': {
    args: ['tenantId'], options: ['name', 'max-leases'], numeric: ['max-leases'], permission: null,
    run: async ({ app, args, opts }) => {
      const tenant = await app.ledger.createTenant({ tenantId: args[0], name: opts.name, maxConcurrentLeases: opts['max-leases'] });
      return { result: tenant, text: `tenant ${tenant.tenantId} created\n` };
    },
  },
  'tenant list': {
    permission: null,
    run: async ({ app }) => {
      const tenants = app.ledger.listTenants();
      const text = tenants.length === 0 ? 'no tenants\n' : lines(tenants.map(t => `${t.tenantId}\t${t.name}\t${t.maxConcurrentLeases}`));
      return { result: tenants, text };
    },
  },
  'token issue': {
    options: ['sub', 'tenant', 'role', 'ttl'], numeric: ['ttl'], permission: null,
    run: async ({ app, opts }) => {
      const issued = await app.tokens.issue({ sub: opts.sub, tenantId: opts.tenant, role: opts.role, ttlSec: opts.ttl });
      return { result: issued, text: `${issued.token}\n` };
    },
  },
  'token revoke': {
    args: ['jti'], permission: 'token:revoke',
    run: async ({ app, args, tenantId }) => {
      const revoked = await app.tokens.revoke({ jti: args[0], tenantId });
      return { result: revoked, text: `revoked ${revoked.jti}\n` };
    },
  },
  'billing topup': {
    args: ['amountMicros'], numericArgs: true, options: ['key', 'memo'], permission: 'billing:write',
    run: async ({ app, args, opts, tenantId }) => {
      const tx = await app.ledger.topUp({ tenantId, amountMicros: args[0], idempotencyKey: opts.key, memo: opts.memo });
      return { result: tx, text: `${tx.txId} topup ${tx.amountMicros}\n` };
    },
  },
  'billing balance': {
    permission: 'billing:read',
    run: async ({ app, tenantId }) => {
      const balance = app.ledger.getBalance(tenantId);
      return { result: balance, text: `available ${balance.availableMicros} held ${balance.heldMicros}\n` };
    },
  },
  'billing ledger': {
    options: ['limit', 'cursor'], numeric: ['limit'], permission: 'billing:read',
    run: async ({ app, opts, tenantId }) => {
      const page = app.ledger.listTransactions({ tenantId, limit: opts.limit, cursor: opts.cursor });
      return { result: page, text: lines(page.items.map(tx => `${tx.txId}\t${tx.kind}\t${tx.amountMicros}`)) };
    },
  },
  'billing reverse': {
    args: ['txId'], options: ['key'], permission: 'billing:write',
    run: async ({ app, args, opts, tenantId }) => {
      const tx = await app.ledger.reverseTx({ txId: args[0], tenantId, idempotencyKey: opts.key });
      return { result: tx, text: `${tx.txId} reverses ${tx.refTxId}\n` };
    },
  },
  'workflow create': {
    options: ['file'], permission: 'workflow:write',
    run: async ({ app, tenantId, spec }) => {
      const workflow = await app.scheduler.createWorkflow(tenantId, spec);
      return { result: workflow, text: `workflow ${workflow.workflowId} created (${workflow.nodes.length} nodes)\n` };
    },
  },
  'workflow list': {
    permission: 'workflow:read',
    run: async ({ app, tenantId }) => {
      const workflows = app.scheduler.listWorkflows(tenantId);
      return { result: workflows, text: lines(workflows.map(w => `${w.workflowId}\t${w.nodes.length}`)) };
    },
  },
  'run submit': {
    args: ['workflowId'], options: ['input', 'key'], permission: 'run:submit',
    run: async ({ app, args, opts, tenantId, input }) => {
      const run = await app.scheduler.submitRun({ tenantId, workflowId: args[0], input, idempotencyKey: opts.key });
      return { result: run, text: resultLine(run) };
    },
  },
  'run list': {
    options: ['status'], permission: 'run:read',
    run: async ({ app, opts, tenantId }) => {
      const page = app.scheduler.listRuns({ tenantId, status: opts.status ?? null });
      return { result: page, text: lines(page.items.map(run => `${run.runId}\t${run.workflowId}\t${run.status}`)) };
    },
  },
  'run show': {
    args: ['runId'], permission: 'run:read',
    run: async ({ app, args, tenantId }) => {
      const run = app.scheduler.getRun(tenantId, args[0]);
      const rows = [`${run.runId} ${run.workflowId} ${run.status} cost=${run.costMicros}`];
      for (const nodeId of run.topoOrder) {
        const node = run.nodes[nodeId];
        rows.push(`  ${nodeId}\t${node.status}\tattempts=${node.attempts}`);
      }
      return { result: run, text: lines(rows) };
    },
  },
  'run cancel': {
    args: ['runId'], options: ['reason'], permission: 'run:control',
    run: async ({ app, args, opts, tenantId }) => {
      const run = await app.scheduler.cancelRun({ tenantId, runId: args[0], reason: opts.reason });
      return { result: run, text: resultLine(run) };
    },
  },
  'dlq list': {
    permission: 'dlq:read',
    run: async ({ app, tenantId }) => {
      const entries = app.scheduler.listDlq({ tenantId });
      return { result: entries, text: lines(entries.map(e => `${e.dlqId}\t${e.runId}\t${e.nodeId}\t${e.status}`)) };
    },
  },
  'dlq replay': {
    args: ['dlqId'], options: ['extra-retries'], numeric: ['extra-retries'], permission: 'dlq:replay',
    run: async ({ app, args, opts, tenantId }) => {
      const run = await app.scheduler.replayDlq({ tenantId, dlqId: args[0], extraRetries: opts['extra-retries'] });
      return { result: run, text: resultLine(run) };
    },
  },
  'storage compact': {
    permission: null,
    run: async ({ app }) => {
      const compacted = await app.compact();
      return { result: compacted, text: `compacted at lsn ${compacted.lastLsn}\n` };
    },
  },
  'audit verify': {
    permission: null,
    run: async ({ app }) => {
      const report = app.verify();
      const text = report.ok ? 'integrity ok\n' : lines(report.issues.map(i => `${i.code}\t${i.message}`));
      return { result: report, text, code: report.ok ? 0 : 1 };
    },
  },
};

function splitArgv(argv) {
  const positionals = [];
  const opts = Object.create(null);
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const item = String(argv[i]);
    if (!item.startsWith('--')) {
      positionals.push(item);
      continue;
    }
    const name = item.slice(2);
    if (name === 'json') {
      json = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || String(value).startsWith('--')) throw new UsageError(`option --${name} needs a value`);
    opts[name] = String(value);
    i += 1;
  }
  return { positionals, opts, json };
}

function readSpec(file) {
  if (file === undefined) throw new UsageError('workflow create needs --file <path>');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new UsageError(`cannot read JSON from --file ${file}`);
  }
}

function parseInput(raw) {
  if (raw === undefined) return undefined;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new UsageError('--input must be a JSON object');
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new UsageError('--input must be a JSON object');
  return input;
}

// Turns argv into a checked invocation, or throws UsageError. Nothing here touches the data folder.
function parseInvocation(argv) {
  const { positionals, opts, json } = splitArgv(argv);
  if (positionals.length === 0) throw new UsageError('chronomesh <command> <subcommand> [options]');
  const key = positionals.slice(0, 2).join(' ');
  if (!Object.hasOwn(COMMANDS, key)) throw new UsageError(`unknown command: ${key}`);
  const command = COMMANDS[key];
  const allowed = [...GLOBAL_OPTIONS, ...(command.options ?? [])];
  for (const name of Object.keys(opts)) if (!allowed.includes(name)) throw new UsageError(`unknown option --${name} for ${key}`);
  const names = command.args ?? [];
  const args = positionals.slice(2);
  if (args.length !== names.length) throw new UsageError(`chronomesh ${key} ${names.map(n => `<${n}>`).join(' ')}`.trim());
  const values = {};
  for (const name of command.numeric ?? []) {
    if (opts[name] === undefined) continue;
    if (!NUMBER.test(opts[name])) throw new UsageError(`--${name} must be a whole number`);
    values[name] = Number(opts[name]);
  }
  if (command.numericArgs) {
    if (!NUMBER.test(args[0])) throw new UsageError(`<${names[0]}> must be a whole number`);
    args[0] = Number(args[0]);
  }
  const extra = {};
  if (key === 'workflow create') extra.spec = readSpec(opts.file);
  if (key === 'run submit') extra.input = parseInput(opts.input);
  return { key, command, args, opts: { ...opts, ...values }, json, ...extra };
}

export async function runCli(argv, { dataDir, masterKeys, activeKid, clock = systemClock, stdout, stderr }) {
  let invocation;
  try {
    invocation = parseInvocation(argv);
    const dir = invocation.opts['data-dir'] ?? dataDir;
    if (typeof dir !== 'string' || dir === '') throw new UsageError('no data folder: set --data-dir <dir>');
    if (!masterKeys || typeof masterKeys !== 'object' || Object.keys(masterKeys).length === 0) throw new UsageError('no master keys configured');
    invocation.dataDir = dir;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    stderr.write(`usage: ${err.message}\n`);
    return 2;
  }
  let app = null;
  try {
    app = await createChronoMeshApp({ dataDir: invocation.dataDir, masterKeys, activeKid, clock });
    const { command, opts } = invocation;
    let tenantId = null;
    if (command.permission !== null) {
      if (opts.token === undefined) throw new AuthenticationError('this command needs --token <token>');
      tenantId = authorize(app.authenticate(opts.token), command.permission);
    }
    const { result, text, code = 0 } = await command.run({ ...invocation, app, tenantId });
    stdout.write(invocation.json ? `${JSON.stringify(result)}\n` : text);
    return code;
  } catch (err) {
    const known = err instanceof ChronoMeshError;
    stderr.write(`error: ${known ? err.code : 'INTERNAL_ERROR'}: ${err?.message ?? String(err)}\n`);
    return 1;
  } finally {
    if (app !== null) await app.close();
  }
}
