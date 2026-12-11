// Semantic versions: parsing, precedence and ranges.

export function parseVersion(text) {
  const [major, minor, patch] = text.split('.').map(Number);
  return { major, minor, patch };
}

export function compareVersions(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function satisfies(version, range) {
  return version === range;
}
