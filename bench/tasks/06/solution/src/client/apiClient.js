// Layer 4 — the client of the HTTP interface of layer 3.
// Contract: docs/interfaces.md, "4. 客户端".
import { ApiError } from '../errors.js';

function withQuery(path, params) {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => typeof value === 'string' && value !== ''));
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

function errorMessage(text, status) {
  try {
    const body = JSON.parse(text);
    if (typeof body?.error === 'string') return body.error;
  } catch { /* not JSON: fall back to the status */ }
  return `HTTP ${status}`;
}

export function createClient(baseUrl, { fetch = globalThis.fetch } = {}) {
  const base = baseUrl.replace(/\/+$/, '');
  async function call(method, path, body) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try { response = await fetch(base + path, init); }
    catch (error) { throw new ApiError(0, `cannot reach server: ${error.message}`); }
    const text = await response.text();
    if (!response.ok) throw new ApiError(response.status, errorMessage(text, response.status));
    if (response.status === 204) return undefined;
    try { return JSON.parse(text); }
    catch { throw new ApiError(response.status, 'invalid JSON response'); }
  }
  return {
    logTime: input => call('POST', '/entries', input),
    listEntries: ({ project, from, to } = {}) => call('GET', withQuery('/entries', { project, from, to })),
    deleteEntry: async id => { await call('DELETE', `/entries/${encodeURIComponent(id)}`); },
    summary: ({ from, to } = {}) => call('GET', withQuery('/summary', { from, to })),
  };
}
