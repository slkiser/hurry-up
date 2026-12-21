import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hash, directory } from '../bench/util.mjs';
import { recordTranscript, correlateTranscripts, transcriptSnapshot } from '../bench/transcripts.mjs';
function setup(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench-transcript-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, registry: path.join(root, 'registry'), file: path.join(root, 'native-root.jsonl') };
}
const row = (id, agentId, extra = {}) => ({
  version: '2.1.222',
  sessionId: 'native-root',
  type: 'assistant',
  ...(agentId ? { agentId } : {}),
  message: { id, model: 'fixture', content: [{ type: 'text', text: 'Not an identity claim.' }] },
  ...extra
});
function capture(f, child) {
  recordTranscript(f.registry, { session_id: 'native-root', transcript_path: f.file, ...(child ? { agent_id: child } : {}) }, f.root);
}
function request(n, id) {
  return [
    { kind: 'request', requestId: n, participant: hash('native-root'), trusted: false },
    { kind: 'provider-response-identity', requestId: n, responseIdHash: hash(id) }
  ];
}
test('bench Claude transcript IDs independently bind child requests and result integration', t => {
  const f = setup(t);
  capture(f);
  capture(f, 'child');
  const child = path.join(directory(path.join(f.root, 'native-root', 'subagents')), 'agent-child.jsonl');
  fs.writeFileSync(f.file, JSON.stringify(row('root-answer')) + '\n');
  fs.writeFileSync(child, JSON.stringify(row('child-answer', 'child')) + '\n');
  const events = [
    ...request(1, 'child-answer'),
    ...request(2, 'root-answer'),
    { kind: 'answer-in-context', requestId: 2, childRequestId: 1, answerHash: hash('answer') }
  ];
  const diagnostics = correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
  assert.equal(diagnostics.length, 2);
  assert.equal(events[0].participant, hash('child'));
  assert.equal(events[0].trusted, true);
  assert.equal(events[0].activityHash, hash('transcript-request:' + hash(['child', 'child-answer'])));
  assert.equal(events.at(-1).kind, 'integrated-answer');
  assert.equal(events.at(-1).child, hash('child'));
});
test('bench Claude transcript preserves requested alias and independently observed served model', t => {
  const f = setup(t);
  capture(f);
  fs.writeFileSync(f.file, JSON.stringify(row('response', null, { message: { id: 'response', model: 'served-model' } })) + '\n');
  const events = [
    ...request(1, 'response'),
    { kind: 'resolved-model', requestId: 1, modelHash: hash('served-model') },
    { kind: 'usage', requestId: 1, modelHash: null }
  ];
  events[0].modelHash = hash('requested-alias');
  correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
  assert.equal(events[0].modelHash, hash('requested-alias'));
  assert.equal(events[2].modelHash, hash('served-model'));
  assert.equal(events[3].modelHash, null);
  assert.ok(events.every(e => e.nativeModelHash === hash('served-model')));
  assert.equal(events[0].trusted, true);
});
test('bench Claude transcript cannot invent or overwrite gateway served identity', t => {
  const f = setup(t);
  capture(f);
  fs.writeFileSync(f.file, JSON.stringify(row('response')) + '\n');
  for (const observed of [null, 'contradictory-model']) {
    const events = request(1, 'response');
    events[0].modelHash = hash('requested-alias');
    if (observed) events.push({ kind: 'resolved-model', requestId: 1, modelHash: hash(observed) });
    correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
    assert.equal(events[0].modelHash, hash('requested-alias'));
    assert.equal(events.filter(e => e.kind === 'resolved-model').length, observed ? 1 : 0);
    if (observed) assert.equal(events.at(-1).modelHash, hash(observed));
  }
});
test('bench conflicting transcript model identities remain ambiguous', t => {
  const f = setup(t);
  capture(f);
  fs.writeFileSync(
    f.file,
    [row('same'), row('same', null, { message: { id: 'same', model: 'different' } })].map(JSON.stringify).join('\n') + '\n'
  );
  const events = request(1, 'same');
  correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
  assert.equal(events[0].trusted, false);
});
test('bench Claude transcript refuses synthetic, wrong-version and unbound native rows', t => {
  const f = setup(t);
  capture(f);
  fs.writeFileSync(
    f.file,
    [row('a', null, { isSynthetic: true }), row('b', null, { version: '9.9.9' }), row('c', 'other'), row('d', null, { sessionId: 'other' })]
      .map(JSON.stringify)
      .join('\n') + '\n'
  );
  const events = ['a', 'b', 'c', 'd'].flatMap((id, n) => request(n, id));
  correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
  assert.ok(events.filter(e => e.kind === 'request').every(e => !e.trusted));
});
test('bench duplicate provider response IDs cannot attribute two requests', t => {
  const f = setup(t);
  capture(f);
  fs.writeFileSync(f.file, JSON.stringify(row('same')) + '\n');
  const events = [...request(1, 'same'), ...request(2, 'same')];
  correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
  assert.ok(events.filter(e => e.kind === 'request').every(e => !e.trusted));
});
test('bench transcript reader ignores partial last row and rejects links and escaped paths', t => {
  const f = setup(t);
  fs.writeFileSync(f.file, JSON.stringify(row('one')) + '\n{"partial":');
  assert.equal(transcriptSnapshot(f.file, f.root).length, 1);
  const link = path.join(f.root, 'link');
  fs.symlinkSync(f.file, link);
  assert.throws(() => transcriptSnapshot(link, f.root));
  assert.throws(() => recordTranscript(f.registry, { session_id: 'native-root', transcript_path: '/etc/passwd' }, f.root));
});
test('bench two participant claims for one response remain ambiguous', t => {
  const f = setup(t);
  capture(f);
  capture(f, 'child');
  const child = path.join(directory(path.join(f.root, 'native-root', 'subagents')), 'agent-child.jsonl');
  fs.writeFileSync(f.file, JSON.stringify(row('collision')) + '\n');
  fs.writeFileSync(child, JSON.stringify(row('collision', 'child')) + '\n');
  const events = request(1, 'collision');
  correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
  assert.equal(events[0].trusted, false);
});
test('bench Claude transcript binds a request the host aborted mid-stream by its response ID', t => {
  // Live Claude orchestrator: the parent stopped its helper (TaskStop) while the provider was streaming the helper's last
  // response; that request carried the helper's due reminders but stayed unbound, so they counted as undelivered.
  const f = setup(t);
  capture(f);
  capture(f, 'child');
  const child = path.join(directory(path.join(f.root, 'native-root', 'subagents')), 'agent-child.jsonl');
  fs.writeFileSync(child, JSON.stringify(row('aborted', 'child', { isAbortedMidStream: true })) + '\n');
  const events = request(1, 'aborted');
  correlateTranscripts(f.registry, f.root, events, { hostVersion: '2.1.222' });
  assert.equal(events[0].trusted, true);
  assert.equal(events[0].participant, hash('child'));
});
test('bench tool-result continuation binds a helper request whose response the host aborted before any transcript row', async _t => {
  // Live Claude with-subagents (round 9): the helper's request 10 carried its due reminder and the provider began answering, then
  // the parent's TaskStop closed it. Claude wrote no transcript row for it, so it stayed unbound and the reminder looked undelivered.
  // Request 10 carries the tool result of the helper's own earlier (bound) tool call: only that helper's conversation holds it.
  const { toolResultIds } = await import('../bench/protocols.mjs');
  const { bindContinuations } = await import('../bench/evidence.mjs');
  assert.deepEqual(
    toolResultIds({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x' }] }] }),
    [hash('toolu_1')]
  );
  assert.deepEqual(
    toolResultIds({
      input: [
        { type: 'function_call_output', call_id: 'call_2', output: 'x' },
        { type: 'custom_tool_call_output', call_id: 'call_3', output: 'y' }
      ]
    }),
    [hash('call_2'), hash('call_3')]
  );
  assert.deepEqual(toolResultIds({ messages: [{ role: 'tool', tool_call_id: 'c4', content: 'x' }] }), [hash('c4')]);
  const helper = hash('helper'),
    other = hash('other');
  const events = [
    { kind: 'request', requestId: 8, participant: helper, trusted: true },
    { kind: 'model-tool-call', requestId: 8, participant: helper, trusted: true, callIdHash: hash('toolu_read') },
    { kind: 'request', requestId: 10, participant: helper, trusted: false, toolResultIdHashes: [hash('toolu_read')] },
    { kind: 'request', requestId: 11, participant: other, trusted: false, toolResultIdHashes: [hash('toolu_read')] },
    { kind: 'request', requestId: 12, participant: helper, trusted: false, toolResultIdHashes: [hash('unknown')] }
  ];
  bindContinuations(events);
  assert.deepEqual(
    events.filter(e => e.kind === 'request').map(e => [e.requestId, e.trusted, e.bindingSource ?? null]),
    [
      [8, true, null],
      [10, true, 'tool-result-continuation'],
      [11, false, null],
      [12, false, null]
    ]
  );
});
