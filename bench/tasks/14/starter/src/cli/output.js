export function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

export function writeJson(stream, value) {
  writeLine(stream, JSON.stringify(value));
}
