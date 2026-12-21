import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller, textSize } from '../integrations/common.mjs';
import { createPlugin } from '../integrations/opencode.mjs';
import { total } from '../src/pricing.mjs';
import { capturePi, deterministicFixture, fakeTool } from './product-harness.mjs';

// Offline adapter fixtures: retained pricing, no network, no inference.
const prompt = 'HURRY UP $5';
const decision = {
  kind: 'budget',
  limits: { cost: '5000000000' },
  evidence: [{ text: '$5', dimension: 'cost' }],
  task: { outcome: 'fix bug', mayOmit: 'extras', verification: 'test fix', partialResult: 'report progress' }
};
function fixture(t, host) {
  const f = deterministicFixture(t, host, 'approximate', { mode: 'finish', cost: { input: 2, output: 8 } });
  return { ...f, records: f.rows, observer: () => new Controller(f.config, f.options) };
}
const estimates = (c, root) => Object.values(c.runtime.read(root).ledger).filter(e => e.observation.basis === 'approximate');

test('Pi aborted response is estimated from partial host counts and the visible context text', async t => {
  const f = fixture(t, 'pi'),
    { c, tools, handlers, context } = capturePi(t, f);
  handlers.input({ text: prompt, source: 'interactive' }, context);
  await handlers.before_agent_start({ prompt }, context);
  const b = c.require('root');
  await tools.hurryup_control.execute('control', { binding: c.runtime.receipt(b.root).binding, decision }, null, null, context);
  const visible = [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(4001) }] }];
  await handlers.context({ messages: visible }, context);
  await handlers.before_provider_request({}, context);
  await handlers.message_end(
    {
      message: {
        role: 'assistant',
        stopReason: 'aborted',
        provider: 'fixture',
        model: 'model',
        content: [{ type: 'text', text: 'partial answer' }],
        usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0 }
      }
    },
    context
  );
  const [estimate] = estimates(c, b.root);
  assert.equal(estimate.observation.source, 'size-proxy');
  assert.equal(estimate.observation.tokens.input, Math.ceil(textSize(visible) / 4));
  assert.equal(estimate.observation.tokens.output, 4);
  assert.equal(estimate.observation.final, true);
  assert.equal(total(c.runtime.read(b.root).ledger, c.runtime.read(b.root).expected).approximate, true);
});

test('OpenCode errored response is estimated from partial counts and the transformed model input', async t => {
  const f = fixture(t, 'opencode');
  const client = {
    session: {
      get: async ({ path }) => ({ data: { id: path.id } }),
      messages: async () => ({ data: [] }),
      abort: async () => ({}),
      status: async () => ({ data: {} })
    }
  };
  const hooks = await createPlugin({ client }, f.config, fakeTool(), f.options);
  t.after(() => hooks.dispose());
  await hooks['chat.message'](
    { sessionID: 'root', model: { providerID: 'fixture', modelID: 'model' } },
    { message: { id: 'turn' }, parts: [{ type: 'text', text: prompt }] }
  );
  const c = f.observer(),
    b = c.require('root');
  await hooks.tool.hurryup_control.execute({ binding: c.runtime.receipt(b.root).binding, decision }, { sessionID: 'root' });
  await hooks['chat.params']({ sessionID: 'root', model: { providerID: 'fixture', id: 'model' } });
  await hooks.event({
    event: {
      type: 'message.updated',
      properties: {
        info: { role: 'assistant', id: 'a1', sessionID: 'root', parentID: 'turn', providerID: 'fixture', modelID: 'model', time: {} }
      }
    }
  });
  const transformed = {
    messages: [{ info: { role: 'user', id: 'turn', sessionID: 'root' }, parts: [{ type: 'text', text: 'z'.repeat(8000) }] }]
  };
  await hooks['experimental.chat.messages.transform']({}, transformed);
  await hooks.event({
    event: {
      type: 'message.updated',
      properties: {
        info: {
          role: 'assistant',
          id: 'a1',
          sessionID: 'root',
          parentID: 'turn',
          providerID: 'fixture',
          modelID: 'model',
          time: { completed: 2 },
          error: { name: 'APIError' },
          tokens: { input: 5, output: 7, reasoning: 0, cache: { read: 0, write: 0 } }
        }
      }
    }
  });
  const [estimate] = estimates(c, b.root);
  assert.equal(estimate.observation.id, 'a1');
  assert.equal(estimate.observation.source, 'size-proxy');
  assert.ok(estimate.observation.tokens.input >= 2000);
  assert.equal(estimate.observation.tokens.output, 7);
  assert.equal(total(c.runtime.read(b.root).ledger, c.runtime.read(b.root).expected).approximate, true);
});
