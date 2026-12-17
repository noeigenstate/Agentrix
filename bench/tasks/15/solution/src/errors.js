export const ERROR_CODES = Object.freeze([
  'SYNTAX_ERROR', 'CATALOG_ERROR', 'TYPE_ERROR', 'NUMERIC_OVERFLOW',
  'DIVISION_BY_ZERO', 'INVALID_ARGUMENT', 'CARDINALITY_ERROR',
  'CONSTRAINT_VIOLATION', 'SERIALIZATION_FAILURE', 'TRANSACTION_ERROR',
  'IO_ERROR', 'CORRUPTION_ERROR', 'DATABASE_CLOSED',
]);

export class VaultError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    this.detail = detail;
  }
}
