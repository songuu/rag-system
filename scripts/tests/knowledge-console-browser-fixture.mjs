import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

// This explicitly launched loopback fixture uses real React/client/config HTTP
// and identity-observation code. Persistence and model inventory are synthetic;
// it is never an application server or a native PostgreSQL/model acceptance run.
const runName = process.argv[2] ?? 't10a-browser';
assert.match(runName, /^t10a-browser(?:-[a-z0-9]+)?$/);
const root = process.cwd(), directory = path.join(root, '.codex-tmp', runName);
await mkdir(directory, { recursive: true });
const report = { profile: 't10a-browser-fixture/v1', startedAtUtc: new Date().toISOString(), requests: [],
  modelReads: 0, forbiddenModelWrites: 0, mutations: 0, activated: 0, closed: false,
  productionActivated: false, nativeDatabase: false, externalModelCalled: false };
let state = { version: '0', active: null, draft: null }, prepared = true, loseNext = false, rejectNext = false, delayNext = false;
const token = 'rgs_' + randomBytes(32).toString('base64url'), control = randomBytes(24).toString('hex');
const digest = 'b'.repeat(64), alias = 'rag-publication-' + digest + ':latest';
let publicUrl, handler, csrf, schema, KnowledgeConfigError, configDigest, indexFingerprint, compatible;
const scope = { tenantId: 't10a-browser-tenant', corpusId: 't10a-browser-corpus' };
const server = createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, publicUrl);
    if (incoming.method === 'POST' && incoming.headers.origin !== publicUrl) {
      outgoing.writeHead(403); outgoing.end('Loopback fixture origin required.'); return;
    }
    if (url.pathname === '/__fixture/stop') {
      assert.equal(incoming.headers['x-t10a-control'], control);
      report.closed = true; report.finalVersion = state.version; report.finalActiveRevision = state.active?.revision ?? null;
      await writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
      outgoing.writeHead(200); outgoing.end('Fixture closed.');
      server.close(); server.closeIdleConnections(); return;
    }
    if (url.pathname === '/__fixture/stats') {
      outgoing.setHeader('content-type', 'application/json'); outgoing.end(JSON.stringify({ ...report, version: state.version, activeRevision: state.active?.revision ?? null })); return;
    }
    if (url.pathname === '/api/tags' || url.pathname === '/api/version') {
      assert.equal(incoming.method, 'GET'); report.modelReads++;
      outgoing.setHeader('content-type', 'application/json');
      outgoing.end(JSON.stringify(url.pathname.endsWith('/tags') ? { models: [{ name: 'nomic-embed-text:latest', digest },
        ...(prepared ? [{ name: alias, digest }] : [])] } : { version: '0.15.1' })); return;
    }
    if (url.pathname.startsWith('/api/')) { report.forbiddenModelWrites++; outgoing.writeHead(503); outgoing.end('Inference and model writes are forbidden in this fixture.'); return; }
    if (url.pathname === '/rag-api/auth/session') {
      outgoing.setHeader('content-type', 'application/json'); outgoing.end(JSON.stringify({ enabled: true, authenticated: true, csrfToken: csrf })); return;
    }
    if (url.pathname === '/rag-api/documents/metadata-schema') {
      outgoing.setHeader('content-type', 'application/json'); outgoing.end(JSON.stringify(schema())); return;
    }
    const match = /^\/rag-api\/knowledge-bases\/([^/]+)\/config(\/draft|\/activate|\/import-legacy)?$/.exec(url.pathname);
    if (match) {
      const chunks = []; let size = 0;
      for await (const chunk of incoming) { size += chunk.length; if (size > 36 * 1024) throw Error('Fixture body exceeds limit.'); chunks.push(chunk); }
      const operation = match[2] === '/draft' ? 'draft' : match[2] === '/activate' ? 'activate'
        : match[2] === '/import-legacy' ? 'import' : incoming.method === 'POST' ? 'initialize' : 'active';
      const aborted = new AbortController(); outgoing.once('close', () => { if (!outgoing.writableEnded) aborted.abort(); });
      const request = new Request(publicUrl + incoming.url, { method: incoming.method, headers: incoming.headers, signal: aborted.signal,
        ...(['GET', 'HEAD'].includes(incoming.method) ? {} : { body: Buffer.concat(chunks) }) });
      report.requests.push({ method: incoming.method, operation });
      if (delayNext && !['GET', 'HEAD'].includes(incoming.method)) { delayNext = false; await new Promise(resolve => setTimeout(resolve, 500)); }
      if (rejectNext && !['GET', 'HEAD'].includes(incoming.method)) {
        rejectNext = false; outgoing.writeHead(503, { 'content-type': 'application/json' }); outgoing.end('{"error":{"code":"FIXTURE_UNCOMMITTED"}}'); return;
      }
      const response = await handler(operation, decodeURIComponent(match[1]), request);
      if (loseNext && !['GET', 'HEAD'].includes(incoming.method) && response.ok) {
        loseNext = false; outgoing.writeHead(503, { 'content-type': 'application/json' }); outgoing.end('{"error":{"code":"FIXTURE_LOST_ACK"}}'); return;
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(Buffer.from(await response.arrayBuffer())); return;
    }
    if (url.pathname === '/app.js' || url.pathname === '/app.css') {
      outgoing.setHeader('content-type', url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css');
      outgoing.end(await readFile(path.join(directory, url.pathname.slice(1)))); return;
    }
    if (url.pathname !== '/') { outgoing.writeHead(404); outgoing.end('Not found'); return; }
    const role = url.searchParams.get('role') === 'viewer' ? 'viewer' : 'admin';
    if (url.searchParams.get('reset') === '1') state = { version: '0', active: null, draft: null };
    if (url.searchParams.has('prepared')) prepared = url.searchParams.get('prepared') === '1';
    if (url.searchParams.get('lost') === '1') loseNext = true;
    if (url.searchParams.get('uncommitted') === '1') rejectNext = true;
    if (url.searchParams.get('delay') === '1') delayNext = true;
    outgoing.setHeader('set-cookie', [`rag-session=${token}; HttpOnly; SameSite=Strict; Path=/`, `t10a-role=${role}; SameSite=Strict; Path=/`]);
    outgoing.setHeader('content-type', 'text/html; charset=utf-8');
    outgoing.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>T10a 本地配置验收</title><link rel="stylesheet" href="/app.css"><style>body{margin:0;background:#f3f1eb;color:#17231f;font-family:system-ui,sans-serif}main{max-width:1080px;margin:32px auto;padding:0 20px}nav{display:flex;flex-wrap:wrap;gap:12px;font-size:12px}a{color:#1f5fd1}h1{font-size:24px}#preview{padding:12px;border:1px solid #d8d6ce}button:disabled{cursor:not-allowed}</style><main><h1>知识库配置 · 本地验收夹具</h1><p>真实组件与配置HTTP；内存存储、固定模型库存，禁止推理与模型写入。</p><nav><a href="/?role=admin&reset=1&prepared=1">重置管理员场景</a><a href="/?role=viewer">查看只读角色</a><a href="/?role=admin&reset=1&prepared=0">模型未准备场景</a><a href="/?role=admin&lost=1&prepared=1">下次写入丢失回执</a></nav><div id="root"></div><script src="/app.js"></script></main></html>`);
  } catch {
    outgoing.writeHead(500, { 'content-type': 'text/plain' }); outgoing.end('Local fixture request failed.');
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
publicUrl = 'http://127.0.0.1:' + server.address().port;
Object.assign(process.env, { NODE_ENV: 'test', RAG_UNIFIED_PUBLICATION_MODE: 'active', RAG_DEFAULT_TENANT_ID: scope.tenantId,
  RAG_DEFAULT_CORPUS_ID: scope.corpusId, EMBEDDING_PROVIDER: 'ollama', OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text',
  OLLAMA_BASE_URL: publicUrl, MODEL_PROVIDER: 'ollama', OLLAMA_LLM_MODEL: 'llama3.1',
  RAG_ALLOWED_LLM_MODELS: 'llama3.1', RAG_ALLOWED_EMBEDDING_MODELS: 'nomic-embed-text' });
const [{ createKnowledgeConfigHandler }, storeModule, configModule, { resolvePrincipalKnowledgeContext }, { assertCapability }, sessions, { createLegacyKnowledgeConfig }] = await Promise.all([
  import('../../src/lib/knowledge/config-http.ts'), import('../../src/lib/knowledge/config-store.ts'), import('../../src/lib/knowledge/config-schema.ts'),
  import('../../src/lib/security/knowledge-access.ts'), import('../../src/lib/security/request-context.ts'), import('../../src/lib/security/session.ts'),
  import('../../src/lib/knowledge/legacy-config.ts'),
]);
KnowledgeConfigError = storeModule.KnowledgeConfigError;
({ knowledgeConfigDigest: configDigest, knowledgeIndexFingerprint: indexFingerprint, knowledgeIndexCompatible: compatible } = configModule);
csrf = sessions.deriveRagCsrfToken(token);
const store = {
  async getState() { return structuredClone(state); },
  async saveDraft(_scope, input) {
    if (input.expectedVersion !== state.version) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
    const revision = String(BigInt(state.version) + 1n), config = configModule.parseKnowledgeBaseConfig(input.config);
    state = { ...state, version: revision, draft: { revision, config, configDigest: configDigest(config), indexFingerprint: indexFingerprint(config),
      actorId: input.actorId, source: input.source, createdAt: new Date().toISOString() } }; report.mutations++; return structuredClone(state);
  },
  async activate(_scope, input) {
    if (input.expectedVersion !== state.version || input.draftRevision !== state.draft?.revision) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_CONFLICT');
    if (state.active && !compatible(state.active.config, state.draft.config)) throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_REINDEX_REQUIRED');
    state = { ...state, version: String(BigInt(state.version) + 1n), active: state.draft }; report.activated++; return structuredClone(state);
  },
  async listRevisions() { return state.draft ? [structuredClone(state.draft)] : []; },
};
handler = createKnowledgeConfigHandler({ store: () => store, authenticate: async (request, options) => {
  const role = /(?:^|;\s*)t10a-role=viewer(?:;|$)/.test(request.headers.get('cookie') ?? '') ? 'viewer' : 'admin';
  const authStore = { async findSession(hash) { return hash === sessions.hashRagSecret('session', token) ? {
    principal: { id: 't10a-local-principal', disabled: false, systemAdministrator: false }, expiresAt: '2030-01-01T00:00:00.000Z' } : null; },
    async findApiCredential() { return null; }, async getKnowledgeAccess(_id, tenantId, corpusId) {
      return tenantId === scope.tenantId && corpusId === scope.corpusId ? { ...scope, workspaceRole: role, knowledgeRole: role } : null;
    } };
  const context = await resolvePrincipalKnowledgeContext(request, authStore, { ...options, env: process.env, publicUrl, requestId: 't10a-browser' });
  assertCapability(context, options.capability); return context;
} });
schema = () => {
  const config = state.active?.config ?? createLegacyKnowledgeConfig();
  return { success: true, enabled: true, scope, knowledgeConfig: { source: state.active ? 'active' : 'legacy', revision: state.active?.revision ?? null,
    configDigest: state.active?.configDigest ?? configDigest(config), indexFingerprint: state.active?.indexFingerprint ?? indexFingerprint(config) },
    fields: config.metadata.fields, defaultFilterCount: config.metadata.filter.length };
};
const bootstrap = `import React,{useCallback,useEffect,useState} from 'react';import{createRoot}from'react-dom/client';
import Panels from './src/components/documents/KnowledgeSettingsPanels';import{parseMetadataSchema}from'./src/lib/documents/metadata-form-contract';
function App(){const[schema,setSchema]=useState(null),[locked,setLocked]=useState(false),[preview,setPreview]=useState(true),[notice,setNotice]=useState('');
const reload=useCallback(async()=>{const r=await fetch('/rag-api/documents/metadata-schema');setSchema(parseMetadataSchema(await r.json()));},[]);useEffect(()=>{void reload();},[reload]);
const begin=useCallback(op=>{setLocked(true);if(op==='activate')setPreview(false);},[]);const finish=useCallback((message,refresh)=>{setLocked(false);setNotice(message);if(refresh)void reload();},[reload]);
return <><p id="preview">{preview?'现有上传预览有效':'上传预览已失效，请重新生成'}</p><button id="upload" disabled={locked||!schema}>上传资料</button><button id="schema-refresh" onClick={()=>{setSchema(null);setTimeout(()=>void reload(),1200);}}>夹具：刷新字段信息</button><p role="status">{notice}</p><Panels schema={schema} onWritesLocked={begin} onResolved={finish}/></>;}
createRoot(document.getElementById('root')).render(<App/>);`;
await build({ stdin: { contents: bootstrap, resolveDir: root, loader: 'tsx' }, outfile: path.join(directory, 'app.js'), bundle: true,
  platform: 'browser', format: 'iife', jsx: 'automatic', tsconfig: path.join(root, 'tsconfig.json'), logLevel: 'silent' });
await writeFile(path.join(directory, 'state.json'), JSON.stringify({ url: publicUrl, pid: process.pid, control }), { flag: 'wx' });
console.log(JSON.stringify({ ready: true, url: publicUrl, pid: process.pid, scope: 'isolated browser/config fixture; no model writes or inference' }));
