// The launcher has one file identity for every profile, even when they upgrade independently.
// Resolve the immutable module at invocation time so uninstalling the original owner needs no
// rewrite. A receipt may supply only a payload digest, never an arbitrary import path.
export function sessionLauncher(state) {
  return `import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const state = ${JSON.stringify(state)};
function modulePath() {
  const base = join(state, 'installations');
  for (const id of readdirSync(base)) {
    if (!/^[a-f0-9]{24}$/.test(id)) continue;
    try {
      const receipt = JSON.parse(readFileSync(join(base, id, 'receipt.json'), 'utf8'));
      if (receipt.id !== id || !/^[a-f0-9]{64}$/.test(receipt.payloadHash)) continue;
      if (![...receipt.edits, ...receipt.shared].some(e => e.launcher)) continue;
      const file = join(state, 'payloads', receipt.payloadHash, 'integrations', 'session-command.mjs');
      if (existsSync(file)) return pathToFileURL(file);
    } catch {
      // Another installation may be incomplete or have been removed.
    }
  }
  throw new Error('No installed Hurry Up session launcher found.');
}
try {
  const { commandArgs, takeCommand } = await import(modulePath());
  const { argv, grant } = commandArgs(process.argv.slice(2));
  console.log(takeCommand(argv, grant));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`;
}
