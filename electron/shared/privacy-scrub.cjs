// Pure text redactor shared across modules (skills, memory extraction, metrics).
const PLACEHOLDER = /(<(?:private-key|secret|user|email|phone|id-number|ip|home|host|redacted)>)/g;
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SECRET_KEY = '(?:[A-Za-z_][\\w.-]*[_-])?(?:(?:api|access|secret|private|auth|signing)[_-]key|password|passwd|pwd|passphrase|secret|token|apikey|client[_-]secret|密码|口令|令牌|密钥)';
const SECRET_VALUE = '(?:"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*"|\'(?:\\\\[^\\r\\n]|[^\'\\\\\\r\\n])*\'|`[^`\\r\\n]*`|[^\\s,;#{}\\[\\]()"\'`<>，。；、！？（）【】《》「」『』“”‘’]+)';
const SECRET_ASSIGNMENT = new RegExp(`(?<![\\p{L}\\p{N}_-])(["']?${SECRET_KEY}["']?)([ \\t]*(?:=|[:：]|是)[ \\t]*)(${SECRET_VALUE})`, 'giu');
const SECRET_ARGUMENT = new RegExp(`(--${SECRET_KEY})([ \\t]+)(${SECRET_VALUE})`, 'gi');
const SPOKEN_SECRET = new RegExp(`(?:(\\b(?:password|passwd|passphrase))([ \\t]+is[ \\t]+)|(密码|口令)([ \\t]*)|(密钥|令牌)([ \\t]+))(${SECRET_VALUE})`, 'gi');
const COOKIE_PAIR = /[A-Za-z0-9!#$%&'*+.^_`|~-]+=[^\s;]/;
const COOKIE_JSON = /(?<![\p{L}\p{N}_-])((["'])(?:Set-)?Cookie\2[ \t]*:[ \t]*)(["'`])((?:\\[^\r\n]|(?!\3)[^\\\r\n])*)\3/giu;
const COOKIE_QUOTED = /((["'`])(?:Set-)?Cookie[ \t]*:[ \t]*)((?:\\[^\r\n]|(?!\2)[^\\\r\n])*)\2/gi;
const COOKIE_HEADER = /(?<![\p{L}\p{N}_"'`-])((?:Set-)?Cookie[ \t]*:[ \t]*)([^\r\n]+)/giu;
const NUMERIC_UNIT = /^[ \t]*(?:位|字节|字符|分钟|小时|天|秒|次|个|bits?|bytes?|chars?|min(?:ute)?s?|hours?|days?|sec(?:ond)?s?)(?![A-Za-z])/i;
const IPV6_CANDIDATE = /(?<![\w:.])[0-9A-Fa-f]{0,4}:[0-9A-Fa-f]{0,4}:[0-9A-Fa-f:]*(?:\.\d{1,3}){0,3}(?![\w:]|\.\d)/g;

function literals(values) {
  return [...new Set((values || []).filter(value => typeof value === 'string' && value.trim().length >= 3)
    .map(value => value.toLowerCase()))].sort((a, b) => b.length - a.length);
}

function hideSecretValue(match, name, separator, original) {
  const quote = /^["'`]/.test(original) ? original[0] : '';
  if (original === quote + quote) return match;
  return name + separator + quote + '<secret>' + quote;
}

function redactSpokenSecret(match, english, verb, zhTight, tightSpace, zhSpaced, spaced, original, at, source) {
  const prefix = source.slice(0, at).match(/[^\s"'(<]*$/)?.[0] || '';
  const quoted = /^["'`]/.test(original), value = quoted ? original.slice(1, -1) : original;
  if (/[\\/]/.test(prefix) || /[\\/]/.test(value) || /^(?:[\w-]+(?:\.[\w-]+)+|[^\s@]+@(?:[\w-]+\.)+[A-Za-z]{2,})[.!?]?$/.test(value)) return match;
  if (!quoted) {
    if (value.length < 4 || !/^[\x21-\x7e]+$/.test(value) || /^[:=]|^[a-z]+[.!?]*$/i.test(value) || !/[\w]/.test(value)) return match;
    if (/^\d+$/.test(value) && NUMERIC_UNIT.test(source.slice(at + match.length))) return match;
  }
  return hideSecretValue(match, english || zhTight || zhSpaced, verb ?? tightSpace ?? spaced, original);
}

function isRedactableIpv6(candidate) {
  if (/:::|^:[^:]|[^:]:$/.test(candidate)) return false;
  let hex = candidate, hasIpv4 = false;
  if (hex.includes('.')) {
    const match = hex.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (!match) return false;
    const octets = match[2].split('.').map(Number);
    if (octets.some(part => part > 255)) return false;
    hex = `${match[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
    hasIpv4 = true;
  }
  const halves = hex.split('::');
  if (halves.length > 2) return false;
  const parse = part => (part ? part.split(':') : []);
  const left = parse(halves[0]), right = halves.length === 2 ? parse(halves[1]) : [];
  const groups = [...left, ...right];
  if (groups.some(group => !/^[0-9A-Fa-f]{1,4}$/.test(group))) return false;
  if (halves.length === 1 ? groups.length !== 8 : groups.length > 7) return false;
  const full = halves.length === 1 ? groups : [...left, ...Array(8 - groups.length).fill('0'), ...right];
  const values = full.map(group => parseInt(group, 16));
  if (values.slice(0, 7).every(v => v === 0) && values[7] <= 1) return false;
  if (halves.length === 2 && !hasIpv4) {
    if (groups.length === 1) return left.length === 1 && left[0].length === 4 && /\d/.test(left[0]);
    if (left.length === 1 && right.length === 1) return left[0].length === 4 && /\d/.test(candidate);
  }
  return true;
}

function redactIpv6(match) {
  const trailing = /[^:]:$/.test(match) ? ':' : '';
  const core = trailing ? match.slice(0, -1) : match;
  return isRedactableIpv6(core) ? '<ip>' + trailing : match;
}

function redactIpv4(match, offset, source) {
  const prefix = source.slice(0, offset);
  if (/(?:\b(?:version|ver)[ \t]*(?:[:=][ \t]*)?|\bv[ \t]*)$/i.test(prefix)) return match;
  // npm versions use package@version; SSH user@host and URL authorities still contain private IPs.
  if (/(?:[\w.-]+|@[\w.-]+\/[\w.-]+)@$/.test(prefix)
    && !/\b(?:root|admin|ubuntu|ec2-user)@$/.test(prefix)
    && !/\b(?:ssh|scp|sftp|rsync)\b[^\r\n]*@$/.test(prefix)) return match;
  if (match.split('.').some(part => Number(part) > 255)) return match;
  if (['127.0.0.1', '0.0.0.0', '255.255.255.255'].includes(match) || /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\./.test(match)) return match;
  return '<ip>';
}

function scrubText(text, context = {}) {
  const findings = {};
  const hosts = literals(context.hosts).map(host => new RegExp(escapeRegex(host), 'gi'));
  const homes = literals(context.homes).map(home => {
    const base = home.replace(/[\\/]+$/, '') || home;
    return new RegExp(`(?<![\\p{L}\\p{N}_/\\\\])${escapeRegex(base)}(?=$|[\\\\/\\s"'\x60<>),;\\]])`, 'giu');
  });
  const users = literals(context.users).map(user => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(user)}(?![\\p{L}\\p{N}_])`, 'giu'));
  const words = literals(context.words).map(word => new RegExp(escapeRegex(word), 'gi'));
  // Work only between placeholders, including those supplied by an earlier scrub.
  function replace(pattern, kind, replacement) {
    text = text.split(PLACEHOLDER).map((part, index) => {
      if (index % 2) return part;
      return part.replace(pattern, (...args) => {
        const result = typeof replacement === 'function' ? replacement(...args) : replacement;
        if (result !== args[0]) findings[kind] = (findings[kind] || 0) + 1;
        return result;
      });
    }).join('');
  }

  function scrubPass() {
    replace(/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/gi, 'private-key', '<private-key>');
    replace(COOKIE_JSON, 'secret', (match, prefix, _keyQuote, valueQuote, value) =>
      COOKIE_PAIR.test(value) ? `${prefix}${valueQuote}<secret>${valueQuote}` : match);
    replace(COOKIE_QUOTED, 'secret', (match, prefix, quote, value) =>
      COOKIE_PAIR.test(value) ? `${prefix}<secret>${quote}` : match);
    replace(COOKIE_HEADER, 'secret', (match, prefix, value) =>
      COOKIE_PAIR.test(value) ? `${prefix}<secret>` : match);
    replace(SECRET_ASSIGNMENT, 'secret', hideSecretValue);
    replace(SECRET_ARGUMENT, 'secret', hideSecretValue);
    replace(SPOKEN_SECRET, 'secret', redactSpokenSecret);
    replace(/\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/:@<>]+):[^\s/@<>]*@/g, 'url-credentials',
      (_match, scheme, user) => scheme + (context.secretsOnly ? user : '<user>') + ':<secret>@');
    replace(/\b((?:Proxy-)?Authorization["']?[ \t]*:[ \t]*["']?Basic[ \t]+)[A-Za-z0-9._~+\/-]+=*/gi, 'secret', (_match, prefix) => prefix + '<secret>');
    replace(/\b(Bearer[ \t]+)[A-Za-z0-9._~+\/-]+=*/gi, 'secret', (_match, prefix) => prefix + '<secret>');
    replace(
      /\b(?:sk-(?:(?:ant|proj)-)?[\w-]{8,}|[sr]k_live_[A-Za-z0-9]{8,}|gh[oprsu]_\w{8,}|github_pat_\w{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![\w-])/g,
      'secret', '<secret>');
    replace(/\b(?:glpat-[\w-]{20,}|AIza[\w-]{35})(?![\w-])/g, 'secret', '<secret>');
    replace(/\b(?:npm|hf)_([A-Za-z0-9]{8,})(?![\w-])/g, 'secret', (match, body) =>
      (body.length >= 20 || /\d/.test(body) || (/[a-z]/.test(body) && /[A-Z]/.test(body))) ? '<secret>' : match);
    replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![\w-])/g, 'secret', '<secret>');
    if (context.secretsOnly) return;
    replace(/(?<![\w.!#$%&'*+/=?^`{|}~-])[A-Za-z0-9.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}(?![\w-])/g,
      'email', '<email>');
    replace(/(?<![\w])\d{17}[\dX](?![\w])/gi, 'id-number', match => {
      const year = Number(match.slice(6, 10)), month = Number(match.slice(10, 12)), day = Number(match.slice(12, 14));
      const date = new Date(Date.UTC(year, month - 1, day));
      return year >= 1800 && date <= new Date() && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? '<id-number>' : match;
    });
    replace(/(?<![\w+])\+(?:\d[ \t-]*){7,14}\d(?![\w]|[ \t-]*\d)/g, 'phone', '<phone>');
    replace(/(?<![\w+])(?:86[ \t-]*)?1[ \t-]*[3-9](?:[ \t-]*\d){9}(?![\w]|[ \t-]*\d)/g, 'phone', '<phone>');
    for (const pattern of hosts) replace(pattern, 'host', '<host>');
    for (const pattern of homes) replace(pattern, 'home', '<home>');
    replace(IPV6_CANDIDATE, 'ip', redactIpv6);
    replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/g, 'ip', redactIpv4);
    replace(/\b[A-Z]:[\\/]+Users[\\/]+(?:[^\\/\r\n"'`<>:;,()[\]{}]+(?=[\\/])|[^\\/\s"'`<>:;,()[\]{}]+)/gi,
      'home', match => /[\\/](?:Public|RUNNER~1|runneradmin)$/i.test(match) ? match : '<home>');
    replace(/(?<![\w./:-])\/(?:home|Users)\/[^/\s"'`<>:;,()[\]{}]+/gi, 'home', '<home>');
    for (const pattern of users) replace(pattern, 'user', '<user>');
    for (const pattern of words) replace(pattern, 'word', '<redacted>');
  }
  // A literal replacement can expose a token or word boundary. Finish that work in this call.
  let previous;
  do { previous = text; scrubPass(); } while (text !== previous);
  return { text, findings };
}

module.exports = { scrubText };
