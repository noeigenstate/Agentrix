import http from 'node:http';
import { isIdentifier } from '../core/validate.js';
import { writeJson, writeLine } from './output.js';

function getJson(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (error) {
          reject(error);
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

// Returns the request to make, or null for a usage error.
function readCommand(argv, token) {
  const [name, ...rest] = argv;
  if (name === 'stats' && rest.length === 0) return { path: '/stats', headers: {}, pick: (body) => body };
  if (name !== 'diagnose') return null;
  const endpoint = rest.length === 2 && rest[0] === '--endpoint' && isIdentifier(rest[1]) ? rest[1] : undefined;
  if (rest.length > 0 && endpoint === undefined) return null;
  const headers = typeof token === 'string' && token !== '' ? { authorization: `Bearer ${token}` } : {};
  const pick = (body) => (endpoint === undefined ? body
    : { ...body, endpoints: body.endpoints.filter((row) => row.endpoint === endpoint) });
  return { path: '/metrics', headers, pick };
}

export async function runCli(argv, { baseUrl, token, stdout, stderr }) {
  const command = readCommand(argv, token);
  if (!command) {
    writeLine(stderr, 'USAGE');
    return 2;
  }
  let reply;
  try {
    reply = await getJson(`${baseUrl}${command.path}`, command.headers);
  } catch {
    writeLine(stderr, 'NETWORK');
    return 1;
  }
  if (reply.status !== 200) {
    writeLine(stderr, typeof reply.body?.error === 'string' ? reply.body.error : 'NETWORK');
    return 1;
  }
  writeJson(stdout, command.pick(reply.body));
  return 0;
}
