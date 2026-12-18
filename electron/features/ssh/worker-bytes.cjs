// Both the worker's process pipes and its control sockets read at most 32 KiB per message.
const CHUNK_BYTES = 32768;

function decodeWorkerBytes(data) {
  if (typeof data !== 'string' || !data || data.length > Math.ceil(CHUNK_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(data, 'base64');
  // Buffer.from silently drops malformed characters. A partial chunk would corrupt the rest of the stream.
  return bytes.length <= CHUNK_BYTES && bytes.toString('base64') === data ? bytes : null;
}

module.exports = { CHUNK_BYTES, decodeWorkerBytes };
