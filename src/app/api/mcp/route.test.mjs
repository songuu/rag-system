import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks, createRequire } from 'node:module';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const contextUrl = pathToFileURL(path.resolve('src/lib/security/request-context.ts')).href;
const mocks = {
  '@/lib/security/request-context': `export {RagSecurityError} from '${contextUrl}';export async function resolveRagSecurityContext(r,o){return globalThis.mcpAuthorize(r,o);}`,
  '@/app/api/document-search/route': 'export async function POST(r){return globalThis.mcpSearch(r);}',
};
registerHooks({ resolve(s, c, next) {
  if (mocks[s]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[s]) };
  if (s === 'next/server') return next('next/server.js', c);
  if (s.startsWith('@/')) return next(pathToFileURL(path.resolve('src', s.slice(2) + '.ts')).href, c);
  try { return next(s, c); } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s + '.ts', c);
    throw e;
  }
} });
const { POST, GET, DELETE } = await import('./route.ts');
const { RagSecurityError } = await import(contextUrl);
const { resolvePrincipalKnowledgeContext } = await import('../../../lib/security/knowledge-access.ts');
const { createRagSecret, hashRagSecret } = await import('../../../lib/security/session.ts');
const { presentDocumentSearchEvidence } = await import('../../../lib/documents/document-search-contract.ts');
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
} };
const call = (args = { query: '知识库如何发布？' }) => ({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_documents', arguments: args } });
function request(body = init, headers = {}) {
  return new Request('https://rag.example/rag-api/mcp', { method: 'POST', headers: {
    authorization: 'Bearer fixture', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers,
  }, body: JSON.stringify(body) });
}
function setup() {
  process.env.RAG_AUTH_PUBLIC_URL = 'https://rag.example/app';
  process.env.RAG_UNIFIED_PUBLICATION_MODE = 'active';
  globalThis.mcpCalls = [];
  globalThis.mcpAuthorize = async () => ({ actorId: 'actor', tenantId: 'tenant', corpusId: 'corpus', accessMode: 'oidc', role: 'viewer', apiCredentialId: 'fixture-key' });
  globalThis.mcpSearch = async incoming => {
    globalThis.mcpCalls.push(incoming);
    return Response.json({ success: true, results: [{ id: 'chunk', documentId: 'doc', documentVersion: 'v1',
      title: 'manual.pdf', snippet: '已发布的检索证据。', page: 2, score: 0.8, trustLevel: 'external',
      match: 'hybrid', stages: { private: 'diagnostic' }, metadata: { secret: 'PRIVATE' } }],
    diagnostics: { secret: 'PRIVATE' }, knowledgeConfig: { secret: 'PRIVATE' } });
  };
}
test('authenticates before reading invalid JSON; session credentials and legacy modes fail closed', async () => {
  setup();
  const missing = request(); missing.headers.delete('authorization');
  assert.equal((await POST(missing)).status, 401);
  for (const value of [{ accessMode: 'local-dev' }, { accessMode: 'oidc' }]) {
    globalThis.mcpAuthorize = async () => value;
    assert.equal((await POST(request())).status, 503);
  }
  setup(); process.env.RAG_UNIFIED_PUBLICATION_MODE = 'off';
  assert.equal((await POST(request())).status, 503);
  assert.equal(globalThis.mcpCalls.length, 0);
  setup(); globalThis.mcpAuthorize = async () => { throw new RagSecurityError({ code: 'RAG_AUTH_INVALID', status: 401, message: 'PRIVATE', requestId: 'private' }); };
  const denied = await POST(new Request(request(), { body: 'not-json' }));
  assert.equal(denied.status, 401); assert.equal(denied.headers.get('www-authenticate'), 'Bearer realm="rag-mcp"');
  assert.equal(JSON.stringify(await denied.json()).includes('PRIVATE'), false);
});
test('initializes negotiated versions, lists one read-only tool, handles ping and notifications', async () => {
  setup();
  for (const version of ['2025-03-26', '2025-06-18', '2025-11-25', '2099-01-01']) {
    const result = await POST(request({ ...init, params: { ...init.params, protocolVersion: version } }));
    const body = await result.json();
    assert.equal(body.result.protocolVersion, version === '2099-01-01' ? '2025-11-25' : version);
    assert.deepEqual(body.result.capabilities, { tools: {} });
    assert.equal(result.headers.get('mcp-session-id'), null);
  }
  const listed = await (await POST(request({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }))).json();
  assert.equal(listed.result.tools.length, 1);
  const tool = listed.result.tools[0];
  assert.equal(tool.name, 'search_documents'); assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['limit', 'query']);
  assert.deepEqual((await (await POST(request({ jsonrpc: '2.0', id: 0, method: 'ping' }))).json()).result, {});
  const notified = await POST(request({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(notified.status, 202); assert.equal(await notified.text(), '');
  assert.equal(globalThis.mcpCalls.length, 0);
});
test('validates Origin independently of caller-controlled Host and rejects unsupported transport input', async () => {
  setup();
  assert.equal((await POST(request(init, { origin: 'https://rag.example' }))).status, 200);
  for (const origin of ['https://evil.example', 'null', 'https://rag.example/path', 'https://rag.example.evil']) {
    assert.equal((await POST(request(init, { origin, host: 'evil.example' }))).status, 403);
  }
  assert.equal((await POST(request(init, { accept: 'application/json' }))).status, 406);
  assert.equal((await POST(request(init, { 'content-type': 'text/plain' }))).status, 415);
  assert.equal((await POST(request(init, { 'mcp-protocol-version': 'invalid' }))).status, 400);
  for (const handler of [GET, DELETE]) {
    assert.equal((await handler(request())).status, 405);
    assert.equal((await handler(request(init, { origin: 'https://evil.example' }))).status, 403);
    const anonymous = request(); anonymous.headers.delete('authorization');
    assert.equal((await handler(anonymous)).status, 401);
  }
});
test('rejects malformed envelopes, batches, unknown methods/tools and oversized bodies without retrieval', async () => {
  setup();
  for (const body of [[init], { ...init, id: null }, { ...init, jsonrpc: '1.0' }, { ...init, id: 'x'.repeat(129) }]) {
    const result = await POST(request(body)); assert.equal(result.status, 400);
    assert.equal((await result.json()).error.code, -32600);
  }
  const unknown = await (await POST(request({ ...init, method: 'resources/list' }))).json();
  assert.equal(unknown.error.code, -32601);
  const tool = call(); tool.params.name = 'delete_document';
  assert.equal((await (await POST(request(tool))).json()).error.code, -32602);
  assert.equal((await POST(request({ ...init, padding: 'x'.repeat(65536) }))).status, 413);
  const malformed = new Request(request(), { body: 'not-json' });
  assert.equal((await (await POST(malformed)).json()).error.code, -32700);
  assert.equal(globalThis.mcpCalls.length, 0);
});
test('rejects model-supplied scope and strategy; tool validation errors are public and retrievable', async () => {
  setup();
  for (const args of [{ query: '' }, { query: 'x'.repeat(2001) }, { query: 'q', limit: 21 },
    { query: 'q', tenantId: 'other' }, { query: 'q', corpusId: 'other' }, { query: 'q', strategy: 'keyword' },
    { query: 'q', metadataFilter: [] }, { query: 'q', topK: 100 }]) {
    const result = await (await POST(request(call(args)))).json();
    assert.equal(result.result.isError, true);
    assert.equal(JSON.stringify(result).includes('other'), false);
  }
  assert.equal(globalThis.mcpCalls.length, 0);
});
test('uses fresh native authorization with fixed server scope and projects bounded public evidence only', async () => {
  setup();
  const response = await POST(request(call({ query: '  question  ', limit: 1 }), {
    cookie: 'session=PRIVATE', 'x-rag-knowledge-config-revision': 'forged', 'x-rag-runtime-policy': 'forged',
    'mcp-protocol-version': '2025-11-25',
  }));
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const { result } = await response.json();
  assert.equal(result.isError, false); assert.equal(result.structuredContent.results[0].chunkId, 'chunk');
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  assert.equal(result.structuredContent.results[0].metadata, undefined);
  const forwarded = globalThis.mcpCalls[0];
  assert.equal(forwarded.headers.get('cookie'), null);
  assert.equal(forwarded.headers.get('x-rag-knowledge-config-revision'), null);
  assert.equal(forwarded.headers.get('x-rag-workspace-id'), 'tenant');
  assert.equal(forwarded.headers.get('x-rag-corpus-id'), 'corpus');
  assert.deepEqual(await forwarded.json(), { query: 'question', corpusId: 'corpus' });
});
test('older protocol omits structuredContent; output limit only narrows the native configured result set', async () => {
  setup(); const search = globalThis.mcpSearch;
  globalThis.mcpSearch = async incoming => {
    const body = await (await search(incoming)).json(); body.results.push({ ...body.results[0], id: 'second' });
    return Response.json(body);
  };
  const { result } = await (await POST(request(call({ query: 'q', limit: 1 })))).json();
  assert.equal(result.structuredContent, undefined);
  assert.equal(JSON.parse(result.content[0].text).results.length, 1);
});
test('real native evidence presenter remains compatible for reviewed and default external uploads', async () => {
  for (const trustLevel of ['reviewed', 'external']) {
    setup();
    globalThis.mcpSearch = async () => Response.json({ success: true, results: presentDocumentSearchEvidence([{
      id: 'chunk', documentId: 'doc', documentVersion: 'v1', source: 'manual.pdf', content: '原生检索证据。',
      trustLevel, score: 0.8, page: 2, metadata: {},
    }]) });
    const body = await (await POST(request(call(), { 'mcp-protocol-version': '2025-11-25' }))).json();
    assert.equal(body.result.isError, false); assert.equal(body.result.structuredContent.results[0].trustLevel, trustLevel);
  }
});
test('hides upstream failures and invalid output; preserves authorization HTTP failures', async () => {
  for (const status of [401, 403, 404, 409, 429, 503]) {
    setup(); globalThis.mcpSearch = async () => Response.json({ error: 'PRIVATE' }, { status });
    const response = await POST(request(call()));
    assert.equal(response.status, [401, 403, 404].includes(status) ? status : 200);
    assert.equal(JSON.stringify(await response.json()).includes('PRIVATE'), false);
  }
  for (const results of [[{ id: 'PRIVATE' }], 'PRIVATE', Array(101).fill({})]) {
    setup(); globalThis.mcpSearch = async () => Response.json({ success: true, results });
    const body = await (await POST(request(call()))).json();
    assert.equal(body.result.isError, true); assert.equal(JSON.stringify(body).includes('PRIVATE'), false);
  }
  setup(); globalThis.mcpSearch = async () => { throw new Error('PRIVATE'); };
  assert.equal((await (await POST(request(call()))).json()).result.isError, true);
});
test('propagates cancellation and discards results received after cancellation', async () => {
  setup(); const controller = new AbortController();
  globalThis.mcpSearch = async incoming => { controller.abort(); assert.equal(incoming.signal.aborted, true); return Response.json({ success: true, results: [] }); };
  assert.equal((await POST(new Request(request(call()), { signal: controller.signal }))).status, 499);
  assert.equal((await POST(new Request(request(call()), { signal: controller.signal }))).status, 499);
  setup(); const late = new AbortController();
  globalThis.mcpSearch = async () => ({ ok: true, status: 200, async json() { late.abort(); return { success: true, results: [] }; } });
  assert.equal((await POST(new Request(request(call()), { signal: late.signal }))).status, 499);
});
test('cancels a slow request body and releases its actual route admission slot', { timeout: 2000 }, async () => {
  setup();
  globalThis.mcpAuthorize = async () => ({ tenantId: 'tenant', corpusId: 'corpus', accessMode: 'oidc', apiCredentialId: 'slow-body-key' });
  const controller = new AbortController(); let cancelled = false;
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')); }, cancel() { cancelled = true; } });
  const slow = POST(new Request(request(), { body, duplex: 'half', signal: controller.signal }));
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  assert.equal((await slow).status, 499); assert.equal(cancelled, true);
  assert.equal((await POST(request(call()))).status, 200);
});
test('route admission rejects a third concurrent call and releases admission after exceptions', async () => {
  setup();
  globalThis.mcpAuthorize = async () => ({ actorId: 'actor', tenantId: 'tenant', corpusId: 'corpus', accessMode: 'oidc', apiCredentialId: 'parallel-key' });
  const pending = [];
  globalThis.mcpSearch = async () => new Promise(resolve => pending.push(resolve));
  const first = POST(request(call())); const second = POST(request(call()));
  while (pending.length !== 2) await new Promise(resolve => setImmediate(resolve));
  const denied = await POST(request(call())); assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('retry-after'), '60');
  for (const resolve of pending) resolve(Response.json({ success: true, results: [] }));
  assert.deepEqual((await Promise.all([first, second])).map(response => response.status), [200, 200]);
  globalThis.mcpSearch = async () => { throw new Error('PRIVATE'); };
  for (let index = 0; index < 3; index++) assert.equal((await POST(request(call()))).status, 200);
});

function scopedCredential() {
  setup(); const token = createRagSecret('api');
  const state = { reads: 0, executions: 0, removed: false,
    principal: { id: 'principal', disabled: false, systemAdministrator: false },
    credential: { id: 'credential-' + token.slice(-12), principalId: 'principal', tenantId: 'tenant-a', corpusId: 'corpus-a',
      role: 'viewer', createdAt: '2026-11-09T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z', revokedAt: null },
  };
  const store = {
    async findSession() { throw new Error('must not use cookies'); },
    async findApiCredential(hash) { state.reads++; return hash === hashRagSecret('api', token) ? { principal: state.principal, credential: state.credential } : null; },
    async getKnowledgeAccess() { return state.removed ? null : { tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: 'admin', knowledgeRole: 'member' }; },
  };
  globalThis.mcpAuthorize = (r, options) => resolvePrincipalKnowledgeContext(r, store, {
    env: {}, publicUrl: 'https://rag.example', requestId: 'auth', requestedCorpusId: options.requestedCorpusId,
  });
  const search = globalThis.mcpSearch;
  globalThis.mcpSearch = async r => {
    try { await globalThis.mcpAuthorize(r, { requestedCorpusId: (await r.clone().json()).corpusId }); }
    catch (e) { return Response.json({ error: e.message }, { status: e.status }); }
    state.executions++; return search(r);
  };
  return { token, state, request: (body = call(), headers = {}) => request(body, { authorization: `Bearer ${token}`, ...headers }) };
}
test('real authentication binds key scope and rechecks membership, disabled principal and expiry', async () => {
  let fixture = scopedCredential(); assert.equal((await POST(fixture.request())).status, 200);
  assert.equal(fixture.state.reads, 2); assert.equal(fixture.state.executions, 1);
  for (const headers of [{ 'x-rag-corpus-id': 'other' }, { 'x-rag-workspace-id': 'other' }]) {
    fixture = scopedCredential(); assert.equal((await POST(fixture.request(call(), headers))).status, 404); assert.equal(fixture.state.executions, 0);
  }
  for (const change of [s => { s.credential.revokedAt = '2026-01-01'; }, s => { s.credential.expiresAt = '2000-01-01'; },
    s => { s.principal.disabled = true; }, s => { s.removed = true; }]) {
    fixture = scopedCredential(); change(fixture.state);
    assert.ok([401, 404].includes((await POST(fixture.request())).status)); assert.equal(fixture.state.executions, 0);
  }
  fixture = scopedCredential();
  const authorize = globalThis.mcpAuthorize;
  globalThis.mcpAuthorize = async (...args) => { const result = await authorize(...args); fixture.state.removed = true; return result; };
  assert.equal((await POST(fixture.request())).status, 404); assert.equal(fixture.state.executions, 0);
});

test('official SDK performs initialize/list/call over actual loopback HTTP', { skip: !process.env.MCP_SDK_TEST_ROOT, timeout: 20000 }, async () => {
  const sdkRequire = createRequire(path.resolve(process.env.MCP_SDK_TEST_ROOT, 'package.json'));
  const { Client } = sdkRequire('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = sdkRequire('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const fixture = scopedCredential();
  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
      const response = await (incoming.method === 'POST' ? POST : GET)(new Request('http://127.0.0.1' + incoming.url, {
        method: incoming.method, headers: incoming.headers, ...(incoming.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
      }));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(await response.text());
    } catch { outgoing.writeHead(500); outgoing.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'rag-sdk-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/rag-api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${fixture.token}` } },
    }));
    assert.equal((await client.listTools()).tools[0].name, 'search_documents');
    const result = await client.callTool({ name: 'search_documents', arguments: { query: '发布指南' } });
    assert.equal(result.isError, false); assert.equal(result.structuredContent.results[0].documentId, 'doc');
    assert.equal(result.structuredContent.results[0].trustLevel, 'external');
    const invalid = await client.callTool({ name: 'search_documents', arguments: { query: 'q', corpusId: 'other' } });
    assert.equal(invalid.isError, true); assert.equal(fixture.state.executions, 1);
    fixture.state.credential.revokedAt = '2026-01-01T00:00:00Z';
    await assert.rejects(client.callTool({ name: 'search_documents', arguments: { query: 'q' } }));
    assert.equal(fixture.state.executions, 1);
  } finally {
    await client.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
