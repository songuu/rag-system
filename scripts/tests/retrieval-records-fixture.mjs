import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const key='__t10d2aNativeRecords';
const url=relative=>pathToFileURL(path.resolve(relative)).href;
const data=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});

/** Cleanup joins both queued callbacks and the writer already removed from the queue. */
export function createTerminalDrain(queue){
  let active=null;
  return function drain(){
    if(active)return active;
    active=(async()=>{while(queue.length)await queue.shift()();})().finally(()=>{active=null;});
    return active;
  };
}

/** Test-only composition: actual HTTP auth/config/terminal/store; fixed local retrieval, never a provider. */
export async function createRetrievalRecordsHarness({native,env,publicUrl,configStore}) {
  assert.equal(new URL(publicUrl).hostname,'127.0.0.1');
  assert.equal(globalThis[key],undefined,'Only one owned record harness may run in a process.');
  env={...env,RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_RETRIEVAL_RECORDS_PROFILE:env.RAG_RETRIEVAL_RECORDS_PROFILE??'search-records/v1'};
  const previous=Object.fromEntries(Object.keys(env).map(name=>[name,process.env[name]]));
  Object.assign(process.env,env);
  const runner=await native.createRecordTransactionRunner();
  const state={native,env,publicUrl,configStore,runner,queue:[],mode:'success',calls:0};
  globalThis[key]=state;
  const securityUrl=url('src/lib/security/request-context.ts'),recordRuntimeUrl=url('src/lib/documents/retrieval-record-runtime.ts');
  const hooks=registerHooks({resolve(specifier,context,next){
    if(specifier==='next/server')return data(`export {NextRequest,NextResponse} from ${JSON.stringify(url('node_modules/next/server.js'))};export function after(work){globalThis.${key}.queue.push(work);}`);
    if(/^\.\/auth-runtime(?:\.ts)?$/.test(specifier)&&context.parentURL===securityUrl)
      return data(`import {resolvePrincipalKnowledgeContext} from ${JSON.stringify(url('src/lib/security/knowledge-access.ts'))};
        export function resolveOidcRagContext(request,options){const s=globalThis.${key};return resolvePrincipalKnowledgeContext(request,s.native.authStore,{...options,env:s.env,publicUrl:s.publicUrl});}`);
    if(specifier==='@/lib/documents/retrieval-record-database'||(/^\.\/retrieval-record-database(?:\.ts)?$/.test(specifier)&&context.parentURL===recordRuntimeUrl))
      return data(`export function createRetrievalRecordTransactionRunner(){return globalThis.${key}.runner;}`);
    if(specifier==='@/lib/documents/publication-search-runtime')return data(`
      export async function searchPublishedDocuments(input){const s=globalThis.${key};s.calls++;
        input.onObservation?.({kind:'embedding',executed:false});
        if(s.mode==='cancelled'||s.mode==='timed-out'){input.onObservation?.({kind:'interruption',reason:s.mode});throw Object.assign(Error('fixed failure'),{code:'PUBLICATION_READ_UNAVAILABLE'});}
        if(s.mode==='failed')throw Object.assign(Error('fixed failure'),{code:'PUBLICATION_READ_UNAVAILABLE'});
        input.onObservation?.({kind:'stage',name:'lexical',state:'empty',elapsedMs:null,inputCount:0,outputCount:0});
        return {evidence:[],diagnostics:{status:'published-view',mode:'unified',viewDigest:'sha256:'+'a'.repeat(64),denseCandidateCount:0,lexicalCandidateCount:0,
          knowledgeConfig:{source:input.knowledgeConfig.source,revision:input.knowledgeConfig.revision,configDigest:input.knowledgeConfig.configDigest,indexFingerprint:input.knowledgeConfig.indexFingerprint}}};}`);
    if(specifier==='@/lib/knowledge/config-resolver')return data(`export * from ${JSON.stringify(url('src/lib/knowledge/config-resolver.ts'))};
      import {resolveKnowledgeConfig as actual} from ${JSON.stringify(url('src/lib/knowledge/config-resolver.ts'))};
      export function resolveKnowledgeConfig(scope){const s=globalThis.${key};return actual(scope,{store:s.configStore,env:s.env});}`);
    if(specifier.startsWith('@/')){const stem='src/'+specifier.slice(2);return next(url(existsSync(stem+'.ts')?stem+'.ts':stem+'/index.ts'),context);}
    return next(specifier,context);
  }});
  try {
    const [{PostgresRetrievalRecordStore},searchRoute,readRoute,sessions,knowledge,{createIngestionRetryFixtureConfig}]=await Promise.all([
      import('../../src/lib/documents/postgres-retrieval-record-store.ts'),import('../../src/app/api/document-search/route.ts'),
      import('../../src/app/api/knowledge-bases/[corpusId]/retrieval-records/route.ts'),import('../../src/lib/security/session.ts'),
      import('../../src/lib/knowledge/config-resolver.ts'),import('./ingestion-retry-fixture.mjs')]);
    for(const corpusId of native.scope.corpora){
      const scope={tenantId:native.scope.tenantId,corpusId},current=await configStore.getState(scope);
      if(current.active)continue;
      const draft=await configStore.saveDraft(scope,{expectedVersion:current.version,config:await createIngestionRetryFixtureConfig(env),
        actorId:native.accounts.alice.principalId,source:'manual'});
      await configStore.activate(scope,{expectedVersion:draft.version,draftRevision:draft.draft.revision,actorId:native.accounts.alice.principalId});
    }
    const store=new PostgresRetrievalRecordStore(runner,{env});
    const identity=(account='alice',corpusId='corpus-a',extra={})=>({actorId:native.accounts[account].principalId,
      tenantId:native.scope.tenantId,corpusId,role:native.accounts[account].role,accessMode:'oidc',requestId:randomUUID(),...extra});
    const headers=(account='alice',corpusId='corpus-a',extra={})=>{
      const cookie=native.cookieFor(account),token=/(?:^|;\s*)rag-session=([^;]+)/.exec(cookie)?.[1];assert.ok(token);
      return {cookie,origin:publicUrl,'content-type':'application/json','x-rag-csrf-token':sessions.deriveRagCsrfToken(decodeURIComponent(token)),
        'x-rag-workspace-id':native.scope.tenantId,'x-rag-corpus-id':corpusId,'x-rag-expected-principal-id':native.accounts[account].principalId,...extra};
    };
    const drain=createTerminalDrain(state.queue);
    const handle=async request=>{
      const pathname=new URL(request.url).pathname;
      if(pathname.endsWith('/document-search'))return searchRoute[request.method](request);
      const match=/\/knowledge-bases\/([^/]+)\/retrieval-records$/.exec(pathname);
      if(match&&request.method==='GET')return readRoute.GET(request,{params:Promise.resolve({corpusId:decodeURIComponent(match[1])})});
      return null;
    };
    const search=({account='alice',corpusId='corpus-a',query='PRIVATE_QUERY_NEVER_RETAINED',extraHeaders={}}={})=>handle(new Request(publicUrl+'/api/document-search',
      {method:'POST',headers:headers(account,corpusId,extraHeaders),body:JSON.stringify({query,corpusId})}));
    const read=({account='alice',corpusId='corpus-a',query='',extraHeaders={}}={})=>handle(new Request(publicUrl+'/api/knowledge-bases/'+corpusId+'/retrieval-records'+query,
      {headers:headers(account,corpusId,extraHeaders)}));
    return {store,runner,identity,headers,search,read,handle,drain,env,
      setMode(mode){assert.ok(['success','failed','timed-out','cancelled'].includes(mode));state.mode=mode;},
      stats:()=>({retrievalCalls:state.calls,queued:state.queue.length,externalModelCalled:false,nativeRecordStore:true,fixedRetrieval:true}),
      resolveKnowledge:scope=>knowledge.resolveKnowledgeConfig(scope,{store:configStore,env}),
      async close(){await drain();hooks.deregister();delete globalThis[key];for(const [name,value]of Object.entries(previous)){
        if(value===undefined)delete process.env[name];else process.env[name]=value;
      }} };
  } catch(error){hooks.deregister();delete globalThis[key];for(const[name,value]of Object.entries(previous)){if(value===undefined)delete process.env[name];else process.env[name]=value;}throw error;}
}
