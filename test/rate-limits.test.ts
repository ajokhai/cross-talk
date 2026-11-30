import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HTTP_REQUESTS_PER_MINUTE,
  NEW_CONNECTIONS_PER_MINUTE,
  SlidingWindowLimiter,
  WS_UPGRADES_PER_MINUTE,
  limitRequest,
  newWorkerLimits
} from '../cloudflare/src/limits.js';

// The Cloudflare hub's request guards (cloudflare/src/limits.ts): plain code, tested here under Node.

test('sliding window: at most `limit` hits in any window, and room comes back as old hits age out', () => {
  const l = new SlidingWindowLimiter(3, 1000);
  assert.ok(l.take('a', 0).ok);
  assert.ok(l.take('a', 100).ok);
  assert.ok(l.take('a', 200).ok);
  const refused = l.take('a', 300);
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.retryAfterMs, 700, 'until the first hit leaves the window');
  assert.ok(l.take('b', 300).ok, 'other addresses have their own budget');
  assert.equal(l.take('a', 999).ok, false);
  assert.ok(l.take('a', 1001).ok, 'the first hit aged out');
  assert.equal(l.take('a', 1002).ok, false, 'a refused hit is not counted, but the window is full again');
});

test('sliding window forgets the least recently seen addresses past its key limit', () => {
  const l = new SlidingWindowLimiter(1, 60_000, 2);
  l.take('a', 0);
  l.take('b', 1);
  l.take('a', 2); // a is now the most recently seen
  l.take('c', 3);
  assert.equal(l.size, 2);
  assert.equal(l.take('a', 4).ok, false, 'a is still remembered (and full)');
  assert.ok(l.take('b', 5).ok, 'b was forgotten, so it starts again');
});

test('the Worker answers 429 with Retry-After once an address passes its budget', async () => {
  const limits = newWorkerLimits();
  const now = 1_000_000;
  for (let i = 0; i < HTTP_REQUESTS_PER_MINUTE; i++) assert.equal(limitRequest(limits, '203.0.113.7', false, {}, now + i), undefined);
  const res = limitRequest(limits, '203.0.113.7', false, { 'Access-Control-Allow-Origin': 'https://x.example' }, now + 1000);
  assert.ok(res);
  assert.equal(res.status, 429);
  const after = Number(res.headers.get('retry-after'));
  assert.ok(after >= 1 && after <= 60, `Retry-After ${after}`);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://x.example');
  const body = await res.json() as any;
  assert.equal(body.error.code, 'rate_limited');
  // Another address, and WebSocket upgrades, have budgets of their own.
  assert.equal(limitRequest(limits, '198.51.100.1', false, {}, now + 1000), undefined);
  assert.equal(limitRequest(limits, '203.0.113.7', true, {}, now + 1000), undefined);
  // A minute later the address is let through again.
  assert.equal(limitRequest(limits, '203.0.113.7', false, {}, now + 61_000), undefined);
});

test('the Worker caps WebSocket upgrades per address', () => {
  const limits = newWorkerLimits();
  for (let i = 0; i < WS_UPGRADES_PER_MINUTE; i++) assert.equal(limitRequest(limits, '::1', true, {}, i), undefined);
  assert.equal(limitRequest(limits, '::1', true, {}, 100)?.status, 429);
});

test('the limits leave normal use far below them', () => {
  // One HTTP listener long-polls about once a minute; a one-shot CLI command makes 2-4 requests.
  // Ten agents behind one address, each running a command every few seconds, stay under the HTTP budget.
  assert.ok(HTTP_REQUESTS_PER_MINUTE >= 10 * (1 + 4 * 6));
  assert.ok(WS_UPGRADES_PER_MINUTE >= 10 * 4, 'ten SDK agents can each reconnect a few times a minute');
  assert.ok(NEW_CONNECTIONS_PER_MINUTE >= WS_UPGRADES_PER_MINUTE);
});
