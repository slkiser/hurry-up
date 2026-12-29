import { openSync, closeSync, fstatSync, lstatSync, readSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { check } from '../src/value.mjs';
import { safePath } from '../src/store.mjs';

export function withTranscript(path, maxSize, read) {
  check(typeof path === 'string' && isAbsolute(path), 'transcript', 'The native hook did not supply an absolute transcript path.');
  safePath(path);
  const before = lstatSync(path, { bigint: true });
  check(before.isFile() && before.size <= maxSize, 'transcript', 'The native transcript is not a bounded regular file.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    check(
      stat.isFile() && stat.size <= maxSize && stat.dev === before.dev && stat.ino === before.ino,
      'transcript',
      'The native transcript changed identity or exceeded its safe size.'
    );
    return read(fd, stat);
  } finally {
    closeSync(fd);
  }
}
// A hook can retry an incomplete header. Appending more data cannot help once the scan limit is reached.
export const codexHeader = path => readRolloutMeta(path, { rejectOversize: true });
// Session identity is in the first session_meta, even for a fork. Bound the scan, not the size of the growing rollout.
export function readRolloutMeta(path, { rejectOversize = false } = {}) {
  try {
    return withTranscript(path, Infinity, (fd, stat) => readHead(fd, stat, rejectOversize));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function readHead(fd, stat, rejectOversize) {
  const cap = 512 * 1024;
  const bytes = Buffer.allocUnsafe(Math.min(Number(stat.size), cap));
  function exhausted() {
    check(!rejectOversize, 'transcript', 'Codex session metadata exceeds the safe header size.');
    return null;
  }
  let used = 0,
    start = 0,
    lines = 0;
  while (used < bytes.length) {
    const count = readSync(fd, bytes, used, Math.min(16384, bytes.length - used), used);
    if (!count) break;
    const end = used + count;
    // Split on newline bytes before decoding, so a chunk may end inside a UTF-8 character.
    for (; used < end; used++) {
      if (bytes[used] !== 10) continue;
      const line = bytes.toString('utf8', start, used).trim();
      start = used + 1;
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row?.type === 'session_meta') return row.payload ?? null;
      } catch {
        // A damaged leading row need not hide the session identity.
      }
      if (++lines === 256) return exhausted();
    }
  }
  return used < cap ? null : exhausted();
}
