import http from 'node:http';
import { ErrorCode, RaftKVError } from '../errors.js';

export function parseAddr(addr) {
  const match = typeof addr === 'string' ? /^(.+):(\d{1,5})$/.exec(addr) : null;
  const port = match ? Number(match[2]) : -1;
  if (port < 0 || port > 65535) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid address', { addr });
  return { host: match[1], port };
}

function decodeResponse(status, buf) {
  let body;
  try {
    body = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new RaftKVError(ErrorCode.IO_ERROR, `Invalid response JSON (HTTP ${status})`);
  }
  if (status >= 200 && status < 300) return body;
  const error = body?.error;
  if (typeof error?.code !== 'string') throw new RaftKVError(ErrorCode.IO_ERROR, `Unexpected HTTP status ${status}`);
  throw new RaftKVError(error.code, String(error.message ?? ''), error.meta ?? {});
}

export class AdminHttpClient {
  constructor({ httpAddr, timeoutMs = 5000 }) {
    this.httpAddr = httpAddr;
    this.timeoutMs = timeoutMs;
  }

  request(method, path, body) {
    const { host, port } = parseAddr(this.httpAddr);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {};
    return new Promise((resolve, reject) => {
      let done = false;
      const settle = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn(value);
      };
      const fail = (error) => settle(reject, error instanceof RaftKVError ? error : new RaftKVError(ErrorCode.IO_ERROR, error.message));
      const req = http.request({ host, port, method, path, headers, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', fail);
        res.on('end', () => {
          try {
            settle(resolve, decodeResponse(res.statusCode, Buffer.concat(chunks)));
          } catch (error) {
            fail(error);
          }
        });
      });
      const timer = setTimeout(() => {
        fail(new RaftKVError(ErrorCode.TIMEOUT, `HTTP request timed out after ${this.timeoutMs} ms`));
        req.destroy();
      }, this.timeoutMs);
      req.on('error', fail);
      req.end(payload ?? undefined);
    });
  }
}
