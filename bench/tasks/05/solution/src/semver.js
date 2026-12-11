// Semantic versions: parsing, precedence and ranges.

const IDENTS = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
const VERSION = new RegExp(`^v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${IDENTS}))?(?:\\+${IDENTS})?$`);

export function parseVersion(text) {
  const match = typeof text === 'string' ? VERSION.exec(text.trim()) : null;
  if (!match) throw new RangeError(`Invalid version: ${text}`);
  const prerelease = match[4] ? match[4].split('.').map(part => {
    if (!/^\d+$/.test(part)) return part;
    if (part.length > 1 && part[0] === '0') throw new RangeError(`Invalid version: ${text}`);
    return Number(part);
  }) : [];
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

function compareIdentifiers(left, right) {
  const leftNumber = typeof left === 'number', rightNumber = typeof right === 'number';
  if (leftNumber && rightNumber) return Math.sign(left - right);
  if (leftNumber !== rightNumber) return leftNumber ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareParsed(a, b) {
  for (const key of ['major', 'minor', 'patch']) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  const left = a.prerelease, right = b.prerelease;
  if (!left.length || !right.length) return left.length === right.length ? 0 : left.length ? -1 : 1;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (index >= left.length) return -1;
    if (index >= right.length) return 1;
    const order = compareIdentifiers(left[index], right[index]);
    if (order) return order;
  }
  return 0;
}

export function compareVersions(a, b) {
  return compareParsed(parseVersion(a), parseVersion(b));
}

const COMPARATOR = /^(\^|~|>=|<=|>|<|=)?(.+)$/;
const TESTS = { '=': order => order === 0, '>': order => order > 0, '>=': order => order >= 0, '<': order => order < 0, '<=': order => order <= 0 };

function release(major, minor, patch) {
  return { major, minor, patch, prerelease: [] };
}

function comparators(text) {
  const [, operator = '=', versionText] = COMPARATOR.exec(text);
  const version = parseVersion(versionText);
  const { major, minor, patch } = version;
  if (operator === '~') return [['>=', version], ['<', release(major, minor + 1, 0)]];
  if (operator !== '^') return [[operator, version]];
  const upper = major ? release(major + 1, 0, 0) : minor ? release(0, minor + 1, 0) : release(0, 0, patch + 1);
  return [['>=', version], ['<', upper]];
}

export function satisfies(version, range) {
  const target = parseVersion(version);
  if (typeof range !== 'string' || !range.trim()) throw new RangeError(`Invalid range: ${range}`);
  const sets = range.split('||').map(set => {
    const parts = set.trim().split(/\s+/);
    if (parts[0] === '') throw new RangeError(`Invalid range: ${range}`);
    return parts.flatMap(comparators);
  });
  return sets.some(set => set.every(([operator, bound]) => TESTS[operator](compareParsed(target, bound))));
}
