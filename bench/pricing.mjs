import fs from 'node:fs';
import path from 'node:path';
import { check, hash, noLinks, readJSON, writeJSON } from './util.mjs';

import { snapshot, tierRates } from '../src/pricing.mjs';

const priceStore = profile => profile.priceStore ?? profile.taskStore;
export function priceFile(profile) {
  return path.join(priceStore(profile), 'prices.json');
}
// The exact downloaded catalog bytes. Product cells seed the installed product's own pricing cache from it,
// so a run prices with the catalog the plan was approved against, and fixtures take the same path offline.
export function catalogFile(profile) {
  return path.join(priceStore(profile), 'prices-catalog.json');
}
// Each route's models.dev identity is checked with the product's own snapshot rules: a price the product
// would refuse cannot be prepared (the bench once accepted a narrower category list than models.dev ships).
// `catalogPath` prepares from an already downloaded models.dev api.json instead of downloading it.
export async function preparePrices(profile, { allowDownloads = false, fetchImpl = fetch, catalogPath } = {}) {
  let bytes;
  if (catalogPath) {
    bytes = fs.readFileSync(catalogPath);
    check(bytes.length <= 32 * 1024 * 1024, 'PRICE_SIZE', 'models.dev catalog exceeds bound.');
  } else {
    check(allowDownloads, 'DOWNLOAD_CONSENT', 'Price metadata preparation requires --allow-downloads.', 2);
    const response = await fetchImpl('https://models.dev/api.json', { redirect: 'error', signal: AbortSignal.timeout(30000) });
    check(response.ok, 'PRICE_DOWNLOAD', 'models.dev metadata download failed.');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      check(size <= 32 * 1024 * 1024, 'PRICE_SIZE', 'models.dev response exceeds bound.');
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  }
  const catalog = JSON.parse(bytes.toString()),
    catalogHash = hash(catalog),
    routes = {};
  for (const [id, r] of Object.entries(profile.routes)) {
    let price;
    try {
      price = snapshot(
        { [r.modelsDev.provider]: { models: { [r.modelsDev.model]: catalog[r.modelsDev.provider]?.models?.[r.modelsDev.model] } } },
        r.modelsDev.provider,
        r.modelsDev.model
      );
    } catch (e) {
      check(
        false,
        e.code === 'pricing-category' ? 'PRICE_CATEGORY' : 'PRICE_MISSING',
        e.code === 'pricing-category'
          ? 'The selected price contains a category Hurry Up cannot estimate.'
          : 'An exact models.dev identity has no usable price.',
        2
      );
    }
    routes[id] = { routeHash: hash(r), identity: r.modelsDev, cost: price.prices, catalogHash };
  }
  fs.mkdirSync(priceStore(profile), { recursive: true, mode: 0o700 });
  noLinks(catalogFile(profile));
  fs.writeFileSync(catalogFile(profile), bytes, { mode: 0o600 });
  const receipt = {
    version: 1,
    source: 'https://models.dev/api.json',
    catalogHash,
    downloadHash: hash(bytes),
    at: new Date().toISOString(),
    ...(catalogPath ? { origin: 'local-catalog-file' } : {}),
    routes
  };
  writeJSON(priceFile(profile), receipt);
  return receipt;
}
// The prepared catalog, verified against the receipt the plan bound. Null when prices were never prepared.
export function preparedCatalog(profile, receipt = retainedPrices(profile)) {
  if (!receipt) return null;
  const file = catalogFile(profile);
  check(fs.existsSync(file), 'PRICE_CATALOG', 'The prepared models.dev catalog is missing; prepare prices again.');
  const bytes = fs.readFileSync(file);
  check(hash(bytes) === receipt.downloadHash, 'PRICE_DRIFT', 'The prepared models.dev catalog changed since preparation.');
  const catalog = JSON.parse(bytes.toString());
  check(hash(catalog) === receipt.catalogHash, 'PRICE_DRIFT', 'The prepared models.dev catalog changed since preparation.');
  return catalog;
}
export function retainedPrices(profile) {
  const f = priceFile(profile);
  return fs.existsSync(f) ? readJSON(f) : null;
}
function scaled(value) {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,9})?$/.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  return BigInt(whole) * 1000000000n + BigInt(frac.padEnd(9, '0'));
}
// Independent nano-USD comparison. The public estimator rounds each nonzero
// request/category upward to one nanodollar; do not flatten context tiers.
export function independentCost(events, requests, cost) {
  let total = 0n;
  for (const request of requests) {
    const rows = events.filter(e => e.kind === 'usage' && e.requestId === request.requestId),
      final = rows.findLast(e => e.final === true);
    if (!final) return null;
    const usage = Object.assign({}, ...rows.map(e => e.usage));
    let input = usage.input_tokens ?? usage.prompt_tokens,
      output = usage.output_tokens ?? usage.completion_tokens;
    const cached =
        usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0,
      write = usage.cache_creation_input_tokens ?? 0;
    if (![input, output, cached, write].every(x => Number.isSafeInteger(x) && x >= 0)) return null;
    // Anthropic input excludes cache classes; OpenAI input includes cache reads.
    const reasoning =
      usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? 0;
    const inputAudio = usage.input_tokens_details?.audio_tokens ?? usage.prompt_tokens_details?.audio_tokens ?? 0,
      outputAudio = usage.output_tokens_details?.audio_tokens ?? usage.completion_tokens_details?.audio_tokens ?? 0;
    if (![reasoning, inputAudio, outputAudio].every(x => Number.isSafeInteger(x) && x >= 0)) return null;
    if (request.protocol !== 'messages') {
      input -= cached + write + inputAudio;
      output -= reasoning + outputAudio;
    }
    if (
      input < 0 ||
      output < 0 ||
      (usage.server_tool_use && Object.values(usage.server_tool_use).some(n => n !== 0)) ||
      usage.iterations?.length ||
      usage.speed === 'fast' ||
      usage.cache_creation?.ephemeral_1h_input_tokens
    )
      return null;
    const { rates } = tierRates(cost, input + cached + write + inputAudio);
    for (const [tokens, rate] of [
      [input, rates.input],
      [output, rates.output],
      [cached, rates.cache_read],
      [write, rates.cache_write],
      [reasoning, rates.reasoning ?? rates.output],
      [inputAudio, rates.input_audio],
      [outputAudio, rates.output_audio]
    ]) {
      if (!tokens) continue;
      const units = scaled(rate);
      if (units === null) return null;
      total += (BigInt(tokens) * units + 999999n) / 1000000n;
    }
  }
  return `${total / 1000000000n}.${String(total % 1000000000n).padStart(9, '0')}`;
}
