import { check, id, hash, canonical, whole, number, usd, nano, plain } from './value.mjs';

export const TOKEN_FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning', 'input_audio', 'output_audio'];
const FLAGS = ['inputIncludesCache', 'outputIncludesReasoning', 'inputIncludesAudio', 'outputIncludesAudio'];
export const CATALOG_URL = 'https://models.dev/api.json';
// models.dev prices: flat token categories, the legacy `context_over_200k` tier, and `tiers`, a list of
// context tiers that each apply above their own `tier.size` input-context tokens. Anything else is refused.
export const LEGACY_CONTEXT_TIER = 200000;
function rates(value, code, message) {
  check(value && typeof value === 'object' && !Array.isArray(value), code, message);
  for (const [k, v] of Object.entries(value)) {
    check(TOKEN_FIELDS.includes(k), 'pricing-category', 'A pricing tier contains an unsupported category.');
    usd(v);
  }
}
function checkPrices(prices, retained) {
  check(
    prices && typeof prices === 'object' && !Array.isArray(prices),
    'pricing',
    retained
      ? 'The retained model price is incomplete.'
      : 'models.dev has no usable price for the provider and model actually selected. Stop before additional work.'
  );
  for (const [key, value] of Object.entries(prices)) {
    check(
      [...TOKEN_FIELDS, 'context_over_200k', 'tiers'].includes(key),
      'pricing-category',
      retained
        ? 'A retained pricing category is unsupported.'
        : 'The selected model has a pricing category Hurry Up cannot estimate reliably.'
    );
    if (key === 'context_over_200k') rates(value, 'pricing', 'The large-context pricing tier is invalid.');
    else if (key === 'tiers') {
      check(Array.isArray(value) && value.length <= 16, 'pricing', 'The context pricing tiers are invalid.');
      const sizes = new Set();
      for (const entry of value) {
        const { tier, ...rest } = entry ?? {};
        // Only context-size tiers are understood; any other tier kind makes the price unusable, never free.
        check(
          tier &&
            typeof tier === 'object' &&
            tier.type === 'context' &&
            Number.isSafeInteger(tier.size) &&
            tier.size > 0 &&
            Object.keys(tier).every(k => ['type', 'size'].includes(k)) &&
            !sizes.has(tier.size),
          'pricing-category',
          'A pricing tier is not a supported context tier.'
        );
        sizes.add(tier.size);
        rates(rest, 'pricing', 'A context pricing tier is invalid.');
      }
    } else usd(value);
  }
  check(
    prices.input !== undefined && prices.output !== undefined,
    'pricing',
    retained ? 'The retained model price is incomplete.' : 'The selected model has incomplete input or output pricing.'
  );
}
/** Rates for a request with `context` input-context tokens: the largest context tier it exceeds, else base rates. */
export function tierRates(prices, context) {
  const tiers = Array.isArray(prices.tiers)
    ? prices.tiers.filter(t => context > t.tier.size).sort((a, b) => b.tier.size - a.tier.size)
    : [];
  const base = Object.fromEntries(Object.entries(prices).filter(([k]) => TOKEN_FIELDS.includes(k)));
  if (tiers.length) {
    const { tier, ...over } = tiers[0];
    return { rates: { ...base, ...over }, tier: `over-${tier.size}` };
  }
  // `tiers`, when present, states the thresholds; the legacy field then only mirrors them.
  if (!Array.isArray(prices.tiers) && context > LEGACY_CONTEXT_TIER && prices.context_over_200k)
    return { rates: { ...base, ...prices.context_over_200k }, tier: 'over-200k' };
  return { rates: base, tier: 'base' };
}
// A listed price of $0 for both input and output is a router's pick-a-model entry (orcarouter/auto) or a subscription plan,
// not a real price: a cost limit on it would never trigger. Only a model named free, or one the installation's pricing map names
// on purpose, keeps a $0 price. Checked here, where a price is first taken, never on a retained price in a running request.
export const FREE_MODEL = /(^|[/:-])free$/i;
export function snapshot(catalog, provider, model, fetchedAt = new Date().toISOString(), { mapped = false } = {}) {
  id(provider);
  id(model);
  const entry = catalog?.[provider]?.models?.[model];
  check(
    entry?.cost && typeof entry.cost === 'object' && !Array.isArray(entry.cost),
    'pricing',
    'models.dev has no usable price for the provider and model actually selected. Stop before additional work.'
  );
  const prices = structuredClone(entry.cost);
  checkPrices(prices, false);
  check(
    mapped || FREE_MODEL.test(model) || !(Number(prices.input) === 0 && Number(prices.output) === 0),
    'pricing-zero',
    'models.dev lists the selected model at $0, which is not a real price. Stop before additional work.'
  );
  check(
    typeof fetchedAt === 'string' && Number.isFinite(Date.parse(fetchedAt)),
    'pricing',
    'The pricing observation has no valid acquisition date.'
  );
  return { source: CATALOG_URL, catalogHash: hash(catalog), fetchedAt, provider, model, prices };
}
export function validatePrice(price) {
  check(
    price?.source === CATALOG_URL && /^[a-f0-9]{64}$/.test(price.catalogHash) && Number.isFinite(Date.parse(price.fetchedAt)),
    'pricing',
    'The retained pricing context cannot be validated.'
  );
  id(price.provider);
  id(price.model);
  checkPrices(price.prices, true);
  return price;
}
export async function catalog({ fetcher = fetch, timeoutMs = 8000, maxBytes = 32 * 1024 * 1024 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetcher(CATALOG_URL, { signal, redirect: 'error' });
  check(response.ok && response.body, 'pricing-unavailable', 'models.dev pricing is unavailable. Stop before additional covered work.');
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      check(size <= maxBytes, 'pricing-size', 'The pricing catalog exceeds the safe download size.');
      chunks.push(Buffer.from(value));
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    check(value && typeof value === 'object' && !Array.isArray(value), 'pricing', 'The pricing catalog is invalid.');
    return value;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Missing categories require an explicit observation, not an assumed zero. */
export function estimate(price, observation) {
  validatePrice(price);
  check(
    price.provider === observation.provider && price.model === observation.model,
    'model',
    'Usage and pricing do not identify the same provider and model.'
  );
  check(
    /^[a-f0-9]{64}$/.test(price.catalogHash) && Number.isFinite(Date.parse(price.fetchedAt)),
    'pricing',
    'The retained pricing context cannot be validated.'
  );
  const tokens = observation.tokens,
    semantics = observation.semantics;
  check(
    tokens && semantics && Object.keys(tokens).every(k => TOKEN_FIELDS.includes(k)) && FLAGS.every(k => typeof semantics[k] === 'boolean'),
    'usage',
    'The host has not reported enough token-category information for a reliable estimate.'
  );
  for (const key of TOKEN_FIELDS) whole(tokens[key], `${key} token count`);
  const counts = { ...tokens };
  if (semantics.inputIncludesCache) counts.input -= counts.cache_read + counts.cache_write;
  if (semantics.outputIncludesReasoning) counts.output -= counts.reasoning;
  if (semantics.inputIncludesAudio) counts.input -= counts.input_audio;
  if (semantics.outputIncludesAudio) counts.output -= counts.output_audio;
  check(
    Object.values(counts).every(n => n >= 0),
    'usage-overlap',
    'Reported token categories overlap inconsistently.'
  );
  const context = counts.input + counts.cache_read + counts.cache_write + counts.input_audio;
  whole(context, 'context token count');
  const { rates, tier } = tierRates(price.prices, context);
  let total = 0n;
  for (const key of TOKEN_FIELDS) {
    if (!counts[key]) continue;
    const rate = rates[key] ?? (key === 'reasoning' ? rates.output : undefined);
    check(rate !== undefined, 'unpriced-usage', 'A reported token category has no usable models.dev price.');
    total += (BigInt(counts[key]) * nano(usd(rate)) + 999999n) / 1000000n;
  }
  return { amount: total.toString(), counts, tier, price: structuredClone(price) };
}
// Approximate estimates stand in for missing exact native usage and are always labeled.
// Size proxy: one token per four characters of text the integration legitimately saw, rounded up.
export const BASES = Object.freeze(['exact', 'approximate']),
  APPROXIMATION_SOURCES = Object.freeze(['host-counts', 'size-proxy']);
export function sizeTokens(characters) {
  whole(characters, 'character count');
  return Math.ceil(characters / 4);
}
export function observe(ledger, observation) {
  id(observation.id);
  id(observation.participant);
  whole(observation.revision, 'usage revision');
  check(observation.basis === undefined || BASES.includes(observation.basis), 'usage', 'Unknown usage basis.');
  // An approximation has revision 0, so any exact native revision replaces it.
  if (observation.basis === 'approximate')
    check(
      observation.revision === 0 && APPROXIMATION_SOURCES.includes(observation.source),
      'usage',
      'An approximate estimate needs revision 0 and a declared source.'
    );
  check(
    Object.hasOwn(ledger, observation.id) || Object.keys(ledger).length < 10000,
    'capacity',
    'Hurry Up reached its usage observation capacity.'
  );
  check(typeof observation.final === 'boolean', 'usage', 'The host did not say whether usage has settled.');
  const old = ledger[observation.id];
  if (old && observation.revision < old.observation.revision) return;
  // The same revision again changes nothing, except a price found for one recorded without any (its lookup failed): then only
  // the price differs, and the provider and model it names (a mapped price names its own) when the native provider and model
  // hashes name the same native model. Any other difference is a conflict.
  const named = o => typeof o.nativeProviderHash === 'string' && typeof o.nativeModelHash === 'string';
  const bare = o => canonical({ ...o, price: null, ...(named(o) ? { provider: null, model: null } : {}) });
  if (
    old &&
    observation.revision === old.observation.revision &&
    !(!old.conflict && !old.observation.price && observation.price && bare(old.observation) === bare(observation))
  ) {
    if (canonical(old.observation) !== canonical(observation)) old.conflict = true;
    return;
  }
  const covers = observation.covers ?? [observation.id];
  check(
    Array.isArray(covers) && covers.length > 0 && covers.length <= 10000 && new Set(covers).size === covers.length,
    'coverage',
    'The host reported ambiguous root/child usage coverage.'
  );
  covers.forEach(id);
  let priced = null;
  try {
    priced = estimate(observation.price, observation);
  } catch {
    /* Unknown is deliberately retained, never turned into free usage. */
  }
  ledger[observation.id] = { observation: structuredClone(observation), covers, priced, conflict: false };
}
export function total(ledger, expected = []) {
  // Keep a known subtotal when an unpriced aggregate arrives. Its uncovered portion
  // remains unknown; it must not erase already observed cost.
  const entries = Object.values(ledger).sort(
    (a, b) =>
      Number(Boolean(b.priced) && !b.conflict) - Number(Boolean(a.priced) && !a.conflict) ||
      b.covers.length - a.covers.length ||
      a.observation.id.localeCompare(b.observation.id)
  );
  const covered = new Set(),
    unknown = new Set(),
    equivalentByCoverage = new Map();
  let sum = 0n,
    provisional = false,
    approximate = 0n,
    approximated = false;
  for (const entry of entries) {
    const overlapping = entry.covers.filter(x => covered.has(x)).length;
    if (overlapping === entry.covers.length) {
      const equivalent = equivalentByCoverage.get(canonical([...entry.covers].sort()));
      if (equivalent && (equivalent.priced?.amount !== entry.priced?.amount || entry.conflict)) unknown.add(entry.observation.id);
      continue;
    }
    if (overlapping) {
      unknown.add(entry.observation.id);
      continue;
    }
    equivalentByCoverage.set(canonical([...entry.covers].sort()), entry);
    entry.covers.forEach(x => {
      covered.add(x);
    });
    if (!entry.priced || entry.conflict) unknown.add(entry.observation.id);
    else {
      sum += nano(entry.priced.amount);
      if (entry.observation.basis === 'approximate') {
        approximate += nano(entry.priced.amount);
        approximated = true;
      }
    }
    provisional ||= !entry.observation.final;
  }
  for (const activity of expected)
    if (!covered.has(activity)) {
      unknown.add(activity);
      provisional = true;
    }
  // `amount` includes approximate estimates; `approximateAmount` is that labeled portion.
  return {
    amount: sum.toString(),
    known: !unknown.size,
    unknown: [...unknown],
    provisional,
    approximate: approximated,
    approximateAmount: approximate.toString()
  };
}
export function quotaStart(request, q) {
  check(
    q?.attributable === true &&
      plain(q.accountHash, 128) &&
      q.accountHash.length > 0 &&
      plain(q.meter, 100) &&
      plain(q.unit, 40) &&
      plain(q.window, 100),
    'quota',
    'Reliable task-attributed quota information is unavailable. Stop before additional work.'
  );
  number(q.used, 'quota observation');
  whole(q.revision, 'quota revision');
  let allowance;
  if (request.kind === 'units') {
    check(request.unit === q.unit, 'quota-unit', 'The requested quota unit differs from the provider meter.');
    allowance = request.value;
  } else {
    number(q[request.basis], 'quota baseline');
    allowance = q[request.basis] * request.value;
  }
  if (['request', 'token'].includes(q.unit)) {
    whole(q.used, 'quota used');
    whole(allowance, 'quota allowance');
  }
  return {
    accountHash: q.accountHash,
    meter: q.meter,
    unit: q.unit,
    window: q.window,
    baseline: q.used,
    allowance,
    used: 0,
    revision: q.revision,
    known: true
  };
}
export function quotaUpdate(state, observation) {
  whole(observation.revision, 'quota revision');
  if (observation.revision < state.revision) return;
  const used = observation.used - state.baseline;
  const valid =
    observation.attributable === true &&
    observation.accountHash === state.accountHash &&
    observation.meter === state.meter &&
    observation.unit === state.unit &&
    observation.window === state.window &&
    Number.isFinite(used) &&
    used >= state.used;
  if (!valid || (state.revision === observation.revision && used !== state.used)) {
    state.known = false;
    state.revision = Math.max(state.revision, observation.revision);
    return;
  }
  Object.assign(state, { used, revision: observation.revision, known: true });
}
