function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export const ROUTES = new Map([
  ['/events', { method: 'POST', run: async (hub, req) => [202, await hub.accept(await readBody(req), req.headers)] }],
  ['/stats', { method: 'GET', run: async (hub) => [200, await hub.stats()] }],
]);
