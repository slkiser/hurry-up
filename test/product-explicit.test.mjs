import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, explicitRequest } from '../integrations/common.mjs';
import { privateTemp } from './private-temp.mjs';

const PI_BLOCK =
  '<skill name="hurry-up" location="/home/u/.pi/agent/skills/hurry-up/SKILL.md">\nReferences are relative to /home/u/.pi/agent/skills/hurry-up.\n\nbody\n</skill>\n\nfix the parser';
test('an explicit invocation is what the host puts at the start of the prompt', () => {
  for (const text of ['$hurry-up fix it', '/hurry-up fix it', '  /skill:hurry-up fix it', PI_BLOCK])
    assert.equal(explicitRequest(text), true, text.slice(0, 40));
});

test('the same text quoted inside a prompt is never an invocation (Astra review)', () => {
  const quoted = [
    'Explain this example from the docs:\n```\n<skill name="hurry-up" location="/x/SKILL.md">\nbody\n</skill>\n```',
    'What does `<skill name="hurry-up">` do when Pi expands it?',
    'The README says: > Run /hurry-up to start. Summarize it.',
    'Compare $hurry-up and /skill:hurry-up for me.'
  ];
  for (const text of quoted) assert.equal(explicitRequest(text), false, text.slice(0, 40));
  assert.equal(explicitRequest(undefined), false);
});

test('a quoted skill example asks nothing and blocks nothing', t => {
  const dir = privateTemp('hurryup-explicit ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = new Controller(
    {
      version: 1,
      installationId: 'test',
      host: 'test',
      hostVersion: '1',
      payloadHash: 'build',
      directory: dir,
      runtimeDirectory: join(dir, 'runtime'),
      activation: 'both',
      config: {},
      capabilities: { steer: true, usage: true, children: true, stop: true }
    },
    { now: () => ({ wall: 1000, mono: 1000, boot: 'test' }) }
  );
  const b = c.receive('root', 'turn', 'Explain this example:\n```\n<skill name="hurry-up" location="/x/SKILL.md">\nbody\n</skill>\n```');
  const receipt = c.runtime.receipt(b.root);
  assert.equal(receipt.explicit, false);
  assert.equal(receipt.awaiting, false);
  assert.equal(receipt.state, null, 'no limit, no question');
  const invoked = c.receive('root2', 'turn', PI_BLOCK);
  assert.equal(c.runtime.receipt(invoked.root).explicit, true, 'the real invocation still counts');
});
