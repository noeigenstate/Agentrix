import http from 'node:http';
import { writeJson, writeLine } from './output.js';

const COMMANDS = new Map([['stats', '/stats']]);

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {}
        resolve({ status: res.statusCode, body });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

export async function runCli(argv, { baseUrl, stdout, stderr }) {
  const path = argv.length === 1 ? COMMANDS.get(argv[0]) : undefined;
  if (!path) {
    writeLine(stderr, 'USAGE');
    return 2;
  }
  let reply;
  try {
    reply = await getJson(`${baseUrl}${path}`);
  } catch {
    writeLine(stderr, 'NETWORK');
    return 1;
  }
  if (reply.status !== 200) {
    writeLine(stderr, reply.body?.error ?? 'NETWORK');
    return 1;
  }
  writeJson(stdout, reply.body);
  return 0;
}
