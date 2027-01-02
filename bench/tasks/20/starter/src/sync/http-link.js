// The link over HTTP: every request is a POST to <hub>/sync and its answer the response body.
import http from 'node:http';
import https from 'node:https';
import { TidewellError, invalid } from '../errors.js';

const TIMEOUT_MS = 20_000;
// Failures that come before a single byte has left; after any other one the hub may have done the work.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

function endpoint(base) {
  let url;
  try { url = new URL('sync', base.endsWith('/') ? base : `${base}/`); } catch { throw invalid(`not a hub address: ${base}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw invalid(`a hub address starts with http or https: ${base}`);
  return url;
}

export function createHttpLink(base, { timeoutMs = TIMEOUT_MS } = {}) {
  const url = endpoint(base), client = url.protocol === 'https:' ? https : http;

  return {
    send: text => new Promise((resolve, reject) => {
      const lost = error => reject(new TidewellError(NOT_SENT.has(error.code) ? 'LINK_DOWN' : 'LINK_TIMEOUT', error.message));
      const request = client.request(url, { method: 'POST', timeout: timeoutMs,
        headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', lost);
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      request.on('timeout', () => request.destroy(new Error('no answer in time')));
      request.on('error', lost);
      request.end(text);
    }),
  };
}
