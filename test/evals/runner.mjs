import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { readJSON } from '../../bench/util.mjs';
import { hash } from '../../src/value.mjs';
import { wrappers, lifecycle, automation, contention } from './product.mjs';
import { continuation, recovery } from './providers.mjs';
import { delegation, rules } from './traces.mjs';

const load = path => readJSON(resolve(import.meta.dirname, path));
const catalog = load('cases/tier-a.json');
const fixtures = { ...load('fixtures/product.json'), ...load('fixtures/traces.json') };
const graders = { wrappers, continuation, lifecycle, contention, recovery, automation, delegation, rules };
const byId = new Map(catalog.cases.map(item => [item.id, item]));
const classes = new Set(['gateway', 'high-demand', 'quota-reset', 'stream-disconnect', 'success', 'quota-exhausted', 'unknown']);

function row(item, checks, provider = []) {
  const { id, fixture, invariants } = item;
  if (
    !isDeepStrictEqual(Object.keys(checks).sort(), [...invariants].sort()) ||
    !Object.values(checks).every(value => typeof value === 'boolean') ||
    !provider.every(value => classes.has(value))
  )
    throw new Error('Invalid evidence');
  const status = Object.values(checks).every(Boolean) ? 'passed' : 'failed';
  return { id, status, checks, provider, digest: hash({ id, input: fixtures[fixture], checks, provider }) };
}

async function evaluate(item, baseline) {
  const cleanup = [];
  const t = { after: fn => cleanup.push(fn) };
  let output;
  const errors = [];
  try {
    const result = await graders[item.fixture](t, fixtures[item.fixture], baseline === 'legacy');
    output = row(item, result.checks ?? result, result.classes);
  } catch (error) {
    errors.push(error);
  }
  for (const fn of cleanup.reverse()) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
  return output;
}

function report(baseline, cases) {
  if (!['working', 'legacy'].includes(baseline) || !cases.length || new Set(cases.map(r => r.id)).size !== cases.length)
    throw new Error('Invalid report');
  const passed = cases.filter(r => r.status === 'passed').length;
  return { version: 1, tier: 'A', baseline, passed, failed: cases.length - passed, cases };
}

function summary(output) {
  for (const { id, status, checks } of output.cases) {
    const failed = Object.keys(checks).filter(key => !checks[key]);
    console.log([status, id, ...failed].join(' '));
  }
  console.log(`${output.passed} passed, ${output.failed} failed`);
}

async function main([command, ...args]) {
  const string = { type: 'string' };
  const options = {
    list: { json: { type: 'boolean' } },
    run: { case: string, baseline: { ...string, default: 'working' }, json: { type: 'boolean' }, report: string },
    report: { input: string }
  };
  if (!Object.hasOwn(options, command)) throw new Error('Invalid command');
  const { values } = parseArgs({ args, options: options[command] });
  if (command === 'list') {
    console.log(values.json ? JSON.stringify(catalog) : [...byId.keys()].join('\n'));
    return;
  }
  if (command === 'report') {
    const input = readJSON(values.input);
    // Never echo arbitrary fields from a file, even in an error.
    const cases = input.cases.map(r => row(byId.get(r.id), r.checks, r.provider));
    const output = report(input.baseline, cases);
    if (!isDeepStrictEqual(input, output)) throw new Error('Invalid report');
    summary(output);
    return;
  }
  const selected = values.case === 'all' ? catalog.cases : [byId.get(values.case)];
  if (!selected[0] || !['working', 'legacy'].includes(values.baseline)) throw new Error('Invalid selection');
  const cases = [];
  for (const item of selected) cases.push(await evaluate(item, values.baseline));
  const output = report(values.baseline, cases);
  const json = JSON.stringify(output);
  if (values.report !== undefined) {
    mkdirSync(dirname(resolve(values.report)), { recursive: true });
    writeFileSync(values.report, json + '\n', { flag: 'wx', mode: 0o600 });
  }
  if (values.json) console.log(json);
  else summary(output);
  if (output.failed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main(process.argv.slice(2));
  } catch {
    console.error('Eval error. Check the command, case, input and output paths.');
    process.exitCode = 2;
  }
}
