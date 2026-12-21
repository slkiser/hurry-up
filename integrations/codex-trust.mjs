import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { hash } from '../src/value.mjs';
import { read, sharedFilePath } from '../src/store.mjs';
import { hookEdits, quote } from './registration.mjs';
import { bootstrapSource, generation } from './codex-generation.mjs';

const require = createRequire(import.meta.url);
const parser = () => require(existsSync(new URL('./smol-toml.cjs', import.meta.url)) ? './smol-toml.cjs' : 'smol-toml');
export const approvalCommand = (home, executable) =>
  `CODEX_HOME=${quote(home)} ${executable && executable !== 'codex' ? quote(executable) : 'codex'}`;

// Only the interpreter comes from the receipt. Reconstruct all commands and
// compare the entire registration before trusting any approval.
export function recordedNode(host, edits, executable = true) {
  try {
    const handler =
      host === 'antigravity'
        ? edits.find(e => e.path?.[0] === 'hurry-up').value.PreInvocation[0]
        : edits.find(e => e.path?.[1] === 'UserPromptSubmit').value.hooks[0];
    const node =
      process.platform === 'win32'
        ? /^"([^"]+)" /.exec(handler.commandWindows ?? handler.command)?.[1]
        : /^'((?:[^']|'\\'')*)' /.exec(handler.command)?.[1].replaceAll("'\\''", "'");
    if (!node || !isAbsolute(node)) return null;
    if (executable) {
      if (!statSync(node).isFile()) return null;
      accessSync(node, constants.X_OK);
    }
    return node;
  } catch {
    return null;
  }
}
export function registeredHooks(receipt, directory) {
  const node = recordedNode(receipt.host, receipt.edits, false);
  if (!node) return null;
  const expected = hookEdits(
    receipt.host,
    receipt.root,
    receipt.payload,
    join(directory, 'installation.json'),
    node,
    Boolean(receipt.bootstrapHash)
  );
  for (const edit of expected) {
    const matching = receipt.edits.filter(e => e.file === edit.file && hash(e.path) === hash(edit.path));
    if (matching.length !== 1 || hash(matching[0]) !== hash(edit)) return null;
  }
  return expected;
}

export function validGeneration(directory, receipt, config) {
  if (!receipt.bootstrapHash) return !existsSync(join(directory, 'current.json'));
  try {
    if (hash(bootstrapSource()) !== receipt.bootstrapHash) return false;
    const current = generation(directory);
    return (
      hash(current.install) === hash(config) &&
      current.receipt.payloadHash === receipt.payloadHash &&
      current.receipt.root === receipt.root &&
      current.receipt.bootstrapHash === receipt.bootstrapHash &&
      hash(current.receipt.payloadFiles) === hash(receipt.payloadFiles) &&
      hash(registeredHooks(receipt, directory)) === hash(registeredHooks(current.receipt, directory))
    );
  } catch {
    return false;
  }
}

// hooks/list hashes the normalized declaration and addresses each handler by
// runtime home, snake_case event, zero-based group index and handler index.
export function codexTrust({ home, executable, project, cwd, hooks, loaded = false }) {
  let approved = 0;
  const result = state => ({
    home,
    executable: executable || 'codex',
    state,
    approved,
    total: 7,
    command: approvalCommand(home, executable)
  });
  try {
    if (!hooks || hooks.length !== 7) return result('changed registration');
    const file = hooks[0].file,
      registration = project ? file : join(home, 'hooks.json');
    if (sharedFilePath(registration) !== sharedFilePath(file)) return result('changed registration');
    const settings = JSON.parse(read(file));
    const config = root => parser().parse(read(sharedFilePath(join(root, 'config.toml'))) ?? '');
    const global = config(home);
    let disabled = settings?.disableAllHooks === true;
    const checkout = cwd && isAbsolute(cwd) && join(cwd, '.codex');
    if (checkout && JSON.parse(read(sharedFilePath(join(checkout, 'hooks.json'))))?.disableAllHooks === true) disabled = true;
    for (const c of [global, ...(checkout ? [config(checkout)] : [])]) {
      if (c.disableAllHooks === true) disabled = true;
      if ([c.features?.hooks, c.features?.codex_hooks].some(flag => flag !== undefined && flag !== true)) disabled = true;
    }
    for (const edit of hooks) {
      const event = edit.path[1],
        groups = settings?.hooks?.[event];
      if (!Array.isArray(groups) || groups.filter(g => hash(g) === hash(edit.value)).length !== 1) return result('changed registration');
      const index = groups.findIndex(g => hash(g) === hash(edit.value));
      const label = event.replace(/[A-Z]/g, (ch, i) => (i ? '_' : '') + ch.toLowerCase());
      const state = global.hooks?.state?.[registration + ':' + label + ':' + index + ':0'];
      const handler = edit.value.hooks[0];
      const command = process.platform === 'win32' ? handler.commandWindows : handler.command;
      const timeout = event === 'SessionEnd' ? 3 : handler.timeout;
      if (state?.enabled === false) disabled = true;
      else if (
        state?.trusted_hash ===
        'sha256:' + hash({ event_name: label, hooks: [{ type: 'command', command, timeout, async: false }] })
      )
        approved++;
    }
    return result(
      disabled ? 'disabled' : approved < 7 ? `approval required (${approved}/7)` : loaded ? 'approved' : 'approved (awaiting first use)'
    );
  } catch {
    return result('cannot verify');
  }
}
