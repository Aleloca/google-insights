import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConfirmStore, ConfirmError, withConfirm } from '../src/confirm.js';

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('token works once', () => {
  const s = createConfirmStore({ now: clock().now });
  const tok = s.issue('t', { a: 1 });
  s.consume('t', { a: 1 }, tok);
  assert.throws(() => s.consume('t', { a: 1 }, tok), (e) => e instanceof ConfirmError && /already used/.test(e.message));
});

test('token bound to args', () => {
  const s = createConfirmStore({ now: clock().now });
  const tok = s.issue('t', { feedpath: 'a' });
  assert.throws(() => s.consume('t', { feedpath: 'b' }, tok), /does not match/);
  assert.throws(() => s.consume('other', { feedpath: 'a' }, tok), /does not match/);
});

test('token expires', () => {
  const c = clock();
  const s = createConfirmStore({ now: c.now });
  const tok = s.issue('t', {});
  c.advance(600001);
  assert.throws(() => s.consume('t', {}, tok), /expired/);
});

test('unknown token', () => {
  const s = createConfirmStore({ now: clock().now });
  assert.throws(() => s.consume('t', {}, 'nope'), /unknown token/);
});

test('canonicalization ignores key order, confirmToken and undefined', () => {
  const s = createConfirmStore({ now: clock().now });
  const tok = s.issue('t', { b: { y: 1, x: 2 }, a: 1, c: undefined });
  s.consume('t', { a: 1, confirmToken: tok, b: { x: 2, y: 1 } }, tok);
});

test('token consumed even when execution fails', async () => {
  const ctx = { confirm: createConfirmStore({ now: clock().now }) };
  const p = await withConfirm(ctx, 't', { a: 1 }, async () => 'p', async () => 'x');
  await assert.rejects(withConfirm(ctx, 't', { a: 1, confirmToken: p.confirmToken }, async () => 'p', async () => { throw new Error('boom'); }), /boom/);
  await assert.rejects(withConfirm(ctx, 't', { a: 1, confirmToken: p.confirmToken }, async () => 'p', async () => 'x'), /already used/);
});

test('preview shape', async () => {
  const ctx = { confirm: createConfirmStore({ now: clock().now }) };
  const p = await withConfirm(ctx, 't', {}, async () => 'P', async () => 'x');
  assert.equal(p.status, 'preview');
  assert.equal(p.preview, 'P');
  assert.equal(p.expiresInMinutes, 10);
  assert.ok(p.confirmToken);
});
