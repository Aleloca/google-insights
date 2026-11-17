import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previousPeriod, withDeltas } from '../src/compare.js';

test('previousPeriod same length, ends day before start', () => {
  assert.deepEqual(previousPeriod('2026-11-11', '2026-11-14'), { start: '2026-11-07', end: '2026-11-10' });
});
test('previousPeriod across month boundary', () => {
  assert.deepEqual(previousPeriod('2026-11-01', '2026-11-30'), { start: '2026-10-02', end: '2026-10-31' });
});
test('previousPeriod rejects bad dates', () => {
  assert.throws(() => previousPeriod('nope', '2026-11-30'));
  assert.throws(() => previousPeriod('2026-11-30', '2026-11-01'));
});
test('withDeltas computes deltas and keeps prev-only rows', () => {
  const rows = withDeltas([{ query: 'a', clicks: 5 }], [{ query: 'a', clicks: 2 }, { query: 'b', clicks: 3 }], ['query'], ['clicks']);
  const a = rows.find((r) => r.query === 'a');
  const b = rows.find((r) => r.query === 'b');
  assert.equal(a.delta_clicks, 3);
  assert.equal(a.prev_clicks, 2);
  assert.equal(b.clicks, 0);
  assert.equal(b.delta_clicks, -3);
});
test('withDeltas current-only row has prev 0', () => {
  const [r] = withDeltas([{ q: 'x', clicks: 4 }], [], ['q'], ['clicks']);
  assert.equal(r.prev_clicks, 0);
  assert.equal(r.delta_clicks, 4);
});
test('ratio metrics are null (not 0) when a row is missing in one period', () => {
  const rows = withDeltas(
    [{ q: 'new', clicks: 4, position: 3 }, { q: 'both', clicks: 1, position: 5 }],
    [{ q: 'lost', clicks: 2, position: 7, ctr: 0.1 }, { q: 'both', clicks: 1, position: 6 }],
    ['q'], ['clicks', 'position', 'ctr']);
  const nu = rows.find((r) => r.q === 'new');
  assert.equal(nu.prev_position, null);
  assert.equal(nu.delta_position, null);
  assert.equal(nu.prev_clicks, 0);
  assert.equal(nu.delta_clicks, 4);
  const lost = rows.find((r) => r.q === 'lost');
  assert.equal(lost.position, null);
  assert.equal(lost.ctr, null);
  assert.equal(lost.delta_position, null);
  assert.equal(lost.clicks, 0);
  assert.equal(lost.delta_clicks, -2);
  assert.equal(rows.find((r) => r.q === 'both').delta_position, -1);
});
