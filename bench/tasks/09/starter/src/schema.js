// A small JSON Schema validator. Draft: nothing works yet.

export class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaError';
  }
}

export function compileSchema(schema) {
  throw new Error('not implemented');
}

export function validate(schema, data) {
  throw new Error('not implemented');
}
