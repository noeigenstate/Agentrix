// Why the system did not run a CLI's program, in the owner's words: the same for every agent. A text and its values go to the page apart, which
// translates the text first (whyText fills it in where only a sentence can go).
const whyText = ({ text, values }) => text.replace(/\{(\w+)\}/g, (match, name) => name in values ? String(values[name]) : match);

// Why the system did not run a CLI's program file, by the code it gave; null for any other failure, one to open some file included. Windows
// gives UNKNOWN or EFTYPE for a file that is no program, and UNKNOWN too where a virus scanner or a policy refuses one.
const NOT_ALLOWED = '没有权限运行 {name}（{code}），尚未发送消息。请检查程序文件的权限，以及它是否被安全软件拦下，然后再发送一次。';
const NOT_RUNNABLE = '{name} 的程序文件无法运行（{code}），尚未发送消息。文件可能已损坏，或被安全软件拦下。请检查或重新安装，然后再发送一次。';
const PROGRAM_REFUSALS = { EACCES: NOT_ALLOWED, EPERM: NOT_ALLOWED, UNKNOWN: NOT_RUNNABLE, EFTYPE: NOT_RUNNABLE, ENOEXEC: NOT_RUNNABLE };
const fromSpawn = error => !error?.syscall || error.syscall.startsWith('spawn');
const programWhy = (name, error) => fromSpawn(error) && Object.hasOwn(PROGRAM_REFUSALS, error?.code)
  ? { text: PROGRAM_REFUSALS[error.code], values: { name, code: error.code } } : null;

module.exports = { fromSpawn, programWhy, whyText };
