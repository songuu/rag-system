import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(s)&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});

// Explicit loopback browser fixture: actual workspace components, session/scope
// authorization and config HTTP. Catalog, parsing, ingestion, retrieval and
// persistence are synthetic; no native database, vector service or LLM is used.
const runName = process.argv[2] ?? 't10b3-browser';
assert.match(runName, /^t10b3-browser(?:-[a-z0-9]+)?$/);
const root = process.cwd(), directory = path.join(root, '.codex-tmp', runName);
await mkdir(directory, { recursive: true });
await writeFile(path.join(directory, 'fixture-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
const tenantId = 't10b3-browser-tenant', corpora = ['corpus-a', 'corpus-b'];
const accounts = new Map(['alice', 'bob', 'member', 'viewer'].map(id => [id, {
  id, displayName: id === 'alice' ? 'Alice' : id === 'bob' ? 'Bob' : id === 'member' ? 'Member' : 'Viewer',
  role: id === 'viewer' ? 'viewer' : id === 'member' ? 'member' : 'admin', token: 'rgs_' + randomBytes(32).toString('base64url'),
}]));
const control = randomBytes(24).toString('hex'), digest = 'b'.repeat(64), alias = 'rag-publication-' + digest + ':latest';
const states = new Map(corpora.map(id => [id, { version: '0', active: null, draft: null }]));
const report = { profile: 't10b3-workspace-browser-fixture/v1', startedAtUtc: new Date().toISOString(),
  resources: [], configRequests: [], denials: [], sessionReads: 0, modelReads: 0, forbiddenModelWrites: 0,
  mutations: 0, activated: 0, previews: 0, ingestionAccepted: 0, searches: 0,
  delayedSearchStarted: 0, delayedSearchCompleted: 0, delayedSearchClosedBeforeReply: 0,
  activeSearchOverrideAttempts: 0, closed: false, nativeDatabase: false,
  syntheticCatalogParsingIngestionAndRetrieval: true, productionActivated: false, externalModelCalled: false };
let lifecycleHandler, publicUrl, configHandler, authHandler, sessions, configModule, createLegacyKnowledgeConfig, resolvePrincipalKnowledgeContext, assertCapability, RagSecurityError, KnowledgeConfigError;
let loseNextConfigAck = false, delayNextSearch = false, prepared = true, ready = false;
const lifecycleStates = new Map(corpora.map(corpusId=>[corpusId,{documentId:'document-'+corpusId,headRevision:'2',revoked:false,enabled:true,lifecycle:'active',reenableRequestId:null,reenableState:null}]));
const lifecycleReceipts=new Map(),hiddenLifecycleReceipts=new Set();
let conflictNextLifecycle=false,loseNextLifecycleAck=false,hideNextLifecycleReceipt=false,delayNextLifecycleState=false;
const cleanupId='00000000-0000-4000-8000-000000000777';
report.lifecycleAttempts=[];report.lifecycleReads=[];report.includeInactiveReads=[];report.delayedLifecycleStarted=0;report.delayedLifecycleCompleted=0;report.delayedLifecycleClosed=0;
const receiptKey=(scope,id)=>scope.corpusId+':'+id;
const services={
 async state(scope){const value=lifecycleStates.get(scope.corpusId);return value?.documentId===scope.documentId?structuredClone(value):undefined;},
 async receipt(scope,id,action){const value=lifecycleReceipts.get(receiptKey(scope,id));return value&&value.documentId===scope.documentId&&!hiddenLifecycleReceipts.has(receiptKey(scope,id))&&value.action===action?structuredClone(value):undefined;},
 async proof(scope,id){return id===cleanupId&&scope.documentId===lifecycleStates.get(scope.corpusId)?.documentId?{requestId:id,documentId:scope.documentId,coverage:'index-resources',physicalDeletionAuthorized:false,blockers:['active_root','retained_root','reader_pin','unknown_writer'],resources:[{provider:'milvus',resourceId:'fixture_resource',resourceName:'fixture_collection',state:'retained',blockers:['reader_pin'],activeRoots:1,retainedRoots:1,pins:2,unknownWriters:1}]}:undefined;},
 async withdraw(input){
  const {scope}=input;const state=lifecycleStates.get(scope.corpusId);report.lifecycleAttempts.push({corpusId:scope.corpusId,documentId:scope.documentId,actorId:input.actorId,requestId:input.requestId,action:input.action,expectedRevision:input.expectedRevision});
  if(conflictNextLifecycle){conflictNextLifecycle=false;state.headRevision=String(BigInt(state.headRevision)+1n);}
  if(state.documentId!==scope.documentId||input.expectedRevision!==state.headRevision)throw Object.assign(Error('Fixture CAS conflict'),{code:'PUBLICATION_LIFECYCLE_CONFLICT'});
  state.headRevision=String(BigInt(state.headRevision)+1n);state.enabled=false;state.revoked=true;
  const receipt={requestId:input.requestId,documentId:scope.documentId,action:input.action,expectedRevision:input.expectedRevision,revision:state.headRevision,state:'revoked',enabled:false,cleanupState:'blocked',physicalDeletionAuthorized:false};
  lifecycleReceipts.set(receiptKey(scope,input.requestId),receipt);if(hideNextLifecycleReceipt){hideNextLifecycleReceipt=false;hiddenLifecycleReceipts.add(receiptKey(scope,input.requestId));}
  return {...scope,requestId:input.requestId,action:input.action,expectedRevision:input.expectedRevision,withdrawalRevision:state.headRevision,cleanupState:'blocked',executable:false};
 },
 async reenable(input){
  const {scope}=input;const state=lifecycleStates.get(scope.corpusId);report.lifecycleAttempts.push({corpusId:scope.corpusId,documentId:scope.documentId,actorId:input.actorId,requestId:input.requestId,action:'enable',expectedRevision:input.expectedRevision});
  if(input.expectedRevision!==state.headRevision)throw Object.assign(Error('Fixture CAS conflict'),{code:'PUBLICATION_REENABLE_CONFLICT'});
  state.headRevision=String(BigInt(state.headRevision)+1n);state.reenableRequestId=input.requestId;state.reenableState='queued';
  const receipt={requestId:input.requestId,documentId:scope.documentId,action:'enable',expectedRevision:input.expectedRevision,revision:state.headRevision,state:'queued',enabled:false,cleanupState:null,physicalDeletionAuthorized:false};lifecycleReceipts.set(receiptKey(scope,input.requestId),receipt);return structuredClone(receipt);
 },
};
const policy = { denseCandidateK: 24, lexicalCandidateK: 24, lexicalProfile: 'cjk', fusion: { mode: 'rrf', rankConstant: 60 } };

const json = (response, status, value, headers = {}) => {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(value));
};
async function body(request, maximum = 128 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > maximum) throw Error('Fixture request exceeds its explicit body limit.'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
function stateFor(scope) {
  assert.equal(scope.tenantId, tenantId); assert.ok(corpora.includes(scope.corpusId)); return states.get(scope.corpusId);
}
function schema(scope) {
  const state = stateFor(scope), config = state.active?.config ?? createLegacyKnowledgeConfig();
  return { success: true, enabled: true, scope: { tenantId, corpusId: scope.corpusId },
    knowledgeConfig: { source: state.active ? 'active' : 'legacy', revision: state.active?.revision ?? null,
      configDigest: state.active?.configDigest ?? configModule.knowledgeConfigDigest(config),
      indexFingerprint: state.active?.indexFingerprint ?? configModule.knowledgeIndexFingerprint(config) },
    fields: config.metadata.fields, defaultFilterCount: config.metadata.filter.length };
}
function cookie(account) { return sessions.serializeRagCookie('rag-session', accounts.get(account).token, { secure: false, maxAge: 3600 }); }
async function authorize(request, capability, requestedCorpusId) {
  const context = await resolvePrincipalKnowledgeContext(request, authStore, {
    env: process.env, publicUrl, requestId: 't10b3-browser', requestedCorpusId,
  });
  assertCapability(context, capability);
  assert.ok(report.resources.length < 1500, 'Fixture request inventory exceeded bound.');
  report.resources.push({ path: new URL(request.url).pathname, method: request.method,
    actorId: context.actorId, tenantId: context.tenantId, corpusId: context.corpusId,
    expectedPrincipalId: request.headers.get('x-rag-expected-principal-id') });
  return context;
}
const authStore = {
  async findSession(hash) {
    const account = [...accounts.values()].find(value => sessions.hashRagSecret('session', value.token) === hash);
    return account ? { principal: { id: account.id, displayName: account.displayName, disabled: false, systemAdministrator: false },
      expiresAt: '2030-01-01T00:00:00.000Z' } : null;
  },
  async findApiCredential() { return null; },
  async listKnowledgeAccess(principalId) {
    const account = accounts.get(principalId);
    return account ? corpora.map(corpusId => ({ tenantId, corpusId, workspaceRole: account.role, knowledgeRole: account.role })) : [];
  },
  async getKnowledgeAccess(principalId, tenant, corpusId) {
    const account = accounts.get(principalId);
    return account && tenant === tenantId && corpora.includes(corpusId)
      ? { tenantId, corpusId, workspaceRole: account.role, knowledgeRole: account.role } : null;
  },
};
function catalog(context) {
  const account = accounts.get(context.actorId), corpusId = context.corpusId;
  return { success: true, summaryScope: 'page', documents: [{ id: '00000000-0000-4000-8000-' + (corpusId === 'corpus-a' ? '000000000001' : '000000000002'),
    documentId: 'document-' + corpusId, name: `${account.displayName} ${corpusId} document`, contentType: 'text/plain', sourceKind: 'text',
    byteSize: 24, chunkCount: 1, documentVersion: 'sha256:' + 'a'.repeat(64), trustLevel: 'external',
    createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
    milvusStatus: 'ready', elasticsearchStatus: 'ready', enabled: true, lifecycle: 'active', headRevision: '2' }],
    page: { pageSize: 50, hasMore: false, nextCursor: null }, summary: { documentCount: 1, enabledDocumentCount: 1, disabledDocumentCount: 0,
      chunkCount: 1, searchableChunkCount: 1, disabledChunkCount: 0, byteSize: 24, syncedCount: null, lexicalProjectedCount: 1, elasticsearchMode: 'active' } };
}
async function forward(response, result) {
  if (response.destroyed) { await result.body?.cancel(); return; }
  response.writeHead(result.status, Object.fromEntries(result.headers)); response.end(Buffer.from(await result.arrayBuffer()));
}
const server = createServer(async (incoming, outgoing) => {
  try {
    if (!ready) { json(outgoing, 503, { error: 'Fixture is starting.' }); return; }
    const url = new URL(incoming.url, publicUrl);
    if (incoming.method === 'POST' && incoming.headers.origin !== publicUrl) { json(outgoing, 403, { error: 'Loopback fixture Origin required.' }); return; }
    if (url.pathname.startsWith('/__fixture/')) {
      if (url.pathname === '/__fixture/stats' && incoming.method === 'GET') {
        json(outgoing, 200, { ...report, states: Object.fromEntries([...states].map(([id, state]) => [id,
          { version: state.version, activeRevision: state.active?.revision ?? null }])) }); return;
      }
      assert.equal(incoming.method, 'POST'); assert.equal(incoming.headers['x-t10b3-control'], control);
      if (url.pathname === '/__fixture/stop') {
        report.closed = true;
        report.finalStates = Object.fromEntries([...states].map(([id, state]) => [id, { version: state.version, activeRevision: state.active?.revision ?? null }]));
        await writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
        json(outgoing, 200, { closed: true }); server.close(); server.closeIdleConnections(); return;
      }
      assert.equal(url.pathname, '/__fixture/control');
      const input = JSON.parse((await body(incoming, 4096)).toString('utf8'));
      assert.ok(Object.keys(input).every(key => ['account','loseNextConfigAck','delayNextSearch','prepared','conflictNextLifecycle','loseNextLifecycleAck','hideNextLifecycleReceipt','revealLifecycleReceipts','publishLifecycle','delayNextLifecycleState'].includes(key)));
      for(const key of ['conflictNextLifecycle','loseNextLifecycleAck','hideNextLifecycleReceipt','delayNextLifecycleState'])if(input[key]!==undefined)assert.equal(typeof input[key],'boolean');
      if(input.conflictNextLifecycle!==undefined)conflictNextLifecycle=input.conflictNextLifecycle;
      if(input.loseNextLifecycleAck!==undefined)loseNextLifecycleAck=input.loseNextLifecycleAck;
      if(input.hideNextLifecycleReceipt!==undefined)hideNextLifecycleReceipt=input.hideNextLifecycleReceipt;
      if(input.delayNextLifecycleState!==undefined)delayNextLifecycleState=input.delayNextLifecycleState;
      if(input.revealLifecycleReceipts){assert.equal(input.revealLifecycleReceipts,true);hiddenLifecycleReceipts.clear();}
      if(input.publishLifecycle){assert.ok(corpora.includes(input.publishLifecycle));const state=lifecycleStates.get(input.publishLifecycle);const receipt=lifecycleReceipts.get(input.publishLifecycle+':'+state.reenableRequestId);assert.equal(receipt.action,'enable');state.headRevision=String(BigInt(state.headRevision)+1n);state.enabled=true;state.revoked=false;state.reenableState='published';Object.assign(receipt,{state:'published',enabled:true});}
      const headers = {};
      if (input.account !== undefined) { assert.ok(accounts.has(input.account)); headers['set-cookie'] = cookie(input.account); }
      if (input.loseNextConfigAck !== undefined) { assert.equal(typeof input.loseNextConfigAck, 'boolean'); loseNextConfigAck = input.loseNextConfigAck; }
      if (input.delayNextSearch !== undefined) { assert.equal(typeof input.delayNextSearch, 'boolean'); delayNextSearch = input.delayNextSearch; }
      if (input.prepared !== undefined) { assert.equal(typeof input.prepared, 'boolean'); prepared = input.prepared; }
      json(outgoing, 200, { updated: true }, headers); return;
    }
    if (url.pathname === '/api/tags' || url.pathname === '/api/version') {
      assert.equal(incoming.method, 'GET'); report.modelReads++;
      json(outgoing, 200, url.pathname.endsWith('/tags') ? { models: [{ name: 'nomic-embed-text:latest', digest }, ...(prepared ? [{ name: alias, digest }] : [])] } : { version: '0.15.1' }); return;
    }
    if (url.pathname.startsWith('/api/')) { report.forbiddenModelWrites++; json(outgoing, 503, { error: 'Model writes and inference are forbidden.' }); return; }
    if (url.pathname === '/app.js' || url.pathname === '/app.css') {
      outgoing.writeHead(200, { 'content-type': url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
      outgoing.end(await readFile(path.join(directory, url.pathname.slice(1)))); return;
    }
    if (['/', '/documents', '/document-search'].includes(url.pathname)) {
      const headers = { 'content-type': 'text/html; charset=utf-8' };
      if (!sessions.readRagCookie({ headers: new Headers(incoming.headers) }, 'rag-session')) headers['set-cookie'] = cookie('alice');
      outgoing.writeHead(200, headers);
      outgoing.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>T10b3 本地工作区验收</title><link rel="stylesheet" href="/app.css"><style>body{margin:0;background:#f3f6f8;font-family:system-ui,sans-serif}*{box-sizing:border-box}</style><div id="root"></div><script src="/app.js"></script></html>'); return;
    }
    const bytes = ['GET', 'HEAD'].includes(incoming.method) ? undefined : await body(incoming);
    const controller = new AbortController(); outgoing.once('close', () => { if (!outgoing.writableEnded) controller.abort(); });
    const request = new Request(publicUrl + incoming.url, { method: incoming.method, headers: incoming.headers,
      signal: controller.signal, ...(bytes === undefined ? {} : { body: bytes }) });
    if (url.pathname === '/rag-api/auth/session') { report.sessionReads++; await forward(outgoing, await authHandler('session', request)); return; }
    const match = /^\/rag-api\/knowledge-bases\/([^/]+)\/config(\/draft|\/activate|\/import-legacy)?$/.exec(url.pathname);
    if (match) {
      const operation = match[2] === '/draft' ? 'draft' : match[2] === '/activate' ? 'activate' : match[2] === '/import-legacy' ? 'import'
        : incoming.method === 'POST' ? 'initialize' : 'active';
      const result = await configHandler(operation, decodeURIComponent(match[1]), request);
      report.configRequests.push({ method: request.method, corpusId: match[1], operation, status: result.status });
      if (loseNextConfigAck && request.method !== 'GET' && result.ok) {
        loseNextConfigAck = false; await result.body?.cancel(); json(outgoing, 503, { error: { code: 'FIXTURE_LOST_CONFIG_ACK' } }); return;
      }
      await forward(outgoing, result); return;
    }
    if(url.pathname==='/rag-api/documents/lifecycle'){
      const result=await lifecycleHandler(request);report.lifecycleReads.push({method:request.method,corpusId:request.headers.get('x-rag-corpus-id'),status:result.status,query:url.search});
      if(delayNextLifecycleState&&request.method==='GET'&&!url.searchParams.has('requestId')&&!url.searchParams.has('cleanupRequestId')){delayNextLifecycleState=false;report.delayedLifecycleStarted++;outgoing.once('close',()=>{if(!outgoing.writableEnded)report.delayedLifecycleClosed++;});await new Promise(resolve=>setTimeout(resolve,1500));report.delayedLifecycleCompleted++;}
      if(loseNextLifecycleAck&&request.method==='POST'&&result.ok){loseNextLifecycleAck=false;await result.body?.cancel();json(outgoing,503,{success:false,error:{code:'FIXTURE_LOST_LIFECYCLE_ACK'}});return;}
      await forward(outgoing,result);return;
    }
    if (url.pathname === '/rag-api/documents/metadata-schema') { const context = await authorize(request, 'query'); json(outgoing, 200, schema(context)); return; }
    if (url.pathname === '/rag-api/documents') { const context = await authorize(request, 'query'); assert.equal(request.method,'GET');if(url.searchParams.get('includeInactive')==='true'){assertCapability(context,'ingest');report.includeInactiveReads.push({actorId:context.actorId,corpusId:context.corpusId});}const payload=catalog(context),state=lifecycleStates.get(context.corpusId);Object.assign(payload.documents[0],{enabled:state.enabled,headRevision:state.headRevision,lifecycle:state.lifecycle,milvusStatus:state.enabled?'ready':'disabled',elasticsearchStatus:state.enabled?'ready':'disabled'});if(!state.enabled){payload.summary.enabledDocumentCount=0;payload.summary.disabledDocumentCount=1;payload.summary.searchableChunkCount=0;payload.summary.disabledChunkCount=1;payload.summary.lexicalProjectedCount=0;if(url.searchParams.get('includeInactive')!=='true'){payload.documents=[];payload.summary={...payload.summary,documentCount:0,disabledDocumentCount:0,chunkCount:0,disabledChunkCount:0,byteSize:0};}}json(outgoing,200,payload);return; }
    if (url.pathname === '/rag-api/health') { await authorize(request, 'query'); json(outgoing, 200, { success: true, elasticsearch: { mode: 'active', connected: true }, modelConfig: { embedding: { model: 'synthetic-inventory' } } }); return; }
    if (url.pathname === '/rag-api/documents/publications/preview') {
      const context = await authorize(request, 'ingest'); assert.equal(request.method, 'POST');
      const input = JSON.parse(bytes.toString('utf8')), content = Buffer.from(input.contentBase64, 'base64').toString('utf8');
      assert.ok(content.length > 0 && content.length <= 8192); report.previews++;
      json(outgoing, 200, { success: true, chunkHash: 'sha256:' + 'a'.repeat(64), configurationDigest: schema(context).knowledgeConfig.configDigest,
        documentMetadata: input.documentMetadata ?? {}, chunks: [{ content, startOffset: 0, endOffset: content.length }] }); return;
    }
    if (url.pathname === '/rag-api/documents/publications') {
      const capability = request.method === 'GET' && url.searchParams.get('action') === 'capabilities';
      const context = await authorize(request, capability ? 'query' : 'ingest');
      if (capability) { json(outgoing, 200, { success: true, mode: 'unified', acceptsUploads: context.role !== 'viewer' }); return; }
      if (request.method === 'GET') { json(outgoing, 200, { success: true, requestId: url.searchParams.get('requestId'),
        status: { ingestionState: 'queued', queueState: 'queued', attemptState: 'queued', currentlyActive: false, backendVerified: false } }); return; }
      assert.equal(request.method, 'POST'); assert.ok(!url.searchParams.has('action')); assert.ok(bytes.length > 0);
      const requestId = request.headers.get('x-rag-request-id'); assert.match(requestId, /^[0-9a-f-]{36}$/i);
      report.ingestionAccepted++; json(outgoing, 202, { success: true, status: 'accepted', requestId, documentId: 'upload:' + requestId, ingestionState: 'queued', replayed: false }); return;
    }
    if (url.pathname === '/rag-api/document-search') {
      const context = await authorize(request, 'query'), active = stateFor(context).active?.config.retrieval, identity = schema(context).knowledgeConfig;
      const effective = active ?? { topK: 12, strategy: 'hybrid', policy };
      if (request.method === 'GET') { json(outgoing, 200, { success: true, unified: true, canTune: false,
        policy: effective.policy, topK: effective.topK, strategy: effective.strategy, knowledgeConfig: identity }); return; }
      assert.equal(request.method, 'POST'); const input = JSON.parse(bytes.toString('utf8')); assert.equal(typeof input.query, 'string');
      if (active && ['topK', 'strategy', 'retrieval'].some(key => input[key] !== undefined)) {
        report.activeSearchOverrideAttempts++; json(outgoing, 422, { success: false, error: { code: 'KNOWLEDGE_CONFIG_UNSUPPORTED' } }); return;
      }
      report.searches++;
      if (delayNextSearch) {
        delayNextSearch = false; report.delayedSearchStarted++;
        outgoing.once('close', () => { if (!outgoing.writableEnded) report.delayedSearchClosedBeforeReply++; });
        await new Promise(resolve => setTimeout(resolve, 1500)); report.delayedSearchCompleted++;
      }
      const account = accounts.get(context.actorId);
      json(outgoing, 200, { success: true, query: input.query, strategy: effective.strategy, knowledgeConfig: identity,
        results: [{ id: 'result-' + context.corpusId, documentId: 'document-' + context.corpusId,
          documentVersion: 'sha256:' + 'a'.repeat(64), title: `${account.displayName} ${context.corpusId} search result`,
          snippet: 'Synthetic evidence for ' + input.query, score: 0.8, trustLevel: 'external', match: effective.strategy }], count: 1,
        diagnostics: { status: 'success', mode: 'active', denseCandidateCount: 1, lexicalCandidateCount: 1, fusedCandidateCount: 1, retrievalPolicy: effective.policy }, elapsedMs: 1 }); return;
    }
    json(outgoing, 404, { error: 'Fixture route not implemented.' });
  } catch (error) {
    if (error instanceof RagSecurityError) { report.denials.push({ status: error.status, code: error.code }); json(outgoing, error.status, { success: false, ...error.toResponseBody() }); }
    else { report.denials.push({ status: 500, code: 'FIXTURE_PROTOCOL_ERROR', path: new URL(incoming.url, publicUrl).pathname,
      method: incoming.method, errorType: error?.name ?? 'Error' }); json(outgoing, 500, { success: false, error: { code: 'FIXTURE_PROTOCOL_ERROR', message: 'Synthetic fixture contract rejected the request.' } }); }
  }
});

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  publicUrl = 'http://127.0.0.1:' + server.address().port;
  Object.assign(process.env, { NODE_ENV: 'test', RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS: 'true',
    RAG_ACCESS_MODE: 'oidc', RAG_DEFAULT_TENANT_ID: tenantId, RAG_DEFAULT_CORPUS_ID: corpora[0],
    EMBEDDING_PROVIDER: 'ollama', OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text', OLLAMA_BASE_URL: publicUrl,
    MODEL_PROVIDER: 'ollama', OLLAMA_LLM_MODEL: 'llama3.1', RAG_ALLOWED_LLM_MODELS: 'llama3.1', RAG_ALLOWED_EMBEDDING_MODELS: 'nomic-embed-text' });
  const modules = await Promise.all([import('../../src/lib/knowledge/config-http.ts'), import('../../src/lib/knowledge/config-store.ts'),
    import('../../src/lib/knowledge/config-schema.ts'), import('../../src/lib/security/knowledge-access.ts'), import('../../src/lib/security/request-context.ts'),
    import('../../src/lib/security/session.ts'), import('../../src/lib/knowledge/legacy-config.ts'), import('../../src/lib/security/auth-http.ts'), import('../../src/lib/documents/publication-lifecycle-http.ts')]);
  const [{ createKnowledgeConfigHandler }, storeModule, schemaModule, accessModule, securityModule, sessionModule, legacyModule, { createRagAuthHandler }, {createPublicationLifecycleHttpHandler}] = modules;
  sessions = sessionModule; configModule = schemaModule; createLegacyKnowledgeConfig = legacyModule.createLegacyKnowledgeConfig;
  resolvePrincipalKnowledgeContext = accessModule.resolvePrincipalKnowledgeContext; assertCapability = securityModule.assertCapability;
  RagSecurityError = securityModule.RagSecurityError; KnowledgeConfigError = storeModule.KnowledgeConfigError;
  authHandler = createRagAuthHandler({ store: authStore, publicUrl, callbackUrl: publicUrl + '/rag-api/auth/callback', env: process.env,
    provider: { begin() { throw Error('OIDC network is disabled.'); }, complete() { throw Error('OIDC network is disabled.'); } } });
  const store = {
    async getState(scope) { return structuredClone(stateFor(scope)); },
    async saveDraft(scope, input) {
      const state = stateFor(scope); if (input.expectedVersion !== state.version) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
      const revision = String(BigInt(state.version) + 1n), config = configModule.parseKnowledgeBaseConfig(input.config);
      const next = { ...state, version: revision, draft: { revision, config, configDigest: configModule.knowledgeConfigDigest(config),
        indexFingerprint: configModule.knowledgeIndexFingerprint(config), actorId: input.actorId, source: input.source, createdAt: new Date().toISOString() } };
      states.set(scope.corpusId, next); report.mutations++; return structuredClone(next);
    },
    async activate(scope, input) {
      const state = stateFor(scope); if (input.expectedVersion !== state.version || input.draftRevision !== state.draft?.revision) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
      if (state.active && !configModule.knowledgeIndexCompatible(state.active.config, state.draft.config)) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_REINDEX_REQUIRED');
      const next = { ...state, version: String(BigInt(state.version) + 1n), active: state.draft };
      states.set(scope.corpusId, next); report.activated++; return structuredClone(next);
    },
    async listRevisions(scope) { const state = stateFor(scope); return state.draft ? [structuredClone(state.draft)] : []; },
  };
  lifecycleHandler=createPublicationLifecycleHttpHandler({env:process.env,authorize:(request,options)=>authorize(request,options.capability,options.requestedCorpusId),services:()=>services});
  configHandler = createKnowledgeConfigHandler({ store: () => store, authenticate: (request, options) => authorize(request, options.capability, options.requestedCorpusId) });
  const bootstrap = String.raw`import React from 'react';import{createRoot}from'react-dom/client';
import Shell from './src/components/documents/KnowledgeWorkspaceShell';import Management from './src/components/documents/DocumentManagementWorkspace';
import Search from './src/components/documents/DocumentSearchWorkspace';import Nav from './src/components/KnowledgeWorkspaceNav';
import styles from './src/components/documents/KnowledgeWorkspace.module.css';
import{createScopedPublicationStorage}from'./src/components/documents/publication-storage';
import{savePublicationRecords,PUBLICATION_RECORD_PREFIX,PUBLICATION_STORAGE_KEY}from'./src/components/documents/publication-client';
const params=new URL(location.href).searchParams,search=location.pathname==='/document-search';
window.__t10b3={seedRecords(){const requestId='1fdfd827-b0da-4fd1-a99b-2f434e7f473b';
for(const principalId of ['alice','bob'])for(const corpusId of ['corpus-a','corpus-b']){
const storage=createScopedPublicationStorage(localStorage,{principalId,tenantId:'t10b3-browser-tenant',corpusId});
savePublicationRecords(storage,[{requestId,documentId:'upload:'+requestId,name:principalId+'-'+corpusId+'-task.txt',createdAt:'2026-11-30T00:00:00.000Z',phase:'published'}]);}
const old={requestId,documentId:'upload:'+requestId,name:'unowned-v2-task.txt',createdAt:'2026-11-30T00:00:00.000Z',phase:'published'};
localStorage.setItem(PUBLICATION_RECORD_PREFIX+requestId,JSON.stringify(old));localStorage.setItem(PUBLICATION_STORAGE_KEY,JSON.stringify([old]));
window.dispatchEvent(new StorageEvent('storage',{key:null,storageArea:localStorage}));return{scopes:4};}};
createRoot(document.getElementById('root')).render(<div className={styles.page}><Shell navigation={<Nav active={search?'search':'documents'}/>}>
{search?<Search initialQuery={params.get('q')??''} initialDocumentId={params.get('documentId')??''}/>:<Management/>}</Shell></div>);`;
  const linkAdapter = { name: 'local-next-link-adapter', setup(builder) {
    builder.onResolve({ filter: /^next\/link$/ }, () => ({ path: 'fixture-link', namespace: 't10b3-fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 't10b3-fixture' }, () => ({ resolveDir: root, loader: 'jsx', contents:
      "import React from 'react';export default function FixtureLink({href,children,prefetch:_prefetch,replace:_replace,scroll:_scroll,...props}){return <a href={typeof href==='string'?href:href.pathname} {...props}>{children}</a>}" }));
  } };
  await writeFile(path.join(directory,'bootstrap.tsx'),bootstrap,{flag:'wx'});
  const result = await build({ stdin: { contents: bootstrap, resolveDir: root, loader: 'tsx' }, outfile: path.join(directory, 'app.js'),
    write: false, bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', tsconfig: path.join(root, 'tsconfig.json'),
    plugins: [linkAdapter], logLevel: 'silent' });
  for (const output of result.outputFiles) { assert.equal(path.dirname(output.path), directory); await writeFile(output.path, output.contents, { flag: 'wx' }); }
  await writeFile(path.join(directory, 'state.json'), JSON.stringify({ url: publicUrl, pid: process.pid, control }), { flag: 'wx' });
  ready = true;
  console.log(JSON.stringify({ ready: true, url: publicUrl, pid: process.pid, scope: 'T10b3 actual browser components/auth/config HTTP; synthetic store/catalog/parser/ingestion/search only' }));
} catch (error) {
  server.close(); server.closeAllConnections(); throw error;
}
