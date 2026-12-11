// IPv4 addresses, CIDR blocks and subnet planning. Draft: nothing works yet.

export class CidrError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CidrError';
  }
}

export function parseIpv4(ip) {
  throw new Error('not implemented');
}

export function formatIpv4(value) {
  throw new Error('not implemented');
}

export function parseCidr(cidr) {
  throw new Error('not implemented');
}

export function containsIp(cidr, ip) {
  throw new Error('not implemented');
}

export function overlapsCidr(cidrA, cidrB) {
  throw new Error('not implemented');
}

export function splitCidr(cidr, newPrefix) {
  throw new Error('not implemented');
}

export function summarizeCidrs(cidrs) {
  throw new Error('not implemented');
}

export function allocateSubnets(supernet, requests) {
  throw new Error('not implemented');
}
