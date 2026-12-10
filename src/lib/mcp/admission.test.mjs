import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpAdmission } from './admission.ts';

test('bounds credential rate/concurrency and releases exactly once after failures', () => {
  let now = 100;
  const admit = createMcpAdmission({ now: () => now, requestsPerMinute: 2, concurrentPerCredential: 1 });
  const first = admit('a'); assert.ok(first); assert.equal(admit('a'), null);
  first(); first(); const second = admit('a'); assert.ok(second); second();
  assert.equal(admit('a'), null);
  now += 60_000; const renewed = admit('a'); assert.ok(renewed); renewed();
});
test('bounds global admission and map capacity; expired active entries cannot be evicted', () => {
  let now = 100;
  const admit = createMcpAdmission({ now: () => now, concurrentTotal: 2, maxCredentials: 2 });
  const a = admit('a'), b = admit('b'); assert.ok(a); assert.ok(b);
  assert.equal(admit('a'), null); assert.equal(admit('c'), null);
  now += 60_000; assert.equal(admit('c'), null);
  a(); const c = admit('c'); assert.ok(c); c(); b();
});
