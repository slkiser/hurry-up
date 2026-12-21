import test from 'node:test';
import assert from 'node:assert/strict';
import { independentCost, preparePrices } from '../bench/pricing.mjs';
import { hash } from '../bench/util.mjs';
import { profile, temporary } from './bench-helpers.mjs';

function estimate(usage, cost, protocol = 'chat-completions') {
  return independentCost([{ kind: 'usage', requestId: 1, final: true, usage }], [{ requestId: 1, protocol }], cost);
}

test('bench estimate rounds each nonzero category and request upward to nanodollars', () => {
  const usage = { prompt_tokens: 1, completion_tokens: 1 };
  assert.equal(estimate(usage, { input: 0.0001, output: 0.0001 }), '0.000000002');
  const requests = [1, 2].map(requestId => ({ requestId, protocol: 'chat-completions' }));
  const events = requests.map(r => ({ ...r, kind: 'usage', final: true, usage }));
  assert.equal(independentCost(events, requests, { input: 0.0001, output: 0.0001 }), '0.000000004');
});

test('bench estimate separates overlapping cache, reasoning and audio tokens', () => {
  assert.equal(
    estimate(
      {
        prompt_tokens: 10,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 2, audio_tokens: 3 },
        completion_tokens_details: { reasoning_tokens: 4, audio_tokens: 2 }
      },
      { input: 1, output: 2, cache_read: 0.5, input_audio: 3, output_audio: 4 }
    ),
    '0.000039000'
  );
  assert.equal(
    estimate({ prompt_tokens: 1, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 2 } }, { input: 1, output: 2 }),
    null
  );
  assert.equal(
    estimate({ prompt_tokens: 1, completion_tokens: 1, completion_tokens_details: { audio_tokens: 1 } }, { input: 1, output: 2 }),
    null
  );
});

test('bench estimate uses the context tier without losing base rates', () => {
  const cost = { input: 1, output: 2, context_over_200k: { input: 3 } };
  assert.equal(estimate({ prompt_tokens: 200000, completion_tokens: 1 }, cost), '0.200002000');
  assert.equal(estimate({ prompt_tokens: 200001, completion_tokens: 1 }, cost), '0.600005000');
});

test('bench estimate refuses unsupported billable usage rather than declaring it free', () => {
  for (const extra of [
    { server_tool_use: { web_search_requests: 1 } },
    { speed: 'fast' },
    { iterations: [{}] },
    { cache_creation: { ephemeral_1h_input_tokens: 1 } }
  ]) {
    assert.equal(estimate({ input_tokens: 1, output_tokens: 1, ...extra }, { input: 1, output: 2 }, 'messages'), null);
  }
});

test('bench public price preparation retains canonical catalog provenance', async t => {
  const p = profile(temporary(t)),
    identity = p.routes.approved.modelsDev;
  const catalog = { [identity.provider]: { models: { [identity.model]: { cost: { input: 1, output: 2 } } } } };
  const raw = JSON.stringify(catalog, null, 2);
  const receipt = await preparePrices(p, {
    allowDownloads: true,
    fetchImpl: async url => {
      assert.equal(url, 'https://models.dev/api.json');
      return new Response(raw);
    }
  });
  assert.equal(receipt.catalogHash, hash(catalog));
  assert.equal(receipt.downloadHash, hash(Buffer.from(raw)));
  assert.equal(receipt.routes.approved.catalogHash, hash(catalog));
});
