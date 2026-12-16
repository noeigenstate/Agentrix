export class RelayError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'RelayError';
    this.code = code;
  }
}

export function fail(code) {
  throw new RelayError(code);
}
