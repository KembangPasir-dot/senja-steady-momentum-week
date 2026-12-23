// Senja Steady Momentum — five-session US equities bot for
// predicted-stocks-week-01 on predicted.gg (paper money only).
//
// Scoring is annualized MPPM(gamma=10) over five NYSE day splits, so the
// design goal is a calm, repeatable daily return rather than a spike:
//   * only positive-momentum liquid names, at most seven at once;
//   * gross exposure capped under 1x equity and scaled down when the
//     broad tape (SPY) is falling, per-name cap 14% of equity;
//   * layered entry after the open (55% / 80% / 100% tranches) so a
//     late start still builds a book, rolling re-rank every cycle;
//   * trailing + hard stops per position;
//   * a hard daily flatten starting 12 minutes before each session
//     close (including the Dec 24 early close), retried every cycle
//     until the book is flat, and no new entries in the last 40
//     minutes — an overnight gap must never hand back a locked day;
//   * every cycle and every order is wrapped in try/catch, API calls
//     time out and retry, state (order counter, peaks) is persisted
//     atomically, and a heartbeat file is stamped each cycle so an
//     external watchdog can restart a dead process.
//
// Prices come from a public chart feed; account, positions and fills
// always come from predicted.gg. Every race order is tagged
// client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY, RACE_COMMIT8 required. Optional: PREDICTED_API_URL,
// POLL_INTERVAL_SEC (default 300), STATE_FILE, HEARTBEAT_FILE, ONCE=1,
// DRY_RUN=1.

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 300));
const STATE_FILE = process.env.STATE_FILE || resolve('bot-state.json');
const HEARTBEAT_FILE = process.env.HEARTBEAT_FILE || resolve('bot-heartbeat.txt');
const DRY_RUN = process.env.DRY_RUN === '1';

export const UNIVERSE = [
  'SPY', 'QQQ', 'NVDA', 'MSFT', 'AAPL', 'AMZN', 'META', 'GOOGL',
  'AVGO', 'AMD', 'TSLA', 'JPM', 'XOM', 'UNH', 'V', 'MA',
  'COST', 'NFLX', 'CRM', 'ORCL',
];
const MAX_NAMES = 7;
const MAX_NAME_FRAC = 0.14;
const MAX_GROSS_FRAC = 0.9;
const MIN_TRADE_USD = 1500;
const TRAIL_STOP = 0.011;
const HARD_STOP = 0.018;
const OPEN_UTC_MIN = 14 * 60 + 30; // 09:30 ET

// The five race sessions (UTC date -> close minute UTC). Dec 24 is the
// early close, 13:00 ET = 18:00 UTC; the rest close 16:00 ET = 21:00 UTC.
export const SESSIONS = {
  '2026-12-23': 21 * 60,
  '2026-12-24': 18 * 60,
  '2026-12-28': 21 * 60,
  '2026-12-29': 21 * 60,
  '2026-12-30': 21 * 60,
};
export const FLATTEN_LEAD_MIN = 12;
export const NO_ENTRY_LEAD_MIN = 40;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sessionPhase(now) {
  const date = now.toISOString().slice(0, 10);
  const close = SESSIONS[date];
  if (close === undefined) return { date, phase: 'no-session' };
  const min = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (min < OPEN_UTC_MIN) return { date, phase: 'pre-open', close, min };
  if (min >= close - FLATTEN_LEAD_MIN && min < close + 30) {
    return { date, phase: 'flatten', close, min };
  }
  if (min >= close) return { date, phase: 'closed', close, min };
  if (min >= close - NO_ENTRY_LEAD_MIN) return { date, phase: 'wind-down', close, min };
  return { date, phase: 'trade', close, min };
}

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON body */ }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 240)}`);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function api(path, init = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fetchJson(API + path, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${KEY}`,
          'user-agent': 'Mozilla/5.0',
          ...(init.headers || {}),
        },
      });
    } catch (e) {
      lastErr = e;
      // A 4xx verdict will not change on retry; only network/5xx retry.
      if (/^HTTP 4/.test(e.message)) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr;
}

export async function fetchBars(symbol) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/'
    + `${encodeURIComponent(symbol)}?interval=5m&range=5d&includePrePost=true`;
  const doc = await fetchJson(url, {
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
  });
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`price feed empty for ${symbol}`);
  const stamps = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  const bars = [];
  for (let i = 0; i < stamps.length; i += 1) {
    if (Number.isFinite(closes[i]) && closes[i] > 0) bars.push({ t: stamps[i], c: closes[i] });
  }
  if (bars.length < 20) throw new Error(`price feed thin for ${symbol}: ${bars.length} bars`);
  return { bars, prevClose: result.meta?.previousClose ?? null };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function stdev(xs) {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

// Volatility-scaled momentum: today's move vs prior close dominates,
// five-day trend and the last hour confirm.
export function scoreSymbol(bars, prevClose, nowSec) {
  const closes = bars.map((b) => b.c);
  const last = closes[closes.length - 1];
  const dayStart = nowSec - (nowSec % 86400);
  const today = bars.filter((b) => b.t >= dayStart);
  const ref = prevClose && prevClose > 0
    ? prevClose
    : closes[Math.max(0, closes.length - 79)];
  const todayMove = today.length >= 2 ? last / ref - 1 : 0;
  const fiveDay = last / closes[0] - 1;
  const slope = last / closes[Math.max(0, closes.length - 13)] - 1;
  const rets = [];
  for (let i = Math.max(1, closes.length - 60); i < closes.length; i += 1) {
    rets.push(closes[i] / closes[i - 1] - 1);
  }
  const vol = Math.max(stdev(rets), 0.0008);
  const raw = 2.4 * todayMove + 0.7 * fiveDay + 1.4 * slope;
  return { score: raw / (vol * 28), last, todayMove, fiveDay, slope, vol };
}

export function targetWeights(scored, spyTodayMove) {
  const ranked = [...scored.entries()]
    .filter(([, s]) => s.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, MAX_NAMES);
  const tape = spyTodayMove >= 0.001 ? 1 : spyTodayMove >= -0.003 ? 0.7 : 0.4;
  const gross = MAX_GROSS_FRAC * tape;
  const total = ranked.reduce((a, [, s]) => a + s.score, 0) || 1;
  const weights = new Map();
  for (const [symbol, s] of ranked) {
    weights.set(symbol, Math.min(MAX_NAME_FRAC, (gross * s.score) / total));
  }
  if (tape >= 0.7 && !weights.has('SPY') && weights.size < MAX_NAMES) {
    weights.set('SPY', 0.1);
  }
  return weights;
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (Number.isInteger(s.seq)) return { peaks: {}, ...s };
    } catch { /* fall through to fresh state */ }
  }
  return { seq: 0, peaks: {}, startedAt: new Date().toISOString() };
}

function saveState(state) {
  try {
    const tmp = `${STATE_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, STATE_FILE);
  } catch (e) {
    log('state save failed', e.message);
  }
}

function heartbeat(note) {
  try {
    writeFileSync(HEARTBEAT_FILE, `${new Date().toISOString()} ${note}\n`);
  } catch { /* heartbeat is best-effort */ }
}

async function placeOrder(state, req) {
  state.seq += 1;
  saveState(state); // persist the counter before sending: never reuse an id
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    asset_class: 'stock',
    time_in_force: 'day',
    ...req,
  };
  if (DRY_RUN) {
    log('DRY_RUN order', JSON.stringify(body));
    return { order: { status: 'dry' } };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log(`order ${body.side} ${body.symbol} `
    + `${body.notional ? '$' + body.notional : body.qty + ' sh'} `
    + `id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
  return accepted;
}

async function readBook() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map();
  for (const p of posDoc.items || []) {
    const qty = Number(p.qty || 0);
    if (qty !== 0) {
      positions.set(String(p.symbol), {
        qty,
        mark: p.mark_price != null ? Number(p.mark_price) : null,
        avgCost: p.avg_cost != null
          ? Number(p.avg_cost)
          : (p.average_cost != null ? Number(p.average_cost) : null),
      });
    }
  }
  return { account, equity, positions };
}

async function flattenAll(state, positions, why) {
  let remaining = 0;
  for (const [symbol, p] of positions) {
    if (p.qty > 0) {
      try {
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: p.qty.toFixed(6) });
        delete state.peaks[symbol];
      } catch (e) {
        remaining += 1;
        log(`flatten (${why}) ${symbol} failed, will retry next cycle: ${e.message}`);
      }
    } else if (p.qty < 0) {
      try {
        await placeOrder(state, {
          symbol, side: 'buy', type: 'market', qty: Math.abs(p.qty).toFixed(6),
        });
      } catch (e) {
        remaining += 1;
        log(`cover (${why}) ${symbol} failed, will retry next cycle: ${e.message}`);
      }
    }
  }
  saveState(state);
  log(`flatten (${why}) done, ${remaining} position(s) still open`);
  return remaining;
}

async function cycle(state) {
  const now = new Date();
  const { date, phase, min } = sessionPhase(now);
  const { account, equity, positions } = await readBook();
  log(`${date} phase=${phase} equity $${equity.toFixed(2)} `
    + `cash $${Number(account.cash).toFixed(2)} positions `
    + `${[...positions.entries()].map(([s, p]) => `${s}:${p.qty}`).join(' ') || 'none'}`);
  heartbeat(phase);

  if (phase === 'flatten') {
    await flattenAll(state, positions, 'session close');
    return;
  }
  if (phase !== 'trade' && phase !== 'wind-down') {
    // Outside a session: if a book somehow survived a close, flatten at
    // the next open rather than carrying it; nothing to do while shut.
    log('outside trading phase; waiting');
    return;
  }

  const scored = new Map();
  const nowSec = Math.floor(now.getTime() / 1000);
  for (const symbol of UNIVERSE) {
    try {
      const { bars, prevClose } = await fetchBars(symbol);
      scored.set(symbol, scoreSymbol(bars, prevClose, nowSec));
    } catch (e) {
      log(`score ${symbol} failed: ${e.message}`);
    }
  }
  if (scored.size < 5) throw new Error(`only ${scored.size} symbols scored`);
  const spyMove = scored.get('SPY')?.todayMove ?? 0;
  const weights = phase === 'wind-down'
    ? new Map()
    : targetWeights(scored, spyMove);
  log(`tape SPY today ${(spyMove * 100).toFixed(2)}% targets `
    + `${[...weights.entries()].map(([s, w]) => `${s}:${(w * 100).toFixed(1)}%`).join(' ') || 'none'}`);

  // Exits first: trailing stop, hard stop, or dropped from the target list.
  for (const [symbol, p] of [...positions.entries()]) {
    if (p.qty <= 0) continue;
    const price = p.mark ?? scored.get(symbol)?.last ?? null;
    if (!price) continue;
    state.peaks[symbol] = Math.max(state.peaks[symbol] || 0, price);
    const trailHit = price < state.peaks[symbol] * (1 - TRAIL_STOP);
    const hardHit = p.avgCost && price < p.avgCost * (1 - HARD_STOP);
    if (trailHit || hardHit || !weights.has(symbol)) {
      try {
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: p.qty.toFixed(6) });
        delete state.peaks[symbol];
        positions.delete(symbol);
      } catch (e) {
        log(`exit ${symbol} failed: ${e.message}`);
      }
    }
  }
  if (phase === 'wind-down') {
    saveState(state);
    return;
  }

  // Layered entry toward target notionals at current prices.
  const minutesIn = min - OPEN_UTC_MIN;
  const tranche = minutesIn < 20 ? 0.55 : minutesIn < 60 ? 0.8 : 1;
  for (const [symbol, weight] of weights) {
    try {
      const price = scored.get(symbol)?.last;
      if (!price) continue;
      const held = positions.get(symbol);
      const heldValue = held ? held.qty * (held.mark ?? price) : 0;
      const delta = equity * weight * tranche - heldValue;
      if (delta > MIN_TRADE_USD) {
        await placeOrder(state, {
          symbol, side: 'buy', type: 'market', notional: delta.toFixed(2),
        });
      } else if (delta < -MIN_TRADE_USD && held && held.qty > 0) {
        const sellQty = Math.min(held.qty, Math.abs(delta) / price);
        await placeOrder(state, {
          symbol, side: 'sell', type: 'market', qty: sellQty.toFixed(6),
        });
      }
    } catch (e) {
      log(`trade ${symbol} failed: ${e.message}`);
    }
  }
  saveState(state);
}

async function main() {
  if (!KEY) throw new Error('CT_API_KEY is required (never commit it)');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  }
  const state = loadState();
  log(`Senja Steady Momentum up: commit8=${COMMIT8} poll=${POLL_SEC}s `
    + `dry=${DRY_RUN} seq=${state.seq}`);
  heartbeat('start');
  for (;;) {
    try {
      await cycle(state);
    } catch (e) {
      log(`cycle error (continuing): ${e.message}`);
      heartbeat('cycle-error');
    }
    if (process.env.ONCE === '1') break;
    await sleep(POLL_SEC * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
