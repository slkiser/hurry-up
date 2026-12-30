// @ts-check
import { createHash } from 'node:crypto';

export class GuardError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}
/**
 * @param {unknown} ok
 * @param {string} code
 * @param {string} message
 * @returns {asserts ok}
 */
export function check(ok, code, message) {
  if (!ok) throw new GuardError(code, message);
}
/** @param {unknown} error */
export function safeError(error) {
  return error instanceof GuardError ? error.message : 'Hurry Up cannot validate its control state. Stop additional work and check status.';
}
/**
 * @overload
 * @param {string | number | boolean | object | null} value
 * @returns {string}
 */
/**
 * @overload
 * @param {unknown} value
 * @returns {string | undefined}
 */
/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(v => canonical(v) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object') {
    const fields = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(fields)
      .sort()
      .filter(k => fields[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonical(fields[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
/** @param {string | number | boolean | object | null} value */
export const hash = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : canonical(value))
    .digest('hex');
/** @param {unknown} value */
export function id(value) {
  check(
    typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 512 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      !['__proto__', 'prototype', 'constructor'].includes(value),
    'identity',
    'The host did not provide a safe task or activity identity. Stop additional work.'
  );
  return value;
}
/** @param {unknown} value */
export function number(value, name = 'amount') {
  check(
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER,
    'number',
    `The ${name} is invalid.`
  );
  return value;
}
// Whether two machine boot identities (store.mjs clock().boot) name the same boot. macOS kern.boottime and Windows
// LastBootUpTime are derived from the wall clock, so the kernel rewrites them whenever the clock is stepped (timed/NTP): a
// routine correction of a few milliseconds is not a restart. Identities of those forms match when their boot instants are
// within a minute (a real restart moves the boot instant by the whole earlier uptime); any other identity must be equal.
const DARWIN_BOOT = /^\{ sec = (\d{1,12}), usec = (\d{1,6}) \}/;
const WINDOWS_BOOT = /^\d{15,20}$/;
const OPAQUE_BOOT = /^[0-9a-z]+(?:-[0-9a-z]+)+$/i;
/**
 * @param {unknown} s
 * @returns {'darwin' | 'windows' | 'opaque' | null}
 */
function bootKind(s) {
  if (typeof s !== 'string') return null;
  if (DARWIN_BOOT.test(s)) return 'darwin';
  if (WINDOWS_BOOT.test(s)) return 'windows';
  if (s.length >= 8 && s.length <= 128 && OPAQUE_BOOT.test(s)) return 'opaque';
  return null;
}
/**
 * @param {unknown} a
 * @param {unknown} b
 */
export function sameBoot(a, b) {
  if (a === b) return true;
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = DARWIN_BOOT.exec(a),
    y = DARWIN_BOOT.exec(b);
  if (x && y) return Math.abs(Number(x[1]) + Number(x[2]) / 1e6 - Number(y[1]) - Number(y[2]) / 1e6) <= 60;
  if (WINDOWS_BOOT.test(a) && WINDOWS_BOOT.test(b)) {
    const d = BigInt(a) - BigInt(b);
    return (d < 0n ? -d : d) <= 600000000n;
  }
  return false;
}
// Whether the machine provably restarted between a record taken at `then` and `now` (each {boot, mono}: store.mjs clock()).
// Removing a lock, or treating a process as ended, needs proof. The macOS and Windows identities are derived from the wall
// clock, so a clock correction of any size can move them: a change in either is proof only together with an uptime (mono) that
// went backwards, which a correction never does (uptime only grows within one boot). Two different opaque identities (Linux
// boot_id) are proof by themselves. Anything else (missing/malformed boot, missing uptime, mixed forms) is uncertain, and
// uncertain is not restarted.
export const UPTIME_SLACK_MS = 10000;
/**
 * @typedef {{boot?: unknown, mono?: unknown} | null | undefined} BootSample
 * @param {BootSample} then
 * @param {BootSample} now
 */
export function restarted(then, now) {
  const a = then?.boot,
    b = now?.boot;
  const kind = bootKind(a);
  if (!kind || kind !== bootKind(b) || sameBoot(a, b)) return false;
  if (kind === 'opaque') return true;
  const before = then?.mono,
    after = now?.mono;
  return (
    typeof before === 'number' &&
    Number.isSafeInteger(before) &&
    typeof after === 'number' &&
    Number.isSafeInteger(after) &&
    before - after > UPTIME_SLACK_MS
  );
}
/** @param {unknown} value */
export function whole(value, name = 'count') {
  const n = number(value, name);
  check(Number.isSafeInteger(n), 'number', `The ${name} must be a safe whole number.`);
  return n;
}
/** @param {unknown} value */
export function nano(value) {
  check(typeof value === 'string' && /^(0|[1-9]\d{0,29})$/.test(value), 'money', 'The estimated-cost amount is invalid.');
  return BigInt(value);
}
/** @param {string | number} value */
export function usd(value) {
  const s = String(value);
  check(/^(0|[1-9]\d{0,17})(\.\d{1,9})?$/.test(s), 'money', 'Use a nonnegative US-dollar amount with at most nine decimal places.');
  const [a, b = ''] = s.split('.');
  return (BigInt(a) * 1000000000n + BigInt(b.padEnd(9, '0'))).toString();
}
// Nearest cent; approximate estimates round up to the next cent so they are never understated.
/** @param {string} value */
export function money(value, { up = false } = {}) {
  const cents = (nano(value) + (up ? 9999999n : 5000000n)) / 10000000n;
  return `$${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}
/** @param {number} ms */
export function duration(ms) {
  whole(ms, 'time');
  const s = Math.floor(ms / 1000),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60);
  return [h && `${h}h`, m && `${m}m`, (s % 60 || (!h && !m)) && `${s % 60}s`].filter(Boolean).join(' ');
}
/** @param {unknown} value */
export function plain(value, max = 512) {
  return typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}
