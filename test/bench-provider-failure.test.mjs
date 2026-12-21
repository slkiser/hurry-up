import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureHost } from '../bench/hosts.mjs';
import { environment } from '../bench/workspace.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { gateway } from '../bench/gateway.mjs';
import { launch, descendantsOutlive } from '../bench/process.mjs';
import { profile } from './bench-helpers.mjs';
import { pinnedCLI } from './pinned-cli.mjs';
import { NPM_CLIS } from './acceptance/install-bench-clis.mjs';

// A provider can accept a stream, then fail it. Allow time for processes the CLI started to exit.
test('helpers that finish shutting down just after the CLI exits are not a bench intervention; ones that stay are', async () => {
  let t = 0;
  const now = () => t,
    wait = async ms => {
      t += ms;
    };
  const record = { members: [{ pid: 1 }, { pid: 2 }] };
  const exitsAt = { 1: 200, 2: 900 };
  assert.equal(await descendantsOutlive(record, { isAlive: m => t < exitsAt[m.pid], now, wait }), false, 'gone within the grace');
  t = 0;
  assert.equal(await descendantsOutlive(record, { isAlive: m => m.pid === 2, now, wait }), true, 'still running after it');
  assert.equal(t >= 3000, true);
  assert.equal(await descendantsOutlive({}, { isAlive: () => true }), false, 'no descendants');
});

// A checkout may keep a newer exact pin alongside an older default copy.
for (const copy of ['codex', 'codex-0.147.0']) {
  const version = NPM_CLIS[copy].version;
  const executable = [...new Set([copy, `codex-${version}`])]
    .map(dir => pinnedCLI(dir, 'node_modules/@openai/codex/bin/codex.js'))
    .find(file => {
      if (!fs.existsSync(file)) return false;
      const pkg = path.join(path.dirname(file), '..', 'package.json');
      return fs.existsSync(pkg) && JSON.parse(fs.readFileSync(pkg, 'utf8')).version === version;
    });
  test(
    `real Codex ${version} exits on a failed provider stream; the gateway names the failure and its helpers exit by themselves`,
    { skip: !executable && `Codex ${version} is not installed under .bench-local` },
    async t => {
      const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench-provider-failure-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const workspace = path.join(root, 'ws');
      fs.mkdirSync(workspace);
      const fake = await fakeProvider({ protocol: 'responses', script: [{ failStream: true, text: 'unused' }, { text: 'Done.' }] });
      t.after(() => fake.close());
      const p = profile(root),
        route = {
          ...p.routes.approved,
          protocol: 'responses',
          baseURL: fake.baseURL,
          model: 'fixture-model',
          resolvedModel: 'fixture-model'
        };
      const gate = await gateway({ nativeHost: 'codex', route, secret: 'loopback-only', limits: p.limits });
      t.after(() => gate.close());
      const env = environment(root);
      const r = configureHost('codex', { env, workspace, route, gateway: gate, limits: p.limits, cli: { version, features: {} } });
      const result = await launch(process.execPath, [executable, ...r.args], { cwd: workspace, env, input: 'Say hi.', wallMs: 60000 })
        .result;
      assert.equal(result.code, 1, 'no stream retries are configured: Codex fails the turn');
      assert.match(result.stdout, /"type":"turn.failed"/);
      assert.equal(fake.requests.length, 1);
      assert.deepEqual(
        gate.observed.filter(e => e.kind === 'provider-stream-error').map(e => [e.failureType, e.code]),
        [['response.failed', 'server_error']]
      );
      assert.deepEqual(
        gate.observed.filter(e => e.kind === 'response').map(e => e.completed),
        [false]
      );
      assert.equal(await descendantsOutlive(result.process), false, 'its helpers exit on their own');
    }
  );
}
