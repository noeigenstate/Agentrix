// INI files with comments kept on edit. Draft: nothing works yet.

export class IniError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IniError';
  }
}

export function parseIni(text) {
  throw new Error('not implemented');
}

export function parseDocument(text) {
  throw new Error('not implemented');
}

export function stringifyIni(obj) {
  throw new Error('not implemented');
}
