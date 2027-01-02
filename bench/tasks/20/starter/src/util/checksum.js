// CRC-32 (IEEE) over the UTF-8 bytes of a text, as eight small hexadecimal digits.
const TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});

export function checksum(text) {
  let value = 0xffffffff;
  for (const byte of Buffer.from(text, 'utf8')) value = (value >>> 8) ^ TABLE[(value ^ byte) & 0xff];
  return ((value ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

// One line of a stored file: the checksum, a blank, the JSON.
export function sealLine(value) {
  const json = JSON.stringify(value);
  return `${checksum(json)} ${json}`;
}

// The value of a sealed line, or undefined when the line is not whole.
export function openLine(line) {
  const json = line.slice(9);
  if (line[8] !== ' ' || checksum(json) !== line.slice(0, 8)) return undefined;
  try { return JSON.parse(json); } catch { return undefined; }
}
