// The HTTP service: data layer, service layer and HTTP handler wired together.
import http from 'node:http';
import { createEntryRepo } from './data/entryRepo.js';
import { createTimeService } from './service/timeService.js';
import { createHandler } from './http/handler.js';

export function createApp({ file, now } = {}) {
  const service = createTimeService(createEntryRepo(file), { now });
  return http.createServer(createHandler(service));
}

// Resolves with the listening server; port 0 picks a free port (read it from server.address().port).
export function startServer({ file, port = 4300, host = '127.0.0.1', now } = {}) {
  const server = createApp({ file, now });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
