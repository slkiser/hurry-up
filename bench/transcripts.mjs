import fs from 'node:fs';
import path from 'node:path';
import { check, directory, hash, noLinks, writeJSON, readJSON } from './util.mjs';

// Only paths supplied by installed native hooks in the disposable HOME qualify.
// This independent reader never imports product accounting or enforcement code.
export function recordTranscript(registry, input, root) {
  if (!input.session_id || (!input.transcript_path && !input.agent_transcript_path)) return;
  const child = input.agent_id;
  let file = input.agent_transcript_path ?? input.transcript_path;
  if (child && !input.agent_transcript_path) {
    check(/^[\w-]+$/.test(child), 'TRANSCRIPT_ID', 'Invalid native child identity.');
    file = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents', `agent-${child}.jsonl`);
  }
  const relative = path.relative(root, file);
  check(
    path.isAbsolute(file) && relative && !relative.startsWith('..') && !path.isAbsolute(relative),
    'TRANSCRIPT_PATH',
    'Native transcript escaped disposable HOME.'
  );
  directory(registry);
  writeJSON(path.join(registry, hash([input.session_id, child ?? null, file]) + '.json'), {
    file,
    session: input.session_id,
    participant: child ?? input.session_id,
    child: Boolean(child)
  });
}
export function transcriptSnapshot(file, root) {
  const relative = path.relative(root, file);
  check(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'TRANSCRIPT_PATH', 'Transcript escaped workspace.');
  noLinks(file);
  const before = fs.lstatSync(file);
  check(before.isFile() && before.nlink === 1 && before.size <= 32 * 1024 * 1024, 'TRANSCRIPT_SIZE', 'Unsafe native transcript.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    check(
      stat.isFile() && stat.dev === before.dev && stat.ino === before.ino && stat.size <= 32 * 1024 * 1024,
      'TRANSCRIPT_REPLACED',
      'Native transcript changed.'
    );
    const bytes = Buffer.alloc(stat.size);
    let n = 0;
    while (n < bytes.length) {
      const got = fs.readSync(fd, bytes, n, bytes.length - n, n);
      if (!got) break;
      n += got;
    }
    const lines = bytes.subarray(0, n).toString('utf8').split('\n');
    lines.pop();
    check(lines.length <= 100000, 'TRANSCRIPT_SIZE', 'Too many transcript rows.');
    return lines.filter(Boolean).map(JSON.parse);
  } finally {
    fs.closeSync(fd);
  }
}
export function correlateTranscripts(registry, root, gatewayEvents, { hostVersion } = {}) {
  if (!fs.existsSync(registry)) return [];
  noLinks(registry);
  const entries = fs.readdirSync(registry);
  check(entries.length <= 1000, 'TRANSCRIPT_SIZE', 'Too many native participants.');
  const mapped = new Map(),
    diagnostics = [];
  for (const name of entries) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const ref = readJSON(path.join(registry, name));
    try {
      const records = transcriptSnapshot(ref.file, root);
      let count = 0;
      // A row the host aborted mid-stream still names the provider response it came from: identity only, never usage.
      for (const row of records) {
        if (
          row.sessionId !== ref.session ||
          row.version !== hostVersion ||
          row.type !== 'assistant' ||
          row.isApiErrorMessage ||
          row.isSynthetic ||
          row.isVirtual
        )
          continue;
        if (ref.child ? row.agentId !== ref.participant : Boolean(row.agentId)) continue;
        const id = row.message?.id;
        if (typeof id !== 'string' || !row.message.model) continue;
        const key = hash(id),
          value = {
            participant: hash(ref.participant),
            responseIdHash: key,
            activityHash: hash('transcript-request:' + hash([ref.participant, id])),
            nativeModelHash: hash(row.message.model),
            trusted: true,
            bindingSource: 'native-claude-transcript-response-id'
          };
        const prior = mapped.get(key);
        if (prior && (prior.participant !== value.participant || prior.nativeModelHash !== value.nativeModelHash))
          mapped.set(key, { conflict: true });
        else if (!prior?.conflict) mapped.set(key, value);
        count++;
      }
      diagnostics.push({
        kind: 'native-transcript-coverage',
        participant: hash(ref.participant),
        interface: 'claude-transcript',
        records: count,
        complete: count > 0,
        trusted: true
      });
    } catch (e) {
      diagnostics.push({
        kind: 'native-transcript-coverage',
        participant: hash(ref.participant),
        interface: 'claude-transcript',
        records: 0,
        complete: false,
        code: e.code ?? 'TRANSCRIPT_INVALID',
        trusted: true
      });
    }
  }
  for (const event of gatewayEvents.filter(g => g.kind === 'provider-response-identity')) {
    const binding = mapped.get(event.responseIdHash);
    if (!binding || binding.conflict) continue;
    const duplicates = gatewayEvents.filter(g => g.kind === 'provider-response-identity' && g.responseIdHash === event.responseIdHash);
    if (new Set(duplicates.map(g => g.requestId)).size !== 1) continue;
    const responseModels = gatewayEvents.filter(g => g.kind === 'resolved-model' && g.requestId === event.requestId);
    if (responseModels.some(g => g.modelHash !== binding.nativeModelHash)) continue;
    // Transcript identity supplements request/response facts; it never rewrites them.
    for (const g of gatewayEvents.filter(g => g.requestId === event.requestId)) Object.assign(g, binding, { responseBinding: true });
  }
  for (const e of gatewayEvents.filter(g => g.kind === 'answer-in-context')) {
    const parent = gatewayEvents.find(g => g.kind === 'request' && g.requestId === e.requestId),
      child = gatewayEvents.find(g => g.kind === 'request' && g.requestId === e.childRequestId);
    if (parent?.trusted && child?.trusted && parent.participant !== child.participant)
      Object.assign(e, { kind: 'integrated-answer', trusted: true, participant: parent.participant, child: child.participant });
  }
  return diagnostics;
}
