const table = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) {
    value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return value;
});

export function crc32(u8, seed = 0) {
  let crc = ~seed;
  for (let i = 0; i < u8.length; i++) {
    crc = (crc >>> 8) ^ table[(crc ^ u8[i]) & 255];
  }
  return ~crc >>> 0;
}
