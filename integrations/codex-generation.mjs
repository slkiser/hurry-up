// This module is copied verbatim as codex-hook.mjs. Only built-ins may load
// before the complete immutable payload and its configuration are verified.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const digest = text => createHash('sha256').update(text).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function requireValid(ok) {
  if (!ok) throw new Error('Invalid Hurry Up hook generation.');
}
function owned(path, directory = false) {
  const stat = lstatSync(path);
  requireValid(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024 * 1024);
  if (process.platform !== 'win32') requireValid(stat.uid === process.getuid() && !(stat.mode & 0o022));
  return path;
}
const contents = file => readFileSync(owned(file), 'utf8');
export const bootstrapSource = () => readFileSync(import.meta.filename, 'utf8');

// The ordered manifest is part of the digest. Walk the actual tree too, so an
// extra module, package.json, linked directory or omitted file cannot be loaded.
export function verifyPayload(payload, files, expected) {
  requireValid(hex(expected) && basename(payload) === expected && Array.isArray(files));
  const seen = new Set();
  function walk(folder) {
    for (const item of readdirSync(owned(join(payload, folder), true), { withFileTypes: true })) {
      const name = join(folder, item.name);
      if (item.isDirectory()) walk(name);
      else {
        requireValid(item.isFile());
        seen.add(name);
      }
    }
  }
  owned(dirname(payload), true);
  walk('');
  requireValid(seen.has(join('integrations', 'entry.mjs')));
  const entries = files.map(file => {
    requireValid(seen.delete(file.name));
    const content = contents(join(payload, file.name));
    requireValid(digest(content) === file.hash);
    return { content, name: file.name };
  });
  requireValid(!seen.size && digest(JSON.stringify(entries)) === expected);
}
export function generation(directory, pointer = JSON.parse(contents(join(directory, 'current.json')))) {
  const id = basename(directory),
    base = dirname(directory),
    state = dirname(base);
  requireValid(/^[a-f0-9]{24}$/.test(id) && basename(base) === 'installations');
  for (const path of [state, base, directory, join(directory, 'generations')]) owned(path, true);
  requireValid(pointer?.version === 1 && pointer.id === id && hex(pointer.generation) && hex(pointer.payloadHash));
  const folder = owned(join(directory, 'generations', pointer.generation), true);
  const manifestText = contents(join(folder, 'manifest.json'));
  requireValid(digest(manifestText) === pointer.generation);
  const manifest = JSON.parse(manifestText);
  const configFile = join(folder, 'installation.json');
  const config = contents(configFile),
    receiptText = contents(join(folder, 'receipt.json'));
  requireValid(
    manifest.id === id && manifest.version === 1 && manifest.config === digest(config) && manifest.receipt === digest(receiptText)
  );
  const install = JSON.parse(config),
    receipt = JSON.parse(receiptText);
  const payload = join(state, 'payloads', pointer.payloadHash);
  requireValid(
    install.version === 1 &&
      install.installationId === id &&
      install.directory === directory &&
      install.host === 'codex' &&
      install.runtimeDirectory === join(directory, 'runtime') &&
      install.payloadHash === pointer.payloadHash &&
      receipt.version === 1 &&
      receipt.host === install.host &&
      receipt.id === id &&
      receipt.scope === install.scope &&
      receipt.project === (install.projectDir ?? null) &&
      digest(JSON.stringify({ host: receipt.host, project: receipt.project, root: receipt.root, scope: receipt.scope })).slice(0, 24) ===
        id &&
      receipt.payloadHash === pointer.payloadHash &&
      receipt.payload === payload &&
      receipt.installationConfigHash === manifest.config &&
      receipt.bootstrapHash === digest(contents(join(directory, 'codex-hook.mjs')))
  );
  verifyPayload(payload, receipt.payloadFiles, pointer.payloadHash);
  return { configFile, receipt, install, entry: join(payload, 'integrations', 'entry.mjs') };
}

if (basename(import.meta.filename) === 'codex-hook.mjs') {
  try {
    const { configFile, entry, receipt } = generation(import.meta.dirname);
    const url = pathToFileURL(entry);
    url.searchParams.set('configHash', receipt.installationConfigHash);
    process.argv = [process.execPath, entry, configFile];
    await import(url.href);
  } catch {
    process.stderr.write('HURRYUP: Cannot verify the installed Codex hook. Run hurry-up status and repair the installation.\n');
    process.exitCode = 2;
  }
}
