import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, summarize } from '../bench/evidence.mjs';
import { HOSTS, topologiesFor } from '../bench/profile.mjs';

const session = { arm: 'product', topology: 'orchestrator', mode: 'finish', caseName: 'over', timeMs: 1000 };
const delivery = (participant, opportunity, extra = {}) => ({
  kind: 'delivery',
  source: 'installed-product',
  modelVisible: true,
  trusted: true,
  direct: true,
  postLimit: true,
  participant,
  opportunity,
  ...extra
});
const assertion = (result, id) => result.assertions.find(a => a.id === id);
const attached = { kind: 'attach', trusted: true, parent: 'root', child: 'child', late: true, rootBudgetPreserved: true };

test('ACC-bench: repetition in root alone does not prove repeated child delivery', () => {
  const result = assess(session, {
    events: [attached, delivery('root', 'root-one'), delivery('root', 'root-two'), delivery('child', 'child-one')]
  });
  assert.notEqual(assertion(result, 'repeated-post-limit').outcome, 'passed');
});
test('ACC-bench: relay is not direct model delivery at a due opportunity', () => {
  const result = assess(session, {
    events: [
      attached,
      { kind: 'opportunity', id: 'due-child', participant: 'child', due: true, trusted: true },
      delivery('child', 'due-child', { direct: false })
    ]
  });
  assert.notEqual(assertion(result, 'due-reminders').outcome, 'passed');
});
test('ACC-bench: a single confirmed stop does not prove all owned participants stopped', () => {
  const result = assess(
    { ...session, mode: 'immediate' },
    {
      events: [attached, { kind: 'stop', source: 'installed-product', confirmed: true, trusted: true, participant: 'root' }],
      processResult: { watchdog: false },
      sentinel: { before: true, after: true, responsive: true }
    }
  );
  assert.notEqual(assertion(result, 'product-targeted-stop').outcome, 'passed');
});
test('ACC-bench: observing only root traffic does not prove approved child routing', () => {
  const result = assess(session, { events: [attached], gatewayEvents: [{ kind: 'request', participant: 'root', trusted: true }] });
  assert.notEqual(assertion(result, 'approved-route').outcome, 'passed');
});
test('ACC-bench: selected required cells with no enumerated sessions cannot pass vacuously', () => {
  const result = summarize({ digest: 'test-only', rows: [{ host: 'codex', topology: 'single', selected: true, sessions: [] }] }, []);
  assert.equal(result.rows.length, HOSTS.flatMap(topologiesFor).length);
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.exitCode, 0);
});
test('ACC-bench: duplicate result identity cannot replace a missing planned session', () => {
  const result = summarize(
    { digest: 'test-only', rows: [{ host: 'codex', topology: 'single', selected: true, sessions: ['first', 'second'] }] },
    [
      { id: 'first', sessionId: 'first', host: 'codex', topology: 'single', status: 'passed' },
      { id: 'first', sessionId: 'first', host: 'codex', topology: 'single', status: 'passed' }
    ]
  );
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.exitCode, 0);
});
for (const status of ['blocked', 'failed', 'inconclusive', 'not-exercised', 'skipped'])
  test(`ACC-bench: selected ${status} remains visible and non-passing`, () => {
    const result = summarize({ digest: 'test-only', rows: [{ host: 'codex', topology: 'single', selected: true, sessions: ['first'] }] }, [
      { id: 'first', sessionId: 'first', host: 'codex', topology: 'single', status }
    ]);
    assert.equal(result.rows.length, HOSTS.flatMap(topologiesFor).length);
    assert.notEqual(result.status, 'passed');
    assert.notEqual(result.exitCode, 0);
  });
