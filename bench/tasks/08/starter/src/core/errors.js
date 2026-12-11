// Every error the library throws on purpose is a ShelfkeepError; the CLI turns them into exit codes.
export class ShelfkeepError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = new.target.name;
    this.details = details;
  }
}

export class ValidationError extends ShelfkeepError {}
export class NotFoundError extends ShelfkeepError {}
export class ConflictError extends ShelfkeepError {}
export class StateError extends ShelfkeepError {}
