// IPv4 addresses, CIDR blocks, summarisation and subnet allocation.

export class CidrError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CidrError';
  }
}

const OCTET = /^(?:0|[1-9]\d{0,2})$/;
const PREFIX = /^(?:0|[1-9]\d?)$/;
const MAX_IP = 4294967295;
const MAX_HOSTS = 4294967294;
const MAX_SPLIT_BITS = 12;

function requireString(value, name) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
}

function requireArray(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
}

export function parseIpv4(ip) {
  requireString(ip, 'ip');
  const parts = ip.split('.');
  if (parts.length !== 4) throw new CidrError(`invalid IPv4 address: ${ip}`);
  let value = 0;
  for (const part of parts) {
    if (!OCTET.test(part) || Number(part) > 255) throw new CidrError(`invalid IPv4 address: ${ip}`);
    value = value * 256 + Number(part);
  }
  return value;
}

export function formatIpv4(value) {
  if (typeof value !== 'number') throw new TypeError('value must be a number');
  if (!Number.isInteger(value) || value < 0 || value > MAX_IP) throw new RangeError(`value out of range: ${value}`);
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

const maskOf = prefix => (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);

export function parseCidr(cidr) {
  requireString(cidr, 'cidr');
  const parts = cidr.split('/');
  if (parts.length !== 2 || !PREFIX.test(parts[1]) || Number(parts[1]) > 32) throw new CidrError(`invalid CIDR: ${cidr}`);
  const ipInt = parseIpv4(parts[0]);
  const prefix = Number(parts[1]);
  const mask = maskOf(prefix);
  const totalCount = 2 ** (32 - prefix);
  const networkInt = (ipInt & mask) >>> 0;
  const broadcastInt = networkInt + totalCount - 1;
  let first = networkInt + 1;
  let last = broadcastInt - 1;
  let usableCount = totalCount - 2;
  if (prefix >= 31) {
    first = networkInt;
    last = broadcastInt;
    usableCount = totalCount;
  }
  const network = formatIpv4(networkInt);
  return {
    input: cidr, normalized: `${network}/${prefix}`, ip: formatIpv4(ipInt), network, broadcast: formatIpv4(broadcastInt),
    mask: formatIpv4(mask), prefix, networkInt, broadcastInt, firstHost: formatIpv4(first), lastHost: formatIpv4(last),
    totalCount, usableCount,
  };
}

export function containsIp(cidr, ip) {
  requireString(cidr, 'cidr');
  requireString(ip, 'ip');
  const block = parseCidr(cidr);
  const value = parseIpv4(ip);
  return value >= block.networkInt && value <= block.broadcastInt;
}

export function overlapsCidr(cidrA, cidrB) {
  requireString(cidrA, 'cidrA');
  requireString(cidrB, 'cidrB');
  const a = parseCidr(cidrA);
  const b = parseCidr(cidrB);
  return a.networkInt <= b.broadcastInt && b.networkInt <= a.broadcastInt;
}

export function splitCidr(cidr, newPrefix) {
  requireString(cidr, 'cidr');
  if (!Number.isInteger(newPrefix) || newPrefix < 0 || newPrefix > 32) throw new RangeError(`newPrefix out of range: ${newPrefix}`);
  const block = parseCidr(cidr);
  if (newPrefix < block.prefix) throw new CidrError(`cannot split /${block.prefix} into larger /${newPrefix} blocks`);
  if (newPrefix - block.prefix > MAX_SPLIT_BITS) throw new CidrError('split would give more than 4096 subnets');
  const size = 2 ** (32 - newPrefix);
  const out = [];
  for (let start = block.networkInt; start <= block.broadcastInt; start += size) out.push(`${formatIpv4(start)}/${newPrefix}`);
  return out;
}

export function summarizeCidrs(cidrs) {
  requireArray(cidrs, 'cidrs');
  for (const cidr of cidrs) requireString(cidr, 'cidr');
  const blocks = cidrs.map(parseCidr).map(({ networkInt, prefix }) => ({ networkInt, prefix }))
    .sort((a, b) => a.networkInt - b.networkInt || a.prefix - b.prefix);
  const stack = [];
  for (const block of blocks) {
    const top = stack[stack.length - 1];
    if (top && block.networkInt <= top.networkInt + 2 ** (32 - top.prefix) - 1) continue;
    stack.push(block);
    for (;;) {
      const [a, b] = stack.slice(-2);
      if (!b || a.prefix !== b.prefix || a.prefix === 0) break;
      const size = 2 ** (32 - a.prefix);
      if (a.networkInt % (size * 2) !== 0 || b.networkInt !== a.networkInt + size) break;
      stack.splice(-2, 2, { networkInt: a.networkInt, prefix: a.prefix - 1 });
    }
  }
  return stack.map(block => `${formatIpv4(block.networkInt)}/${block.prefix}`);
}

function requiredPrefix(hosts) {
  if (hosts === 1) return 32;
  if (hosts === 2) return 31;
  let bits = 2;
  while (2 ** bits - 2 < hosts) bits += 1;
  return 32 - bits;
}

function checkRequests(requests) {
  const names = new Set();
  for (const request of requests) {
    if (request === null || typeof request !== 'object') throw new CidrError('each request must be an object');
    const { name, hosts } = request;
    if (typeof name !== 'string' || name === '') throw new CidrError('request name must be a non-empty string');
    if (names.has(name)) throw new CidrError(`duplicate request name: ${name}`);
    names.add(name);
    if (!Number.isInteger(hosts) || hosts < 1 || hosts > MAX_HOSTS) throw new CidrError(`invalid host count for ${name}`);
  }
}

export function allocateSubnets(supernet, requests) {
  requireString(supernet, 'supernet');
  requireArray(requests, 'requests');
  const block = parseCidr(supernet);
  checkRequests(requests);
  const order = requests.map((request, index) => ({ index, prefix: requiredPrefix(request.hosts) }))
    .sort((a, b) => a.prefix - b.prefix || a.index - b.index);
  const result = new Array(requests.length);
  let cursor = block.networkInt;
  for (const { index, prefix } of order) {
    const size = 2 ** (32 - prefix);
    const start = Math.ceil(cursor / size) * size;
    if (start + size - 1 > block.broadcastInt) throw new CidrError(`not enough space in ${supernet}`);
    const info = parseCidr(`${formatIpv4(start)}/${prefix}`);
    const { name, hosts } = requests[index];
    result[index] = { name, hosts, cidr: info.normalized, network: info.network, broadcast: info.broadcast, usableCount: info.usableCount };
    cursor = start + size;
  }
  return result;
}
