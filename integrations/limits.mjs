#!/usr/bin/env node
import { stripVTControlCharacters } from 'node:util';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { home, read, clock } from '../src/store.mjs';
import { hash } from '../src/value.mjs';
import { dollars } from '../src/intent.mjs';
import { tick, values, reached, stateStatus, exactDuration, spendText } from '../src/core.mjs';
import { inspectRecords } from '../installer/lifecycle.mjs';
import { hostProcessRunning } from './processes.mjs';
const left = ms => {
  const m = Math.floor(ms / 60000);
  return ms < 60000
    ? `${exactDuration(Math.max(0, ms))} left`
    : m < 60
      ? `${m}m left`
      : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m left`;
};
/** The label for a request: its limits and what is left of them, or null when it sets none. */
export function limitLabel(receipt) {
  if (receipt?.awaiting) return 'waiting for your answer';
  const s = receipt?.state;
  if (!s || receipt.closed || !Object.keys(s.intent.limits).length) return null;
  const v = values(s),
    view = s.version === 1 ? stateStatus(s, v) : null;
  if (view?.status === 'triggered' || (!view && s.triggered)) return 'limit reached';
  return (
    [
      view?.reason,
      v.time && left(v.time.limit - v.time.used),
      v.cost &&
        (v.cost.unknown
          ? `cost unknown · ${dollars(v.cost.limit)} limit`
          : `${v.cost.approximate ? '~' : ''}${spendText(v.cost.used, v.cost.approximate)} of ${dollars(v.cost.limit)}`),
      v.quota && (v.quota.unknown ? 'quota unknown' : `${v.quota.used} of ${v.quota.limit} ${s.quota.unit}`)
    ]
      .filter(Boolean)
      .join(' · ') || null
  );
}

// The requests with a limit that are running on this machine, in every CLI Hurry Up is installed for, with the amount left for each request.
//   node limits.mjs           prints them once (`hurry-up limits` too);
//   node limits.mjs --watch   shows them again every second until Q is pressed.
// A request is listed while `hurry-up recover` would keep it as possibly running; one recover would close (no activity for an
// hour while no process of its CLI runs) is counted, not listed, and one whose CLI provably exited is left out. A request
// waiting for the user's answer, with nothing running for it, is listed until it has had no activity for an hour.
const IDLE_MS = 60 * 60000;
const names = directory => {
  try {
    return readdirSync(directory).sort();
  } catch {
    return [];
  }
};
/** { running: [{ host, request, started, label }], idle } for the requests with a limit, the earliest first. processes(host)
 * tells whether a process of that CLI is running (integrations/processes.mjs). */
export function currentLimits(env = process.env, now = clock(), { processes = hostProcessRunning } = {}) {
  const base = join(home(env), 'installations'),
    running = [],
    seen = new Map();
  let idle = 0;
  // Asked once per CLI however many installations it has.
  const cli = host => {
    if (!seen.has(host)) seen.set(host, processes(host));
    return seen.get(host);
  };
  for (const id of names(base)) {
    let installation;
    try {
      installation = JSON.parse(read(join(base, id, 'installation.json')));
    } catch {
      continue;
    }
    if (typeof installation?.host !== 'string') continue;
    const verdicts = new Map(
      inspectRecords(join(base, id), { host: installation.host, now: now.wall, processes: cli }).map(r => [r.path, r.verdict])
    );
    const turns = join(base, id, 'runtime', 'turns');
    for (const name of names(turns).filter(n => n.endsWith('.json'))) {
      let receipt;
      try {
        const e = JSON.parse(read(join(turns, name)));
        if (e.checksum === hash(e.value)) receipt = e.value;
      } catch {
        /* Unreadable: not listed. */
      }
      if (!receipt || receipt.closed || (!receipt.awaiting && !Object.keys(receipt.state?.intent?.limits ?? {}).length)) continue;
      const last = Math.max(
        receipt.state?.clock?.wall ?? 0,
        receipt.received?.wall ?? 0,
        ...(receipt.clarifications ?? []).map(c => c.received?.wall ?? 0)
      );
      const verdict =
        verdicts.get(join(turns, name)) ?? (receipt.awaiting && !receipt.recovered && now.wall - last < IDLE_MS ? 'running' : null);
      if (verdict === 'idle') {
        idle++;
        continue;
      }
      if (verdict !== 'running') continue;
      // As of now: the time used since the last step, and a limit reached since then.
      const view = structuredClone(receipt);
      if (view.state)
        try {
          tick(view.state, now);
          view.state.triggered ||= reached(view.state.intent.rule, values(view.state));
        } catch {
          /* A changed clock: as last recorded. */
        }
      running.push({
        host: installation.host,
        request: typeof receipt.request === 'string' ? receipt.request : '',
        started: receipt.state?.start?.wall ?? receipt.received?.wall ?? 0,
        label: limitLabel(view) ?? 'limit set'
      });
    }
  }
  return { running: running.sort((a, b) => a.started - b.started), idle };
}

// Terminal cells, for each grapheme (what a terminal draws as one character): two for East Asian wide characters and emoji,
// none for joiners and variation selectors on their own.
const WIDE =
  /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\p{Regional_Indicator}|\u20e3/u;
const ZERO = /\p{M}|[​-‏︀-️]/u;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = text => Array.from(GRAPHEMES.segment(text), s => s.segment);
const cellsOf = g =>
  WIDE.test(g) || (/\p{Extended_Pictographic}/u.test(g) && /[\u200d\ufe0f]/u.test(g)) ? 2 : [...g].every(ch => ZERO.test(ch)) ? 0 : 1;
export const cells = text => graphemes(text).reduce((n, g) => n + cellsOf(g), 0);
/** text cut to room terminal cells, with … where it was cut. */
export function fit(text, room) {
  if (cells(text) <= room) return text;
  let out = '',
    used = 0;
  for (const g of graphemes(text)) {
    const w = cellsOf(g);
    if (used + w > room - 1) break;
    out += g;
    used += w;
  }
  return `${out}…`;
}
const ago = ms => {
  const m = Math.floor(Math.max(0, ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m ago`;
};
/** The list as text lines no wider than width cells: for each request its CLI and what is left, then the start of what was
 * asked and when (only what was asked below 30 cells). */
const clean = text =>
  stripVTControlCharacters(text)
    .replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .trim();
export function limitsText({ running, idle }, now = Date.now(), width = 64) {
  const lines = running.length ? [] : [fit('No active requests with a limit.', width)];
  for (const r of running) {
    if (lines.length) lines.push('');
    lines.push(fit(clean(`${r.host} · ${r.label}`), width));
    const asked = clean(r.request);
    if (width < 30) {
      lines.push(fit(`  ${asked}`, width));
      continue;
    }
    const shown = fit(asked, width - 16);
    lines.push(`  ${shown}${' '.repeat(Math.max(0, width - 14 - cells(shown)))}${ago(now - r.started).padStart(12)}`);
  }
  if (idle)
    lines.push(
      '',
      fit(
        idle === 1 ? '1 request has had no activity for at least an hour.' : `${idle} requests have had no activity for at least an hour.`,
        width
      )
    );
  return lines;
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const width = () => Math.max(1, Math.min(process.stdout.columns || 64, 120));
  if (!process.argv.includes('--watch')) process.stdout.write(limitsText(currentLimits(), Date.now(), width()).join('\n') + '\n');
  else {
    // Redrawn in place every second, scrolled with the arrow keys; the popup closes when this exits.
    let offset = 0;
    const draw = () => {
      const lines = limitsText(currentLimits(), Date.now(), width()),
        room = Math.max(1, (process.stdout.rows || 18) - 2),
        over = lines.length > room;
      offset = Math.max(0, Math.min(offset, lines.length - room));
      const footer = !process.stdin.isTTY ? '' : fit(over ? 'Up/Down scroll · Q closes' : 'Q closes', width());
      process.stdout.write(`\x1b[H\x1b[2J${lines.slice(offset, offset + room).join('\n')}\x1b[${room + 2};1H${footer}`);
    };
    process.stdout.write('\x1b[?25l');
    draw();
    const timer = setInterval(draw, 1000);
    const close = () => {
      clearInterval(timer);
      process.stdout.write('\x1b[?25h\n');
      process.exit(0);
    };
    const SCROLL = { up: -1, k: -1, down: 1, j: 1, pageup: -10, pagedown: 10 };
    if (process.stdin.isTTY) {
      // Node reads whole keys, also when one arrives in pieces or several arrive together.
      (await import('node:readline')).emitKeypressEvents(process.stdin);
      process.stdin.setRawMode(true);
      process.stdin.on('keypress', (text, key) => {
        const name = key?.ctrl || key?.meta ? null : (key?.name ?? text);
        if (!Object.hasOwn(SCROLL, name)) return close();
        offset += SCROLL[name];
        draw();
      });
    }
    process.stdout.on('resize', draw);
    process.on('SIGTERM', close).on('SIGINT', close).on('SIGHUP', close);
  }
}
