import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { processIdentity, launch } from '../bench/process.mjs';

// CI (slow runners): a short-lived child had already exited, unreaped, when the spawn handler read its identity, so launch()
// refused it ("Cannot establish process identity") and lost its real exit code. An unreaped child of ours still has one.
const python = process.platform === 'win32' ? null : 'python3';
test(
  'an exited, unreaped process has an identity only when its spawner asks for one',
  { skip: !python && 'zombie processes are a POSIX notion' },
  async t => {
    const parent = spawn(
      python,
      ['-c', 'import os,sys,time\npid=os.fork()\nif pid==0: os._exit(0)\nprint(pid,flush=True)\ntime.sleep(3)'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    t.after(() => parent.kill());
    const zombie = Number(await new Promise(resolve => parent.stdout.once('data', d => resolve(String(d).trim()))));
    await new Promise(r => setTimeout(r, 300));
    assert.equal(processIdentity(zombie), null, 'not alive');
    assert.equal(typeof processIdentity(zombie, { allowExited: true }), 'string', 'but identifiable by its spawner');
    assert.equal(processIdentity(process.pid, { allowExited: true }), processIdentity(process.pid), 'a running process has one identity');
  }
);

test('short-lived children launch and report their own exit code', async () => {
  const results = await Promise.all(
    Array.from(
      { length: 12 },
      (_, i) => launch(process.execPath, ['-e', `process.stderr.write('child ${i}');process.exit(${i % 3})`], { wallMs: 20000 }).result
    )
  );
  assert.deepEqual(
    results.map(r => r.code),
    Array.from({ length: 12 }, (_, i) => i % 3)
  );
  assert.ok(results.every((r, i) => r.stderr === `child ${i}`));
});

// Windows CI: Get-Process, Get-CimInstance and ConvertTo-Json autoload PowerShell modules, which on a fresh runner outlasted the
// timeouts, so identity and descendant checks failed. The bench reads both through .NET/WMI type accelerators only.
test("the bench's Windows process checks use no autoloading cmdlets", async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../bench/process.mjs', import.meta.url), 'utf8')
    .split('\n')
    .filter(line => !/^\s*\/\//.test(line))
    .join('\n');
  for (const cmdlet of ['Get-Process', 'Get-CimInstance', 'ConvertTo-Json', 'Select-Object', 'New-Object'])
    assert.ok(!source.includes(cmdlet), cmdlet);
  assert.match(source, /\[System\.Diagnostics\.Process\]::GetProcessById/);
  assert.match(source, /\[wmisearcher\]/);
});
