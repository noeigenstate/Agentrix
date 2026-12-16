// The /v1 HTTP API over one app. Draft: nothing works yet.
import { BODY_LIMIT_BYTES } from './router.js';

export function createHttpServer(app, { bodyLimitBytes = BODY_LIMIT_BYTES, sseHeartbeatMs = 15000 } = {}) {
  throw new Error('not implemented');
}
