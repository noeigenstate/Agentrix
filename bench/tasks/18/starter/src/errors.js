// Every failure a caller can meet. `offset` is a byte position in the input of parse, `path` a place in the document
// given to write; the one that does not apply is null.
export class PaperError extends Error {
  constructor(code, { offset = null, path = null } = {}) {
    const place = offset ?? path;
    super(place === null ? code : `${code} at ${place}`);
    this.name = 'PaperError';
    this.code = code;
    this.offset = offset;
    this.path = path;
  }
}

export function fail(code, offset) {
  throw new PaperError(code, { offset });
}
