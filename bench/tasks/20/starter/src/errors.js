// Every failure a caller is meant to handle is a TidewellError; `code` is what to look at, the text is for people.
export const CODES = Object.freeze({
  INVALID: 'an argument or a field is not acceptable',
  NOT_FOUND: 'the reading, well or notebook is not known here',
  WITHDRAWN: 'the reading has been withdrawn and takes no more amendments',
  DAMAGED: 'a stored file does not pass its checksum',
  POWER_CUT: 'the device lost power while it was writing',
  LINK_DOWN: 'nothing was sent: there is no connection',
  LINK_TIMEOUT: 'no answer came; the other side may or may not have done the work',
  SESSION: 'the session is unknown to the hub or has run out',
  BUSY: 'the hub cannot take the request just now',
  TOO_LARGE: 'the request is larger than the hub accepts',
  BAD_REQUEST: 'the hub cannot read the request',
  NOT_ENROLLED: 'the hub does not know this notebook',
  USAGE: 'the command line cannot be understood',
});

export class TidewellError extends Error {
  constructor(code, message = CODES[code], details = {}) {
    super(message);
    this.name = 'TidewellError';
    this.code = code;
    Object.assign(this, details);
  }
}

export const invalid = (message, details) => new TidewellError('INVALID', message, details);

export const isCode = (error, ...codes) => error instanceof TidewellError && codes.includes(error.code);
