import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOSTS, topologiesFor } from '../../bench/profile.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function checkInventory({ env = process.env } = {}) {
  const result = spawnSync(process.execPath, [path.join(root, 'bench/native.mjs'), 'doctor', '--inventory', '--json'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true
  });
  assert.equal(result.error, undefined, 'Traffic-free inventory failed to execute.');
  assert.ok([0, 2].includes(result.status), `Inventory operational failure: exit ${result.status}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.version, 1);
  assert.equal(report.inference, false);
  assert.equal(report.networkProbes, false);
  assert.deepEqual(report.inventory.map(r => r.host).sort(), [...HOSTS].sort());
  assert.deepEqual(
    report.rows.map(r => `${r.host}/${r.topology}`).sort(),
    HOSTS.flatMap(h => topologiesFor(h).map(t => `${h}/${t}`)).sort()
  );
  assert.ok(
    report.rows.every(r => r.nativeVerified === false),
    'Inventory must not certify native behavior.'
  );
  if (result.status === 0)
    assert.ok(
      report.inventory.every(r => r.status === 'available'),
      'A successful availability result cannot conceal missing CLIs.'
    );
  return {
    version: 1,
    inventoryCommandExit: result.status,
    inference: false,
    nativeVerified: false,
    platform: report.platform,
    inventory: report.inventory.map(({ host, version, status }) => ({ host, version, status })),
    rows: report.rows.map(({ host, topology, status, nativeVerified }) => ({ host, topology, status, nativeVerified })),
    taskRuntimes: report.taskRuntimes
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(checkInventory(), null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
