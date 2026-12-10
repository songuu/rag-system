import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
registerHooks({ resolve(s, c, next) { try { return next(s, c); } catch (e) {
  if (e.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s + '.ts', c);
  throw e;
} } });
const { readMcpRequestBody } = await import('./request-body.ts');
function slowRequest(signal) {
  let cancelled = false;
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"jsonrpc":')); }, cancel() { cancelled = true; } });
  return { request: new Request('https://rag.example/mcp', { method: 'POST', body: stream, duplex: 'half', signal }), cancelled: () => cancelled };
}
test('deadline cancels a partial-body reader rather than leaving an outstanding read', { timeout: 2000 }, async () => {
  const fixture = slowRequest();
  await assert.rejects(readMcpRequestBody(fixture.request, 20), error => error.status === 408);
  assert.equal(fixture.cancelled(), true); assert.equal(fixture.request.body.locked, false);
});
test('client cancellation rejects promptly and cancels the reader', { timeout: 2000 }, async () => {
  const controller = new AbortController(); const fixture = slowRequest(controller.signal);
  const result = readMcpRequestBody(fixture.request); controller.abort();
  await assert.rejects(result, error => error.status === 499);
  assert.equal(fixture.cancelled(), true); assert.equal(fixture.request.body.locked, false);
});
test('size limit and invalid UTF8 remain rejected; valid JSON clears its deadline', async () => {
  const oversized = slowRequest(); oversized.request.headers.set('content-length', '65537');
  await assert.rejects(readMcpRequestBody(oversized.request), error => error.status === 413);
  assert.equal(oversized.cancelled(), true);
  const invalid = new Request('https://rag.example/mcp', { method: 'POST', body: new Uint8Array([0xff]) });
  await assert.rejects(readMcpRequestBody(invalid), error => error.code === 'INVALID_JSON');
  assert.deepEqual(await readMcpRequestBody(new Request('https://rag.example/mcp', { method: 'POST', body: '{"ok":true}' })), { ok: true });
});
