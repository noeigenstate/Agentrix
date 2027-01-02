// Every failure a caller can meet. `code` is the contract: INVALID, NOT_FOUND, EXISTS or REF.
export class GalleyError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'GalleyError';
    this.code = code;
  }
}
