// Every refusal a caller can meet. `code` is the contract; `details` adds fields such as path, users, rev or at.
export class BoardError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = 'BoardError';
    Object.assign(this, details);
    this.code = code;
  }
}
