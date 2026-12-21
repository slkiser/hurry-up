import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { read, clarify, intentOf, validateIntent, GRAMMAR_VERSION, GRAMMARS, modeOf, modeName, MODE_NAMES } from '../src/intent.mjs';
import { usd } from '../src/value.mjs';

const legacy = JSON.parse(readFileSync(new URL('./fixtures/readings.json', import.meta.url), 'utf8'));
test('pinned English readings remain recognized, with a separate grammar for structured shortcuts', () => {
  assert.equal(GRAMMAR_VERSION, 'hurry-up-reading/9');
  assert.ok(GRAMMARS.includes(legacy.grammar));
  assert.ok(legacy.readings.length >= 150);
  for (let i = 1; i <= 9; i++) assert.ok(GRAMMARS.includes('hurry-up-reading/' + i));
});
// Reuse every English fixture as pasted text, including large prompts, quotes, currencies, negations,
// delegation instructions and former bench prompts. Neither the reading nor evidence can depend on it.
for (const [i, e] of [...legacy.readings, ...legacy.clarifications].entries())
  test('opaque task text ' + i + ' ' + e.source, () => {
    const body = e.phrase + 'x'.repeat(e.pad ?? 0) + '\n' + (e.reply ?? '');
    for (const head of ['', 'Ordinary work', 'HURRY UP 10m', 'PERSIST 30m $2 nudge', '/hurry-up fix this in 10m']) {
      const prompt = head + '\n' + body;
      const r = read(prompt, { explicit: e.explicit === true });
      assert.deepEqual(r, read(head));
      if (r.status === 'active') {
        assert.deepEqual(intentOf(r, prompt).limits, r.limits);
        for (const span of r.evidence) assert.equal(prompt.slice(span.start, span.end), span.text);
      }
    }
  });
for (const cmd of [
  'hurry up',
  'HURRYUP',
  'hurry-up',
  '/hurry-up',
  '$hurry-up',
  '/skill:hurry-up',
  'persist',
  '/persist',
  '$persist',
  '/skill:persist'
]) {
  for (const [token, timeMs] of [
    ['30s', 30000],
    ['10m', 600000],
    ['1.5h', 5400000],
    ['1h30m', 5400000],
    ['2d', 172800000],
    ['1d2h3m4s', 93784000],
    ['0.001s', 1]
  ]) {
    test(cmd + ' ' + token + ' accepts mixed case, whitespace and exact amounts', () => {
      const prompt = ' \t' + cmd.toUpperCase().replace(' ', ' \t ') + '  ' + token.toUpperCase() + '\t50C KiLL\nstop';
      const r = read(prompt);
      assert.equal(r.status, 'active');
      assert.deepEqual(r.limits, { timeMs, cost: usd('0.50') });
      assert.deepEqual(r.rule, { any: ['time', 'cost'] });
      assert.equal(r.persistent, cmd.endsWith('persist'));
      assert.equal(r.mode, 'immediate');
      assert.deepEqual(intentOf(r, prompt).strictness, { time: 'nominal', cost: 'nominal' });
      for (const quoted of [
        '"' + prompt + '"',
        '> ' + prompt,
        '`' + prompt + '`',
        '```\n' + prompt + '\n```',
        '<history>' + prompt + '</history>'
      ])
        assert.equal(read(quoted).status, 'inactive');
    });
  }
}
test('modes retain their stored names, explicit overrides and installed defaults', () => {
  assert.deepEqual(MODE_NAMES, { finish: 'nudge', 'stop-now': 'stop-and-report', immediate: 'kill' });
  for (const [stored, name] of Object.entries(MODE_NAMES)) {
    assert.equal(modeName(stored), name);
    assert.equal(modeOf(name), stored);
    assert.equal(modeOf(stored), stored);
    assert.equal(read('HURRY UP 5m', { mode: name }).mode, stored);
    assert.equal(read('PERSIST 5m ' + name).mode, stored);
  }
  assert.equal(read('PERSIST $0.000000001 stop', { mode: 'kill' }).mode, 'stop-now');
  assert.equal(read('HURRY UP $0.000000001').limits.cost, '1');
  assert.equal(modeOf('toString'), undefined);
});
test('invalid or conflicting structured tokens cannot install a partial limit', () => {
  for (const item of ['1m 2m', '$2 $3', '1m stop kill', '0m', '1.1ms', '0c', '$0', '$0.0000000001', '1h3h', '10m1h', '9007199254740992s']) {
    const prompt = 'PERSIST ' + item;
    const r = read(prompt);
    assert.equal(r.status, 'ask', item);
    assert.deepEqual(r.limits, item === '1m stop kill' ? { timeMs: 60000 } : {});
    assert.equal(clarify(prompt, r, 'guess').reading.status, 'ask');
    const answer = clarify(prompt, r, 'HURRY UP 10m');
    assert.equal(intentOf(answer.reading, answer.request).limits.timeMs, 600000);
  }
});
test('evidence must identify the exact token on the first line', () => {
  const prompt = 'HURRY UP 10m\n"10m"';
  const i = intentOf(read(prompt), prompt);
  assert.throws(() => validateIntent({ ...i, limits: { timeMs: 1200000 } }), { code: 'intent-evidence' });
  for (const evidence of [[], [{ ...i.evidence[0], text: '11m' }], [{ ...i.evidence[0], start: 14, end: 17 }]])
    assert.throws(() => validateIntent({ ...i, evidence }), { code: 'intent-evidence' });
});
test('installed skill bodies are opaque, including in explicit prompts', () => {
  for (const name of ['hurry-up', 'persist']) {
    const text = readFileSync(new URL('../skills/' + name + '/SKILL.md', import.meta.url), 'utf8');
    assert.equal(read(text, { explicit: true }).status, 'inactive');
    assert.deepEqual(read('/hurry-up 1m\n' + text), read('/hurry-up 1m'));
  }
});

test('whole first-line requests keep their exact time and spend spans, including words and terminal punctuation', () => {
  for (const [line, limits, persistent] of [
    ['Use hurry up for 4 hours', { timeMs: 14400000 }, false],
    ['Please use HURRY-UP 5 hours', { timeMs: 18000000 }, false],
    ['Use persist for 30 minutes', { timeMs: 1800000 }, true],
    ['Please use persist for $2', { cost: usd(2) }, true],
    ['Use hurry-up for 2h and $5', { timeMs: 7200000, cost: usd(5) }, false],
    ['Use persist for $2 and 1.5 hours!', { timeMs: 5400000, cost: usd(2) }, true],
    ['HURRY UP 4h.', { timeMs: 14400000 }, false],
    ['Use hurry up for 4 hours.', { timeMs: 14400000 }, false],
    ['PERSIST 30m!', { timeMs: 1800000 }, true],
    ['$persist $0.01.', { cost: usd('0.01') }, true]
  ]) {
    const prompt = ' \t' + line + ' \r\nHURRY UP 1m?';
    const r = read(prompt);
    assert.equal(r.status, 'active', line);
    assert.equal(r.persistent, persistent);
    assert.deepEqual(intentOf(r, prompt).limits, limits);
    assert.equal(r.evidence.length, Object.keys(limits).length);
    for (const e of r.evidence) assert.equal(prompt.slice(e.start, e.end), e.text);
    assert.equal(read(prompt, { grammar: 'hurry-up-reading/8' }).status, line === '$persist $0.01.' ? 'ask' : 'inactive');
  }
});
test('phrase grammar rejects quotes, instructions, questions, negation, missing values and trailing task prose', () => {
  for (const line of [
    'Use hurry up for 4 hours to refactor the parser',
    "Don't use hurry up for 4 hours",
    'Never use persist for 30 minutes',
    'Do not use hurry-up for 5m',
    'Use persist for not 5m',
    'Use hurry up for 4 hours?',
    'PERSIST $2?',
    'HURRY UP 5m?!',
    'Use 4 hours',
    'Use hurry up',
    'Please use persist for',
    'Example: Use hurry up for 4 hours',
    '> Use persist for 30m',
    '"Use hurry up for 4 hours."',
    '`Use persist for $2`',
    'Use hurry up for 2h and',
    'Use persist for 5m and run tests',
    'HURRY UP EXTEND 4h.',
    'PERSIST SET 10m',
    'How to use persist for $2'
  ])
    assert.equal(read(line).status, 'inactive', line);
});
