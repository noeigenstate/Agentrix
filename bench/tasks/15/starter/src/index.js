export class VaultError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    this.detail = detail;
  }
}

export function openDatabase(dir, options) {
  throw new VaultError('INVALID_ARGUMENT', 'not implemented');
}
