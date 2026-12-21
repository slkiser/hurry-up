import { parse } from 'smol-toml';
import { check, canonical } from '../src/value.mjs';

// Locate complete TOML statements without mistaking multiline string contents
// or array values for table headers. Parsing still supplies semantic validation.
function statements(text) {
  const rows = [];
  let start = 0,
    quote = null,
    triple = false,
    depth = 0,
    comment = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (comment) {
      if (char !== '\n') continue;
      comment = false;
    } else if (quote) {
      if (quote === '"' && char === '\\') {
        i++;
        continue;
      }
      if (char === quote) {
        if (!triple) quote = null;
        else if (text.slice(i, i + 3) === quote.repeat(3)) {
          // TOML permits four/five closing quotes, with the excess in the value.
          let end = i + 3;
          while (end < i + 5 && text[end] === quote) end++;
          i = end - 1;
          quote = null;
          triple = false;
        }
      }
      continue;
    } else if (char === '#') {
      comment = true;
      continue;
    } else if (char === '"' || char === "'") {
      quote = char;
      triple = text.slice(i, i + 3) === char.repeat(3);
      if (triple) i += 2;
      continue;
    } else if (char === '[' || char === '{') depth++;
    else if (char === ']' || char === '}') depth--;
    if (char === '\n' && depth === 0) {
      rows.push({ start, end: i + 1, text: text.slice(start, i + 1) });
      start = i + 1;
    }
  }
  if (start < text.length) rows.push({ start, end: text.length, text: text.slice(start) });
  return rows;
}
function tablePath(header) {
  let value = parse(header),
    path = [];
  while (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (!keys.length) return path;
    if (keys.length !== 1) return null;
    path.push(keys[0]);
    value = value[keys[0]];
  }
  return null;
}
function trimEmptyParents(data, path) {
  // A removed implicit parent need not remain as an explicit empty table.
  for (let n = path.length - 1; n > 0; n--) {
    const parent = path.slice(0, n - 1).reduce((v, k) => v?.[k], data),
      key = path[n - 1];
    if (parent?.[key] && Object.keys(parent[key]).length === 0) delete parent[key];
  }
  return data;
}
export function removeTomlTable(text, path, expected) {
  const original = parse(text),
    selected = path.reduce((v, k) => v?.[k], original);
  check(canonical(selected) === canonical(expected), 'conflict', 'The owned TOML registration changed. It was not removed.');
  let inside = false,
    found = 0;
  const removals = [];
  const rows = statements(text);
  for (const row of rows) {
    const content = row.text.trimStart();
    if (content.startsWith('[')) {
      inside = canonical(tablePath(row.text)) === canonical(path);
      if (inside) found++;
    }
    if (inside && content.trim() && !content.startsWith('#')) removals.push(row);
  }
  check(found === 1, 'conflict', 'The owned TOML table cannot be located safely. It was not removed.');
  const begin = rows.indexOf(removals[0]) - 1,
    end = rows.indexOf(removals.at(-1)) + 1;
  if (rows[begin]?.text.trim() === '# Hurry Up managed MCP server' && rows[end]?.text.trim() === '# End Hurry Up managed MCP server') {
    removals.unshift(rows[begin]);
    if (rows[begin - 1]?.text === '\n') removals.unshift(rows[begin - 1]);
    removals.push(rows[end]);
  }
  let after = text;
  for (const row of removals.reverse()) after = after.slice(0, row.start) + after.slice(row.end);
  const wanted = structuredClone(original),
    parent = path.slice(0, -1).reduce((v, k) => v[k], wanted);
  delete parent[path.at(-1)];
  check(
    canonical(trimEmptyParents(parse(after), path)) === canonical(trimEmptyParents(wanted, path)),
    'conflict',
    'Removing the TOML registration would change unrelated settings.'
  );
  return after;
}
