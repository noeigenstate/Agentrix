// The error classes every depotflow module throws. Each carries an optional `details` object for callers.

export class DepotError extends Error {
  constructor(message, details = null) {
    super(message);
    this.name = new.target.name;
    this.details = details;
  }
}

export class ValidationError extends DepotError {}
export class NotFoundError extends DepotError {}
export class ConflictError extends DepotError {}
export class InsufficientStockError extends DepotError {}
export class CapacityExceededError extends DepotError {}
export class InvalidStateError extends DepotError {}
