// Layer 3 — the HTTP interface, over the service of layer 2.
// Contract: docs/interfaces.md, "3. HTTP 接口".
//
// createHandler(service) → async (req, res) => {} for http.createServer:
// POST /entries, GET /entries, DELETE /entries/<id>, GET /summary; JSON bodies; errors as { error }.

export function createHandler(service) {
  throw new Error('not implemented: createHandler');
}
