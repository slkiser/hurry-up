import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, stringify } from 'smol-toml';
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { change, matches } from '../installer/settings.mjs';
import { install, status, uninstall } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { privateTemp } from './private-temp.mjs';

const edit = {
  kind: 'toml',
  path: ['mcp_servers', 'hurryup'],
  value: { command: 'node', args: ['entry.mjs', 'config.json'] },
  block:
    '\n# Hurry Up managed MCP server\n[mcp_servers.hurryup]\ncommand = "node"\nargs = ["entry.mjs","config.json"]\n# End Hurry Up managed MCP server\n'
};

test('TOML semantic ownership survives native MCP rewrite, moved comments and changed formatting', () => {
  // Codex mcp add rebuilds mcp_servers and can move our trailing comment.
  const text =
    '# keep user comment\nmodel = "fixture"\n\n[mcp_servers.hurryup]\ncommand = "node"\nargs = [\n  "entry.mjs",\n  "config.json",\n]\n\n[mcp_servers.other]\ncommand = "other"\n# End Hurry Up managed MCP server\n';
  assert.equal(matches(text, edit), true);
  assert.equal(text.includes(edit.block), false);
  const output = change(text, edit, true);
  assert.deepEqual(parse(output), parse('model = "fixture"\n[mcp_servers.other]\ncommand = "other"\n'));
  assert.ok(output.startsWith('# keep user comment\nmodel = "fixture"\n'));
  assert.ok(output.endsWith('[mcp_servers.other]\ncommand = "other"\n# End Hurry Up managed MCP server\n'));
});

test('TOML quoted headers, CRLF and multiline strings do not confuse owned-table removal', () => {
  const before = 'description = """\n[mcp_servers.hurryup]\ncommand = "not ours"\n"""\r\n# unrelated\r\n';
  const ours = '["mcp_servers".\'hurryup\'] # exact owned table\r\ncommand = "node"\r\nargs = ["entry.mjs", "config.json"]\r\n';
  const after = '\r\n[mcp_servers.other]\r\nargs = [\n  "[mcp_servers.hurryup]",\n  "a\\"b",\n]\r\n';
  assert.equal(change(before + ours + after, edit, true), before + after);
});

test('TOML changed owned semantics, added child tables and unlocatable inline tables remain conflicts', () => {
  for (const text of [
    '[mcp_servers.hurryup]\ncommand = "different"\nargs = ["entry.mjs", "config.json"]\n',
    edit.block + '[mcp_servers.hurryup.env]\nEXTRA = "keep"\n',
    'mcp_servers = { hurryup = { command = "node", args = ["entry.mjs", "config.json"] } }\n'
  ])
    assert.throws(() => change(text, edit, true), /changed|safely/);
});

test('TOML block-looking text in an unrelated multiline string is never removed', () => {
  const before = `note = '''${edit.block}'''\n`;
  const actual = '[mcp_servers.hurryup]\ncommand = "node"\nargs = [ "entry.mjs", "config.json" ]\n';
  assert.equal(change(before + actual, edit, true), before);
});

test('installer removes reformatted Codex registration while preserving unrelated settings and receipt recovery', t => {
  const dir = privateTemp('hurryup-toml-lifecycle-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, HURRYUP_HOME: join(dir, 'state'), CODEX_HOME: join(dir, 'codex') };
  const options = { mcp: true, host: 'codex', scope: 'global', project: dir, activation: 'both', mode: 'finish', runtimeConfig: {} };
  const deps = {
    env,
    discovery: () => ({ host: 'codex', version: '0.147.0', available: true, checked: true, contract: contract('codex') })
  };
  const installed = install(options, deps),
    file = installed.paths.find(p => p.endsWith('config.toml'));
  const data = parse(readFileSync(file, 'utf8'));
  data.mcp_servers.other = { command: 'unrelated' };
  writeFileSync(file, '# keep this unrelated comment\n' + stringify(data));
  assert.equal(status(options, deps).registered, true);
  assert.throws(
    () =>
      uninstall(options, {
        ...deps,
        checkpoint: stage => {
          if (stage === 'write:1') throw new Error('interrupted');
        }
      }),
    /interrupted/
  );
  assert.equal(uninstall(options, deps).registered, false);
  assert.deepEqual(parse(readFileSync(file, 'utf8')), parse('[mcp_servers.other]\ncommand = "unrelated"\n'));
  assert.match(readFileSync(file, 'utf8'), /keep this unrelated comment/);
  assert.equal(status(options, deps).recoveryRequired, false);
});

test('intact managed MCP markers are removed on every cycle, including after unrelated TOML', () => {
  for (const before of ['', 'model = "keep"\n', '# keep\n\n']) {
    let text = before;
    for (let count = 0; count < 3; count++) {
      text = change(change(text, edit), edit, true);
      assert.equal(text, before);
    }
  }
});
