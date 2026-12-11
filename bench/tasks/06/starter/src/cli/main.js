// Layer 5 — the command line and its reports, over the client of layer 4.
// Contract: docs/interfaces.md, "5. 命令行与报表".
//
// runCli(argv, { client, stdout, stderr }) → Promise of the exit code (0 done, 1 client error, 2 usage error).
// Commands: log, list, rm, report (text, csv, md).

export async function runCli(argv, { client, stdout, stderr }) {
  throw new Error('not implemented: runCli');
}
