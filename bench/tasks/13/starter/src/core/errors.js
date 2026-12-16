// The error classes every chronomesh module throws. Each carries a stable `code`, an HTTP `status` and optional `details`.

export class ChronoMeshError extends Error {
  constructor(message, { code = 'INTERNAL_ERROR', status = 500, details = null } = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function defineError(status, defaultCode, Base = ChronoMeshError) {
  return class extends Base {
    constructor(message, { code = defaultCode, details = null } = {}) {
      super(message, { code, status, details });
    }
  };
}

export class ValidationError extends defineError(400, 'VALIDATION_ERROR') {}
export class AuthenticationError extends defineError(401, 'UNAUTHORIZED') {}
export class InsufficientFundsError extends defineError(402, 'INSUFFICIENT_FUNDS') {}
export class AuthorizationError extends defineError(403, 'FORBIDDEN') {}
export class NotFoundError extends defineError(404, 'NOT_FOUND') {}
export class ConflictError extends defineError(409, 'CONFLICT') {}
export class LeaseConflictError extends defineError(409, 'LEASE_CONFLICT', ConflictError) {}
export class PayloadTooLargeError extends defineError(413, 'PAYLOAD_TOO_LARGE') {}
export class InvalidStateError extends defineError(422, 'INVALID_STATE') {}
export class RateLimitError extends defineError(429, 'RATE_LIMITED') {}
export class CorruptionError extends defineError(500, 'STORAGE_CORRUPTION') {}
