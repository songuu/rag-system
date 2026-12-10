import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-query-runtime.ts');
const scope={tenantId:'tenant',corpusId:'corpus',enforceIsolation:true,allowedTrustLevels:['external']};
const security={actorId:'00000000-0000-4000-8000-000000000001',...scope,accessMode:'oidc',role:'owner',requestId:'test'};
const input={scope,security,query:'query',strategy:'hybrid',topK:3};
test('only explicit private canary enables the shared runtime',()=>{
 for(const mode of [undefined,'','document','shared','production'])assert.equal(p.isCorpusQueryCanaryEnabled({RAG_CORPUS_QUERY_MODE:mode}),false);
 assert.equal(p.isCorpusQueryCanaryEnabled({RAG_CORPUS_QUERY_MODE:'private-canary'}),true);
});
test('runtime checks trusted owner and exact scope before reading any configured secret or backend',async()=>{
 for(const patch of [{security:undefined},{security:{...security,role:'admin'}},{security:{...security,accessMode:'local-dev'}},{security:{...security,tenantId:'other'}},{scope:{...scope,enforceIsolation:false}}]){
  await assert.rejects(p.searchCorpusDocuments({...input,...patch},{RAG_CORPUS_QUERY_MODE:'private-canary'}),e=>e.code==='CORPUS_QUERY_FORBIDDEN'&&e.status===403);
 }
});
test('unconfigured database cannot fall back to application credentials and errors contain no secrets',async()=>{
 await assert.rejects(p.observeCorpusQueryIdentity({...input,trust:['external']},{RAG_CORPUS_QUERY_MODE:'private-canary',POSTGRES_URL:'postgres://admin:NEVER_OUTPUT@127.0.0.1:1/db'}),e=>e.status===503&&!JSON.stringify(e).includes('NEVER_OUTPUT')&&e.cause===undefined);
});
