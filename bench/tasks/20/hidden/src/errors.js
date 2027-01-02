// The one file here that is not a copy. Links and disks of the grader throw the project's own error class: its modules ask
// for that class, not only for the code.
const project = await import('../../src/errors.js').catch(() => ({}));

export const TidewellError = project.TidewellError ?? class TidewellError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    Object.assign(this, { name: 'TidewellError', code }, details);
  }
};

export const invalid = (message, details) => new TidewellError('INVALID', message, details);
export const isCode = (error, ...codes) => codes.includes(error?.code);
