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
const runName = process.argv[2] ?? 't10c1-browser';
assert.match(runName, /^t10c1-browser(?:-[a-z0-9]+)?$/);
const root = process.cwd(), directory = path.join(root, '.codex-tmp', runName);
await mkdir(directory, { recursive: true });
await writeFile(path.join(directory, 'fixture-owner.json'), JSON.stringify({ pid: process.pid, runName }), { flag: 'wx' });
const tenantId = 't10c1-browser-tenant', corpora = ['corpus-a', 'corpus-b'];
const accounts = new Map(['alice', 'bob', 'viewer'].map(id => [id, {
  id, displayName: id === 'alice' ? 'Alice' : id === 'bob' ? 'Bob' : 'Viewer',
  role: id === 'viewer' ? 'viewer' : 'admin', token: 'rgs_' + randomBytes(32).toString('base64url'),
}]));
const control = randomBytes(24).toString('hex'), digest = 'b'.repeat(64), alias = 'rag-publication-' + digest + ':latest';
const states = new Map(corpora.map(id => [id, { version: '0', active: null, draft: null }]));
const report = { profile: 't10c1-workspace-browser-fixture/v1', startedAtUtc: new Date().toISOString(),
  resources: [], configRequests: [], denials: [], sessionReads: 0, modelReads: 0, forbiddenModelWrites: 0,
  mutations: 0, activated: 0, previews: 0, ingestionAccepted: 0, searches: 0,
  delayedSearchStarted: 0, delayedSearchCompleted: 0, delayedSearchClosedBeforeReply: 0,
  activeSearchOverrideAttempts: 0, closed: false, nativeDatabase: false,
  syntheticCatalogParsingIngestionAndRetrieval: true, productionActivated: false, externalModelCalled: false };
let publicUrl, configHandler, authHandler, sessions, configModule, createLegacyKnowledgeConfig, resolvePrincipalKnowledgeContext, assertCapability, RagSecurityError, KnowledgeConfigError;
let loseNextConfigAck = false, delayNextSearch = false, prepared = true, ready = false, searchMode='normal';
report.searchModes=[];report.syntheticActiveKnowledgeConfig=true;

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
    env: process.env, publicUrl, requestId: 't10c1-browser', requestedCorpusId,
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
      assert.equal(incoming.method, 'POST'); assert.equal(incoming.headers['x-t10c1-control'], control);
      if (url.pathname === '/__fixture/stop') {
        report.closed = true;
        report.finalStates = Object.fromEntries([...states].map(([id, state]) => [id, { version: state.version, activeRevision: state.active?.revision ?? null }]));
        await writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
        json(outgoing, 200, { closed: true }); server.close(); server.closeIdleConnections(); return;
      }
      assert.equal(url.pathname, '/__fixture/control');
      const input = JSON.parse((await body(incoming, 4096)).toString('utf8'));
      assert.ok(Object.keys(input).every(key => ['account','loseNextConfigAck','delayNextSearch','prepared','searchMode'].includes(key)));
      if(input.searchMode!==undefined){assert.ok(['normal','missing','zero','mismatch','http-error','invalid','capability-mismatch'].includes(input.searchMode));searchMode=input.searchMode;}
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
      outgoing.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>T10c1 本地工作区验收</title><link rel="stylesheet" href="/app.css"><style>body{margin:0;background:#f3f6f8;font-family:system-ui,sans-serif}*{box-sizing:border-box}</style><div id="root"></div><script src="/app.js"></script></html>'); return;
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
    if (url.pathname === '/rag-api/documents/metadata-schema') { const context = await authorize(request, 'query'); json(outgoing, 200, schema(context)); return; }
    if (url.pathname === '/rag-api/documents') { const context = await authorize(request, 'query'); assert.equal(request.method, 'GET'); json(outgoing, 200, catalog(context)); return; }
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
    if(url.pathname==='/rag-api/document-search'){
      const context=await authorize(request,'query'),active=stateFor(context).active.config.retrieval,identity=schema(context).knowledgeConfig;
      const observed=searchMode==='capability-mismatch'?{...identity,revision:'999'}:identity;
      if(request.method==='GET'){json(outgoing,200,{success:true,unified:true,canTune:false,policy:active.policy,topK:active.topK,strategy:active.strategy,knowledgeConfig:observed});return;}
      assert.equal(request.method,'POST');const input=JSON.parse(bytes.toString('utf8'));assert.equal(typeof input.query,'string');
      assert.ok(!['topK','strategy','retrieval'].some(key=>input[key]!==undefined),'active search must not override server settings');
      report.searches++;const count=report.searches,mode=searchMode;report.searchModes.push({mode,actorId:context.actorId,corpusId:context.corpusId});
      const requestId='debug:'+context.actorId+':'+context.corpusId+':'+count;
      if(delayNextSearch){delayNextSearch=false;report.delayedSearchStarted++;outgoing.once('close',()=>{if(!outgoing.writableEnded)report.delayedSearchClosedBeforeReply++;});await new Promise(resolve=>setTimeout(resolve,1500));report.delayedSearchCompleted++;}
      if(mode==='http-error'){json(outgoing,503,{success:false,requestId,error:{code:'SEARCH_UNAVAILABLE',message:'PRIVATE_FAILURE_BODY'}});return;}
      if(mode==='invalid'){outgoing.writeHead(200,{'content-type':'application/json'});outgoing.end('{PRIVATE_INVALID_RESPONSE');return;}
      const zero=mode==='zero',account=accounts.get(context.actorId),candidate={documentId:'document-'+context.corpusId,documentVersion:'sha256:'+'a'.repeat(64),generation:'1',chunkId:'PRIVATE_CANDIDATE',score:0.8,decision:'retained',position:1};
      const stages=[{stage:'dense',status:zero?'empty':'completed',scoreKind:'cosine',totalCount:zero?0:1,retainedCount:zero?0:1,omittedCount:0,candidates:zero?[]:[candidate]},
        {stage:'lexical',status:'disabled',scoreKind:'bm25',totalCount:0,retainedCount:0,omittedCount:0,candidates:[]},
        {stage:'fusion',status:zero?'empty':'completed',scoreKind:'retrieval',totalCount:zero?0:1,retainedCount:zero?0:1,omittedCount:0,candidates:zero?[]:[candidate]}];
      const diagnostics=mode==='missing'?{status:'published-view',mode:'unified'}:{status:'published-view',mode:'unified',denseCandidateCount:zero?0:1,lexicalCandidateCount:0,fusedCandidateCount:zero?0:1,retrievalPolicy:active.policy,policyDigest:'sha256:'+'c'.repeat(64),candidateStages:stages};
      json(outgoing,200,{success:true,requestId,query:input.query,strategy:active.strategy,knowledgeConfig:mode==='mismatch'?{...identity,revision:'999'}:identity,
        results:zero?[]:[{id:'result-'+context.corpusId,documentId:'document-'+context.corpusId,documentVersion:'sha256:'+'a'.repeat(64),title:account.displayName+' '+context.corpusId+' search result',snippet:'PRIVATE_SNIPPET_'+input.query,score:0.8,trustLevel:'external',match:active.strategy}],
        count:zero?0:1,diagnostics,...(mode==='missing'?{}:{elapsedMs:zero?0:1}),privateExtra:{authorization:'PRIVATE_RESPONSE_CREDENTIAL'}});return;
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
    import('../../src/lib/security/session.ts'), import('../../src/lib/knowledge/legacy-config.ts'), import('../../src/lib/security/auth-http.ts')]);
  const [{ createKnowledgeConfigHandler }, storeModule, schemaModule, accessModule, securityModule, sessionModule, legacyModule, { createRagAuthHandler }] = modules;
  sessions = sessionModule; configModule = schemaModule; createLegacyKnowledgeConfig = legacyModule.createLegacyKnowledgeConfig;
  resolvePrincipalKnowledgeContext = accessModule.resolvePrincipalKnowledgeContext; assertCapability = securityModule.assertCapability;
  RagSecurityError = securityModule.RagSecurityError; KnowledgeConfigError = storeModule.KnowledgeConfigError;
  authHandler = createRagAuthHandler({ store: authStore, publicUrl, callbackUrl: publicUrl + '/rag-api/auth/callback', env: process.env,
    provider: { begin() { throw Error('OIDC network is disabled.'); }, complete() { throw Error('OIDC network is disabled.'); } } });
  for(const corpusId of corpora){
    const config=createLegacyKnowledgeConfig();config.retrieval={...config.retrieval,topK:3,strategy:'semantic',policy:{denseCandidateK:3,lexicalCandidateK:3,lexicalProfile:'cjk',fusion:{mode:'rrf',rankConstant:60},threshold:{stage:'dense',value:0.2}}};
    states.set(corpusId,{version:'1',draft:null,active:{revision:'1',config,configDigest:configModule.knowledgeConfigDigest(config),indexFingerprint:configModule.knowledgeIndexFingerprint(config),source:'manual',actorId:'fixture',createdAt:'2026-11-30T00:00:00.000Z'}});
  }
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
  configHandler = createKnowledgeConfigHandler({ store: () => store, authenticate: (request, options) => authorize(request, options.capability, options.requestedCorpusId) });
  const bootstrap = String.raw`import React from 'react';import{createRoot}from'react-dom/client';
import Shell from './src/components/documents/KnowledgeWorkspaceShell';import Management from './src/components/documents/DocumentManagementWorkspace';
import Search from './src/components/documents/DocumentSearchWorkspace';import Nav from './src/components/KnowledgeWorkspaceNav';
import styles from './src/components/documents/KnowledgeWorkspace.module.css';
const params=new URL(location.href).searchParams,search=location.pathname==='/document-search';
window.__t10c1={ready:true};
createRoot(document.getElementById('root')).render(<div className={styles.page}><Shell navigation={<Nav active={search?'search':'documents'}/>}>
{search?<Search initialQuery={params.get('q')??''} initialDocumentId={params.get('documentId')??''}/>:<Management/>}</Shell></div>);`;
  const linkAdapter = { name: 'local-next-link-adapter', setup(builder) {
    builder.onResolve({ filter: /^next\/link$/ }, () => ({ path: 'fixture-link', namespace: 't10c1-fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 't10c1-fixture' }, () => ({ resolveDir: root, loader: 'jsx', contents:
      "import React from 'react';export default function FixtureLink({href,children,prefetch:_prefetch,replace:_replace,scroll:_scroll,...props}){return <a href={typeof href==='string'?href:href.pathname} {...props}>{children}</a>}" }));
  } };
  await writeFile(path.join(directory,'bootstrap.tsx'),bootstrap,{flag:'wx'});
  const result = await build({ stdin: { contents: bootstrap, resolveDir: root, loader: 'tsx' }, outfile: path.join(directory, 'app.js'),
    write: false, bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', tsconfig: path.join(root, 'tsconfig.json'),
    plugins: [linkAdapter], logLevel: 'silent' });
  for (const output of result.outputFiles) { assert.equal(path.dirname(output.path), directory); await writeFile(output.path, output.contents, { flag: 'wx' }); }
  await writeFile(path.join(directory, 'state.json'), JSON.stringify({ url: publicUrl, pid: process.pid, control }), { flag: 'wx' });
  ready = true;
  console.log(JSON.stringify({ ready: true, url: publicUrl, pid: process.pid, scope: 'T10c1 actual browser components/auth/config HTTP; synthetic store/catalog/parser/ingestion/search only' }));
} catch (error) {
  server.close(); server.closeAllConnections(); throw error;
}
