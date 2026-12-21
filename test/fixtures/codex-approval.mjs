import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from '../../src/value.mjs';

// Model the approvals from Codex app-server hooks/list in a fresh fixture home, without running the hooks.
export function trustCodexHooks(home, file = join(home, 'hooks.json')) {
  const hooks = JSON.parse(readFileSync(file, 'utf8')).hooks;
  const config = join(home, 'config.toml');
  const lines = ['[features]', 'codex_hooks = true'];
  for (const [name, [group]] of Object.entries(hooks)) {
    const event_name = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    const [handler] = group.hooks;
    const command = process.platform === 'win32' ? handler.commandWindows : handler.command;
    const digest = hash({ event_name, hooks: [{ type: 'command', command, timeout: name === 'SessionEnd' ? 3 : 10, async: false }] });
    lines.push('[hooks.state.' + JSON.stringify(file + ':' + event_name + ':0:0') + ']', 'trusted_hash = "sha256:' + digest + '"');
  }
  writeFileSync(config, lines.join('\n') + '\n');
  return config;
}
