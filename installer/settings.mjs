import { parseTree, getNodeValue, findNodeAtLocation, modify, applyEdits } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { check, canonical } from '../src/value.mjs';
import { removeTomlTable } from './toml.mjs';

function jsonTree(text) {
  const errors = [],
    tree = parseTree(text || '{}', errors, { allowTrailingComma: true });
  check(!errors.length && tree?.type === 'object', 'settings', 'The host JSON configuration is invalid. Repair it before installation.');
  const inspect = node => {
    if (node.type === 'object') {
      const names = node.children.map(p => p.children[0].value);
      check(new Set(names).size === names.length, 'settings', 'Duplicate JSON configuration keys are ambiguous.');
    }
    for (const child of node.children ?? []) inspect(child);
  };
  inspect(tree);
  return tree;
}
export function select(text, edit) {
  if (edit.kind === 'file') return text;
  if (edit.kind === 'json') {
    const n = findNodeAtLocation(jsonTree(text ?? '{}'), edit.path);
    return n ? getNodeValue(n) : undefined;
  }
  if (edit.kind === 'json-array') {
    const n = findNodeAtLocation(jsonTree(text ?? '{}'), edit.path),
      a = n ? getNodeValue(n) : [];
    check(Array.isArray(a), 'settings', 'The host hook setting must be an array.');
    return a.filter(x => canonical(x) === canonical(edit.value));
  }
  if (edit.kind === 'toml') {
    let data;
    try {
      data = parseToml(text ?? '');
    } catch {
      check(false, 'settings', 'The host TOML configuration is invalid.');
    }
    return edit.path.reduce((x, key) => x?.[key], data);
  }
  check(false, 'settings', 'Unknown registration format.');
}
export function matches(text, edit) {
  const selected = select(text, edit);
  return edit.kind.endsWith('-array')
    ? selected.length === 1
    : canonical(selected) === canonical(edit.kind === 'file' ? edit.content : edit.value);
}
export function change(text, edit, remove = false) {
  if (edit.kind === 'file') {
    check(
      remove ? text === edit.content : text === null,
      'conflict',
      'An owned file already exists or was changed. Hurry Up will not replace it.'
    );
    return remove ? null : edit.content;
  }
  const selected = select(text, edit);
  if (remove) check(matches(text, edit), 'conflict', 'An owned registration was changed. Hurry Up will not remove it.');
  else
    check(
      edit.kind.endsWith('-array') ? selected.length === 0 : selected === undefined,
      'conflict',
      'A matching registration already exists. Hurry Up will not adopt it.'
    );
  if (edit.kind.startsWith('json')) {
    const source = text ?? edit.initial ?? '{}\n',
      tree = jsonTree(source);
    let path = edit.path,
      value = remove ? undefined : edit.value;
    if (edit.kind === 'json-array') {
      const node = findNodeAtLocation(tree, path),
        array = node ? getNodeValue(node) : [];
      if (remove) path = [...path, array.findIndex(x => canonical(x) === canonical(edit.value))];
      else if (node) path = [...path, -1];
      else value = [edit.value];
    }
    return applyEdits(
      source,
      modify(source, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: source.includes('\r\n') ? '\r\n' : '\n' } })
    );
  }
  if (edit.kind === 'toml') return remove ? removeTomlTable(text, edit.path, edit.value) : (text ?? '') + edit.block;
}

// JSON hook approval keys contain the array index. Replace the single matching
// element at its original location and leave all other bytes alone.
export function replace(text, previous, desired) {
  check(matches(text, previous), 'conflict', 'An owned registration changed before replacement.');
  if (matches(text, desired)) {
    check(canonical(previous.value) === canonical(desired.value), 'conflict', 'The replacement registration already exists.');
    return text;
  }
  if (desired.kind === 'json-array') {
    const array = findNodeAtLocation(jsonTree(text), previous.path);
    const item = array.children.find(n => canonical(getNodeValue(n)) === canonical(previous.value));
    return text.slice(0, item.offset) + JSON.stringify(desired.value) + text.slice(item.offset + item.length);
  }
  return change(change(text, previous, true), desired);
}
