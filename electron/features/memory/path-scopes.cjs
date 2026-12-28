// Repository path scopes as memory compares them: a literal path covers itself and what lies under it, a glob what it matches.
// A command is compared by its words, with the file paths it names spelled one way.
const { globRegExp } = require('../../boundaries.cjs');
const { posixPath, projectPath } = require('./db.cjs');

const pathOf = value => projectPath(posixPath(value)?.replace(/\/+$/, ''));
// The paths a brief names, as its words spell them. A match starts only where a word starts: tried from every character, one long word takes minutes.
const briefPaths = text => (String(text ?? '').match(/(?<![\p{L}\d_.-])[\p{L}\d_.-]+(?:[/\\][\p{L}\d_.-]+)+/gu) ?? []).map(pathOf).filter(Boolean);

function commandKey(command) {
  const words = command.match(/(?:\\[\s'"\\]|"(?:\\.|[^"\\])*"|'[^']*'|[^\s])+/gu) ?? [];
  return words.map((word, index) => {
    if (/^(--test-(name|skip)-pattern|--grep|-g)$/.test(words[index - 1])) return word;
    const relative = word.replace(/^(['"]?)\.[\\/](?=[^/"'\s])/, '$1');
    if (!/^['"]/.test(relative) && /\\[\s'"\\]/.test(relative)) return relative;
    const file = /^(['"]?)(?:[a-z]:[\\/])?(?:[\p{L}\p{N}._@ -]+[\\/])+[\p{L}\p{N}._@ -]+\.[\p{L}\p{N}]+\1$/iu;
    return file.test(relative) ? relative.replaceAll('\\', '/') : relative;
  }).join(' ');
}

function scopesIntersect(left, right) {
  const bothLiteral = !left.includes('*') && !right.includes('*');
  if (bothLiteral) return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
  if (!left.includes('*') && globRegExp(right).test(left) || !right.includes('*') && globRegExp(left).test(right)) return true;
  return globIntersection(left, right);
}

// Each glob becomes a small state graph. Walk pairs of states to find a name both patterns can match.
function globStates(pattern) {
  const tokens = (pattern.includes('*') ? pattern : pattern + '/**').match(/\*\*\/?|\*|./gu) || [];
  const states = Array.from({ length: tokens.length + 1 }, () => ({ next: [], empty: [] }));
  for (const [index, token] of tokens.entries()) {
    const state = states[index], next = index + 1;
    if (token === '*') {
      state.empty.push(next);
      state.next.push(['component', index]);
    } else if (token.startsWith('**')) {
      state.empty.push(next);
      if (next === tokens.length) state.next.push(['any', index]);
      else {
        const loop = states.length;
        states.push({ empty: [], next: [['any', loop], ['/', next]] });
        state.next.push(['any', loop], ['/', next]);
      }
    } else state.next.push([token, next]);
  }
  return { states, end: tokens.length };
}

function globIntersection(left, right) {
  const a = globStates(left), b = globStates(right);
  const visit = [[0, 0]], seen = new Set();
  const compatible = (x, y) => x === y || x === 'any' || y === 'any' || x === 'component' && y !== '/' || y === 'component' && x !== '/';
  for (let i = 0; i < visit.length; i++) {
    const [x, y] = visit[i], id = x * b.states.length + y;
    if (seen.has(id)) continue;
    if (x === a.end && y === b.end) return true;
    seen.add(id);
    for (const to of a.states[x].empty) visit.push([to, y]);
    for (const to of b.states[y].empty) visit.push([x, to]);
    for (const [type, to] of a.states[x].next) {
      for (const [other, target] of b.states[y].next) if (compatible(type, other)) visit.push([to, target]);
    }
  }
  return false;
}

module.exports = { pathOf, briefPaths, commandKey, scopesIntersect };
