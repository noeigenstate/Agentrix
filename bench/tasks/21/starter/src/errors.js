// Every failure a caller can meet. `code` is the contract; `details` adds fields such as index, missing or problems.
export class BookError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = 'BookError';
    Object.assign(this, details);
    this.code = code;
  }
}
