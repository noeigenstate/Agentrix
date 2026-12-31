// Every failure a caller can meet. `code` is the contract; `details` adds fields such as index, fields or problems.
export class HallError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = 'HallError';
    Object.assign(this, details);
    this.code = code;
  }
}
