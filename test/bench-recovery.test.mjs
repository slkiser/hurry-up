import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkspace, recordPreparedLinks, cleanupWorkspace } from '../bench/workspace.mjs';
import { temporary } from './bench-helpers.mjs';

for (const variant of ['same-target-replacement', 'regular-file-replacement', 'legacy-target-only']) {
  test(`bench recovery refuses ${variant} without following the target`, async t => {
    const root = temporary(t),
      cell = createWorkspace(root, 'recovery-' + variant);
    t.after(() => fs.rmSync(cell.root, { recursive: true, force: true }));
    const outside = path.join(root, 'outside'),
      link = path.join(cell.root, 'prepared');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep'), 'untouched');
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outside, link, type);
    recordPreparedLinks(cell);
    assert.ok(cell.journal.linkIdentities[link]);
    if (variant === 'legacy-target-only') {
      delete cell.journal.linkIdentities;
      cell.save();
    } else {
      fs.renameSync(link, path.join(cell.root, 'original-link'));
      if (variant === 'same-target-replacement') fs.symlinkSync(outside, link, type);
      else fs.writeFileSync(link, 'replacement');
    }
    await assert.rejects(cleanupWorkspace(cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
    if (variant !== 'regular-file-replacement') assert.throws(() => recordPreparedLinks(cell), { code: 'WORKSPACE_LINK' });
    assert.ok(fs.existsSync(cell.root));
    assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'untouched');
  });
}

test('bench records link identity once and removes only unchanged link entries', async t => {
  const root = temporary(t),
    cell = createWorkspace(root, 'recovery-unchanged');
  t.after(() => fs.rmSync(cell.root, { recursive: true, force: true }));
  const target = path.join(root, 'never-followed'),
    link = path.join(cell.root, 'broken-link');
  // A dangling POSIX link remains removable: target existence is not authority.
  if (process.platform === 'win32') fs.mkdirSync(target);
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  recordPreparedLinks(cell);
  const first = structuredClone(cell.journal.linkIdentities);
  recordPreparedLinks(cell);
  assert.deepEqual(cell.journal.linkIdentities, first);
  assert.equal((await cleanupWorkspace(cell.recordPath, { forceCurrent: true })).removed, true);
  assert.equal(fs.existsSync(target), process.platform === 'win32');
});
