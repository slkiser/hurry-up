import { check, whole, number as amount, nano, plain, duration, usd } from './value.mjs';

// Prior receipts replay their pinned readings, never the new shortcut parser.
const SHORTCUT_GRAMMAR = 'hurry-up-reading/8';
export const GRAMMAR_VERSION = 'hurry-up-reading/9';
export const GRAMMARS = Object.freeze([
  'hurry-up-reading/1',
  'hurry-up-reading/2',
  'hurry-up-reading/3',
  'hurry-up-reading/4',
  'hurry-up-reading/5',
  'hurry-up-reading/6',
  'hurry-up-reading/7',
  SHORTCUT_GRAMMAR,
  GRAMMAR_VERSION
]);
// Stored identifiers (receipts, installations, contracts, observations) keep the original values; people see the new names.
export const MODES = ['finish', 'stop-now', 'immediate'];
export const MODE_NAMES = Object.freeze({ finish: 'nudge', 'stop-now': 'stop-and-report', immediate: 'kill' });
const MODE_ALIASES = Object.freeze({
  nudge: 'finish',
  'stop-and-report': 'stop-now',
  kill: 'immediate',
  finish: 'finish',
  'stop-now': 'stop-now',
  immediate: 'immediate'
});
/** The stored mode for a user-facing name or an old name; undefined when it names no mode. */
export const modeOf = name => (typeof name === 'string' && Object.hasOwn(MODE_ALIASES, name) ? MODE_ALIASES[name] : undefined);
// Configured cost is expressed in dollars. The engine keeps exact integer nanodollars.
const CAP_KEYS = ['timeMs', 'cost', 'mode', 'persistent', 'alwaysOn'];
export function limitsFromCap(cap) {
  check(
    cap &&
      typeof cap === 'object' &&
      !Array.isArray(cap) &&
      Object.keys(cap).every(k => CAP_KEYS.includes(k)) &&
      (cap.timeMs !== undefined || cap.cost !== undefined) &&
      (!Object.hasOwn(cap, 'mode') || modeOf(cap.mode)) &&
      ['persistent', 'alwaysOn'].every(k => !Object.hasOwn(cap, k) || typeof cap[k] === 'boolean'),
    'config',
    'A default cap needs a time or cost limit, a supported mode and boolean flags.'
  );
  const limits = {};
  if (Object.hasOwn(cap, 'timeMs')) {
    check(Number.isSafeInteger(cap.timeMs) && cap.timeMs > 0, 'config', 'Default time must be a positive whole number of milliseconds.');
    limits.timeMs = cap.timeMs;
  }
  if (Object.hasOwn(cap, 'cost')) {
    const n = cap.cost;
    check(
      Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER && Number(n.toFixed(9)) === n,
      'config',
      'Default cost must be a positive US-dollar amount with up to nine decimal places.'
    );
    limits.cost = usd(n < 0.000001 ? n.toFixed(9) : n);
  }
  return limits;
}
export const modeName = mode => MODE_NAMES[modeOf(mode)] ?? mode;
// Limits are stored under timeMs/cost/quota and named time/cost/quota in rules, strictness and evidence.
const limitName = k => (k === 'timeMs' ? 'time' : k),
  limitNames = limits => Object.keys(limits).map(limitName);
// Exact limit wording for announcements: never rounded, so a tiny dollar limit is shown as written.
export const dollars = n => {
  const b = BigInt(n);
  return `$${b / 1000000000n}.${(b % 1000000000n).toString().padStart(9, '0').replace(/0+$/, '').padEnd(2, '0')}`;
};
export const describeLimit = (dimension, value) =>
  dimension === 'time'
    ? value % 1000
      ? value < 1000
        ? `${value}ms`
        : `${value / 1000}s`
      : duration(value)
    : dimension === 'cost'
      ? `${dollars(value)} estimated API cost`
      : value.kind === 'fraction'
        ? `${+(value.value * 100).toFixed(6)}% of ${value.basis} provider quota`
        : `${value.value} ${value.unit}${value.value === 1 ? '' : 's'} of provider quota`;

const shortcut = /^(?:hurry(?:[ \t]+|-)?up|persist|(?:\/(?:skill:)?|\$)(?:hurry-up|persist))(?=[ \t]|$)/i;
const phrase = /^(?:please[ \t]+)?use[ \t]+(hurry(?:[ \t]+|-)up|persist)(?:[ \t]+for)?(?=[ \t])/i;
export const firstLine = prompt => /^[^\r\n\u2028\u2029]*/.exec(prompt)[0];
export const invocation = prompt => {
  const line = firstLine(prompt).trim();
  return shortcut.test(line) || (phrase.test(line) && read(line).status !== 'inactive');
};
export const withdrawal = prompt =>
  typeof prompt === 'string' && /^(?:(?:hurry[ -]?up|persist) off|no limit|cancel hurry up)$/i.test(prompt.trim());

// Recognize the verb even on an invalid edit. A malformed edit must stay on
// the current request, never start an unrestricted one.
export function revisionCommand(prompt) {
  if (typeof prompt !== 'string') return null;
  const line = firstLine(prompt).trim(),
    name = shortcut.exec(line)?.[0];
  if (!name) return null;
  const match = /^[ \t]+(set|extend)\b/i.exec(line.slice(name.length));
  return match ? { action: match[1].toUpperCase(), prefix: name + match[0] } : null;
}

const units = { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1 };
const wordTime = /^(\d+(?:\.\d+)?)[ \t]+(milliseconds?|seconds?|minutes?|hours?|days?)$/i;
function durationToken(text) {
  const match = wordTime.exec(text);
  if (!match) return timeMs(text);
  const unit = match[2].toLowerCase();
  return timeMs(match[1] + (unit.startsWith('milli') ? 'ms' : unit[0]));
}
function timeMs(token) {
  // Exact decimal arithmetic. Reject fractions of a millisecond, repeated units and overflow.
  let total = 0n,
    previous = Infinity,
    end = 0;
  for (const part of token.matchAll(/(\d{1,16})(?:\.(\d{1,9}))?(ms|[dhms])/gi)) {
    const unit = units[part[3].toLowerCase()],
      fraction = part[2] ?? '';
    const scaled = BigInt(part[1] + fraction) * BigInt(unit),
      scale = 10n ** BigInt(fraction.length);
    if (part.index !== end || unit >= previous || scaled % scale) return null;
    total += scaled / scale;
    end += part[0].length;
    previous = unit;
  }
  return end === token.length && total > 0n && total <= Number.MAX_SAFE_INTEGER ? Number(total) : null;
}
function spend(token) {
  const cents = /^(\d{1,18})c$/i.exec(token);
  if (cents) return (BigInt(cents[1]) * 10000000n).toString();
  return /^\$(?:0|[1-9]\d{0,17})(?:\.\d{1,9})?$/.test(token) ? usd(token.slice(1)) : null;
}
const modes = { stop: 'stop-now', 'stop-and-report': 'stop-now', nudge: 'finish', kill: 'immediate' };
const modeToken = token => (Object.hasOwn(modes, token) ? modes[token] : null);

export function read(prompt, options = {}) {
  return parse(prompt, options);
}
function parse(prompt, { mode = 'stop-now', defaultCap = null, grammar = GRAMMAR_VERSION }, edit = null) {
  mode = modeOf(mode);
  check(
    typeof prompt === 'string' && mode && [GRAMMAR_VERSION, SHORTCUT_GRAMMAR].includes(grammar),
    'intent',
    'The request cannot be read.'
  );
  const base = {
    status: 'inactive',
    limits: {},
    rule: null,
    mode,
    persistent: false,
    delegation: 'unspecified',
    hard: false,
    strictness: {},
    evidence: [],
    candidates: [],
    questions: [],
    grammar
  };
  const line = firstLine(prompt),
    trimmed = line.trim(),
    current = grammar === GRAMMAR_VERSION,
    named = current && !edit && phrase.exec(trimmed),
    command = edit?.prefix ?? named?.[0] ?? shortcut.exec(trimmed)?.[0],
    persistent = (named?.[1] ?? command)?.toLowerCase().endsWith('persist');
  let rest = command ? trimmed.slice(command.length) : '';
  if (current) rest = rest.replace(edit ? /\.$/ : /[.!]$/, '');
  const words = Boolean(named || edit);
  const tokens = [
    ...rest.matchAll(words ? /\d+(?:\.\d+)?[ \t]+(?:milliseconds?|seconds?|minutes?|hours?|days?)(?=[ \t]|$)|[^ \t]+/gi : /[^ \t]+/g)
  ];
  const fallback = () => {
    if (!defaultCap || (!defaultCap.alwaysOn && !(command && !words && !tokens.length))) return base;
    const limits = limitsFromCap(defaultCap);
    return active(
      { ...base, defaultCap: structuredClone(defaultCap), mode: modeOf(defaultCap.mode) ?? mode },
      limits,
      [],
      (!named && persistent) || defaultCap.persistent === true
    );
  };
  // An invocation followed by prose is for the skill. Never salvage a number from the task.
  if (words && tokens.length === 3 && /^and$/i.test(tokens[1][0])) tokens.splice(1, 1);
  if (
    !tokens.length ||
    (edit && !/^[ \t]/.test(rest)) ||
    tokens.some(([t]) => !(words ? wordTime.test(t) : modeToken(t.toLowerCase())) && !/^(?:\d[\d.dhms]*[dhmsc]|\$[\d.]+)$/i.test(t))
  )
    return fallback();
  const limits = {},
    evidence = [];
  let override;
  const invalid = new Set();
  for (const { 0: text, index } of tokens) {
    const m = modeToken(text.toLowerCase()),
      cost = spend(text),
      time = words ? durationToken(text) : timeMs(text);
    if (m) {
      if (override) invalid.add('mode');
      override = m;
      continue;
    }
    const key = cost !== null ? 'cost' : 'timeMs';
    if (Object.hasOwn(limits, key) || !(time || (cost && cost !== '0'))) invalid.add(key);
    limits[key] = cost ?? time;
    const start = line.indexOf(command) + command.length + index;
    evidence.push({ dimension: limitName(key), start, end: start + text.length, text });
  }
  if (invalid.size) {
    for (const key of invalid) delete limits[key];
    const r = active(
      { ...base, mode: (!invalid.has('mode') && override) || mode },
      limits,
      evidence.filter(e => limitNames(limits).includes(e.dimension)),
      false
    );
    return {
      ...r,
      status: 'ask',
      questions: [
        {
          class: 'invalid',
          dimension: 'any',
          text: 'Which limits should apply? Reply with one shortcut such as HURRY UP 10m or PERSIST 30m $2.'
        }
      ]
    };
  }
  if (!evidence.length) return fallback();
  return active({ ...base, mode: override ?? mode }, limits, evidence, persistent);
}
function active(base, limits, evidence, persistent) {
  const names = limitNames(limits);
  return {
    ...base,
    status: 'active',
    limits,
    rule: { any: names },
    persistent,
    evidence,
    strictness: Object.fromEntries(names.map(n => [n, 'nominal']))
  };
}

// A relay needs an explicit shortcut even where ordinary user prompts have
// a default. Keep any tighter amounts and fill in missing mandatory limits.
export function relayReading(prompt, { config, defaultCap }) {
  const r = read(prompt, { mode: config.mode });
  if (r.status !== 'active' || !defaultCap?.alwaysOn) return r;
  const limits = { ...r.limits };
  for (const [key, cap] of Object.entries(limitsFromCap(defaultCap)))
    if (limits[key] === undefined || BigInt(limits[key]) > BigInt(cap)) limits[key] = cap;
  return active({ ...r, relayCap: structuredClone(defaultCap) }, limits, r.evidence, r.persistent);
}

// The visible evidence for EXTEND is the delta, never a fabricated token for
// the total. Keep the prior limits so the sum can be checked on every read.
export function revisionReading(prompt, intent) {
  const edit = revisionCommand(prompt);
  if (!edit) return null;
  const r = parse(prompt, { mode: intent.mode }, edit);
  if (r.status !== 'active') return null;
  r.persistent = intent.persistent === true;
  if (edit.action === 'SET') return r;
  const limits = { ...intent.limits };
  for (const [key, delta] of Object.entries(r.limits)) {
    if (!Object.hasOwn(limits, key)) return null;
    if (key === 'timeMs') {
      limits.timeMs += delta;
      if (!Number.isSafeInteger(limits.timeMs)) return null;
    } else {
      limits.cost = String(nano(limits.cost) + nano(delta));
      if (limits.cost.length > 27) return null;
    }
  }
  return active({ ...r, extendedFrom: { ...intent.limits } }, limits, r.evidence, r.persistent);
}

// Parse the CLI separately so a missing value or a repeated flag can never change the meaning of an arm.
export function armIntent(args, { mode = 'stop-now' } = {}) {
  let time,
    cost,
    persistent = false,
    override;
  const valid = ok =>
    check(
      ok,
      'arguments',
      'Use arm with one positive --time or --cap duration, --persist [duration], or --spend USD. Choose stop-and-report, nudge or kill.'
    );
  for (let n = 0; n < args.length; n++) {
    const flag = args[n];
    if (flag === '--persist') {
      valid(!persistent && !args.includes('--cap'));
      persistent = true;
      if (args[n + 1] === undefined || args[n + 1].startsWith('--')) continue;
    }
    const value = args[++n];
    valid(typeof value === 'string');
    if (['--time', '--cap', '--persist'].includes(flag)) {
      valid(!time && timeMs(value));
      time = value;
    } else if (flag === '--spend') {
      const token = value.startsWith('$') ? value : '$' + value;
      valid(!cost && BigInt(spend(token) ?? 0) > 0n);
      cost = token;
    } else if (flag === '--mode') {
      valid(!override && modeToken(value));
      override = value;
    } else valid(false);
  }
  valid(time || cost);
  const request = [persistent ? 'PERSIST' : 'HURRY UP', time, cost, override].filter(Boolean).join(' ');
  const reading = read(request, { mode });
  valid(reading.status === 'active');
  return intentOf(reading, request);
}

// Outstanding questions, including those in older receipts, require a complete replacement shortcut.
export function clarify(request, reading, reply) {
  const next = read(reply, { mode: reading.mode, grammar: reading.grammar === GRAMMAR_VERSION ? GRAMMAR_VERSION : SHORTCUT_GRAMMAR });
  if (next.status === 'active' && reading.hard) {
    next.hard = true;
    for (const name of limitNames(next.limits)) next.strictness[name] = 'hard';
  }
  return next.status === 'inactive' ? { request, reading } : { request: reply, reading: next };
}
export function intentOf(reading, request) {
  check(GRAMMARS.includes(reading?.grammar) && ['active', 'ask'].includes(reading.status), 'intent', 'The Hurry Up reading is invalid.');
  const names = limitNames(reading.limits);
  return validateIntent({
    active: true,
    ...(reading.persistent === true ? { persistent: true } : {}),
    ...(reading.defaultCap ? { defaultCap: structuredClone(reading.defaultCap) } : {}),
    ...(reading.relayCap ? { relayCap: structuredClone(reading.relayCap) } : {}),
    ...(reading.extendedFrom ? { extendedFrom: { ...reading.extendedFrom } } : {}),
    request,
    limits: structuredClone(reading.limits),
    rule: structuredClone(reading.rule ?? { any: names }),
    mode: reading.mode,
    questions: reading.questions.map(q => q.text),
    strictness: { ...reading.strictness },
    hard: Object.values(reading.strictness).includes('hard') || (reading.hard && !names.length),
    approximate: Object.values(reading.strictness).includes('approximate'),
    delegation: reading.delegation,
    evidence: reading.evidence
      .filter(e => names.includes(e.dimension))
      .map(({ dimension, start, end, text }) => ({ dimension, start, end, text })),
    grammar: reading.grammar
  });
}
export function validateIntent(i) {
  check(i?.active === true && i.limits && MODES.includes(i.mode), 'intent', 'The Hurry Up constraints are invalid.');
  check(i.persistent === undefined || typeof i.persistent === 'boolean', 'intent', 'The persistent setting is invalid.');
  check(
    typeof i.request === 'string' && i.request.length <= 4 * 1024 * 1024 && ['avoid', 'requested', 'unspecified'].includes(i.delegation),
    'intent',
    'The task interpretation is incomplete.'
  );
  const names = [];
  for (const [key, value] of Object.entries(i.limits)) {
    if (key === 'timeMs') {
      whole(value, 'time limit');
      names.push('time');
    } else if (key === 'cost') {
      nano(value);
      names.push('cost');
    } else if (key === 'quota') {
      check(value && ['fraction', 'units'].includes(value.kind), 'intent', 'The quota constraint is invalid.');
      amount(value.value, 'quota limit');
      check(
        value.kind === 'fraction' ? value.value <= 1 && ['remaining', 'total'].includes(value.basis) : plain(value.unit, 40),
        'intent',
        'The quota unit or fraction is invalid.'
      );
      names.push('quota');
    } else check(false, 'intent', 'An unknown Hurry Up constraint was supplied.');
  }
  // A fallback is grounded in the pinned configuration. Never invent prompt spans for it or mix it with prompt limits.
  const configured = i.defaultCap ? limitsFromCap(i.defaultCap) : null;
  if (configured)
    check(
      Object.keys(configured).length === names.length && Object.entries(configured).every(([k, v]) => i.limits[k] === v),
      'intent-evidence',
      'The constraints do not match the configured default cap.'
    );
  check(
    Array.isArray(i.evidence) && i.evidence.length <= 64,
    'intent-evidence',
    'The Hurry Up constraints are not grounded in the request.'
  );
  const shown = [SHORTCUT_GRAMMAR, GRAMMAR_VERSION].includes(i.grammar) ? firstLine(i.request) : null;
  const adjusted = (i.extendedFrom || i.relayCap) && i.grammar === GRAMMAR_VERSION;
  if (adjusted) {
    const expected = i.relayCap
      ? relayReading(i.request, { config: { mode: i.mode }, defaultCap: i.relayCap })
      : revisionReading(i.request, { ...i, limits: i.extendedFrom });
    check(
      !configured &&
        (i.relayCap ? !i.extendedFrom && expected?.relayCap : expected?.extendedFrom) &&
        Object.keys(expected.limits).length === names.length &&
        Object.entries(expected.limits).every(([k, value]) => value === i.limits[k]) &&
        expected.evidence.length === i.evidence.length &&
        expected.evidence.every(span => i.evidence.some(e => Object.entries(span).every(([k, v]) => e?.[k] === v))),
      'intent-evidence',
      i.relayCap
        ? 'The relay limits do not match the shortcut and the configured ceiling.'
        : 'The extended limits do not match the previous limits and the requested increase.'
    );
  }
  for (const name of configured || adjusted ? [] : names)
    check(
      i.evidence.some(
        e =>
          e?.dimension === name &&
          Number.isSafeInteger(e.start) &&
          Number.isSafeInteger(e.end) &&
          e.start >= 0 &&
          e.end > e.start &&
          i.request.slice(e.start, e.end) === e.text &&
          (shown === null ||
            (shown.slice(e.start, e.end) === e.text &&
              (name === 'time'
                ? (i.grammar === GRAMMAR_VERSION ? durationToken : timeMs)(e.text) === i.limits.timeMs
                : name === 'cost' && spend(e.text) === i.limits.cost)))
      ),
      'intent-evidence',
      `The ${name} limit is not grounded in visible text of the request.`
    );
  const seen = new Set();
  const visit = (r, depth = 0) => {
    check(depth <= 8, 'intent', 'The combined limit rule is too deep.');
    if (typeof r === 'string') {
      check(names.includes(r), 'intent', 'A combined rule refers to an absent limit.');
      seen.add(r);
      return;
    }
    check(
      r && Object.keys(r).length === 1 && ['any', 'all'].includes(Object.keys(r)[0]) && Array.isArray(r.any ?? r.all),
      'intent',
      'The combined limit rule is invalid.'
    );
    const children = r.any ?? r.all;
    check(children.length > 0 && children.length <= 16, 'intent', 'The combined limit rule is invalid.');
    children.forEach(c => {
      visit(c, depth + 1);
    });
  };
  if (names.length) {
    visit(i.rule);
    check(
      names.every(n => seen.has(n)),
      'intent',
      'A requested limit is missing from the combined rule.'
    );
  }
  check(
    !i.strictness || Object.entries(i.strictness).every(([k, x]) => names.includes(k) && ['nominal', 'approximate', 'hard'].includes(x)),
    'intent',
    'The limit strictness is invalid.'
  );
  check(
    Array.isArray(i.questions) && i.questions.length <= 20 && i.questions.every(q => plain(q, 512)),
    'intent',
    'The reading has invalid clarification questions.'
  );
  return i;
}
