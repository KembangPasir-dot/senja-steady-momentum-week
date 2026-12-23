// Offline checks: session calendar (incl. Dec 24 early close), scoring
// sign, weight caps, and the bind nonce shape. Run: node tests/score.test.mjs
import assert from 'node:assert';
import { sessionPhase, scoreSymbol, targetWeights, UNIVERSE } from '../node/bot.mjs';
import { bindNonce } from '../node/bind.mjs';

// Session phases across the five race days.
assert.equal(sessionPhase(new Date('2026-12-23T15:00:00Z')).phase, 'trade');
assert.equal(sessionPhase(new Date('2026-12-23T20:50:00Z')).phase, 'flatten');
assert.equal(sessionPhase(new Date('2026-12-23T20:30:00Z')).phase, 'wind-down');
assert.equal(sessionPhase(new Date('2026-12-24T17:50:00Z')).phase, 'flatten'); // early close 18:00Z
assert.equal(sessionPhase(new Date('2026-12-24T16:00:00Z')).phase, 'trade');
assert.equal(sessionPhase(new Date('2026-12-25T15:00:00Z')).phase, 'no-session');
assert.equal(sessionPhase(new Date('2026-12-28T14:00:00Z')).phase, 'pre-open');
assert.equal(sessionPhase(new Date('2026-12-30T20:55:00Z')).phase, 'flatten');

// A steady uptrend scores positive; a steady downtrend negative.
const nowSec = Math.floor(Date.parse('2026-12-23T16:00:00Z') / 1000);
function bars(drift) {
  const out = [];
  let price = 100;
  for (let i = 0; i < 390; i += 1) {
    price *= 1 + drift;
    out.push({ t: nowSec - (390 - i) * 300, c: price });
  }
  return out;
}
const up = scoreSymbol(bars(0.0004), 100, nowSec);
const down = scoreSymbol(bars(-0.0004), 100, nowSec);
assert.ok(up.score > 0, `uptrend score ${up.score}`);
assert.ok(down.score < 0, `downtrend score ${down.score}`);

// Weights: positive names only, per-name and gross caps respected.
const scored = new Map(UNIVERSE.map((s, i) => [s, {
  score: i < 10 ? 10 - i : -1, last: 100, todayMove: 0.01,
}]));
const weights = targetWeights(scored, 0.005);
assert.ok(weights.size <= 7);
let gross = 0;
for (const w of weights.values()) {
  assert.ok(w <= 0.14 + 1e-9, `per-name cap ${w}`);
  gross += w;
}
assert.ok(gross <= 0.9 + 1e-9, `gross cap ${gross}`);
const falling = targetWeights(scored, -0.01);
let fallingGross = 0;
for (const w of falling.values()) fallingGross += w;
assert.ok(fallingGross < gross, 'falling tape must scale gross down');

// Bind nonce shape and determinism.
const nonce = bindNonce('predicted-stocks-week-01', 'acct', 'agt_x');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, bindNonce('predicted-stocks-week-01', 'acct', 'agt_x'));
assert.notEqual(nonce, bindNonce('predicted-stocks-week-01', 'acct', 'agt_y'));

console.log('score.test.mjs: all checks pass');
