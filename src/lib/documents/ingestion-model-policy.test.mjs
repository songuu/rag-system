import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const keys=['EMBEDDING_PROVIDER','OLLAMA_EMBEDDING_MODEL','OLLAMA_BASE_URL','RAG_ALLOWED_EMBEDDING_MODELS'];
const old=keys.map(k=>process.env[k]);
Object.assign(process.env,{EMBEDDING_PROVIDER:'ollama',OLLAMA_EMBEDDING_MODEL:'test-model',OLLAMA_BASE_URL:'http://127.0.0.1:11434',RAG_ALLOWED_EMBEDDING_MODELS:'test-model'});
const {prepareIngestionPublication}=await import('./ingestion-worker.ts');
const {createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
const digest='a'.repeat(64),alias='rag-publication-'+digest+':latest';
const config=createDefaultKnowledgeBaseConfig();config.embedding.model='test-model';
const scope={tenantId:'security-test',corpusId:'corpus-test'};
const knowledge={scope,source:'legacy',revision:null,headVersion:'0',config,configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
const job={...scope,id:'77539e82-2f60-464e-84c7-ddbdd7f5cd40',requestId:'0cf8563a-d5cd-48ed-b8b5-073ad9fbc83d',documentId:'upload:0cf8563a-d5cd-48ed-b8b5-073ad9fbc83d',filename:'a.txt',contentType:'text/plain',knowledge,expectedChunkHash:null};
test('legacy preparation rechecks model admission when the policy or source digest changes',async(t)=>{
  const previousFetch=globalThis.fetch;
  try{
    for(const mode of ['tighten-policy','move-source-tag'])await t.test(mode,async()=>{
      process.env.RAG_ALLOWED_EMBEDDING_MODELS='test-model';let batches=0,tags=0;
      globalThis.fetch=async(url,options={})=>{
        const u=new URL(url);assert.equal(u.hostname,'127.0.0.1','All provider IO remains inside this deterministic in-process fixture.');
        if(u.pathname==='/api/tags'){tags++;return Response.json({models:[{name:'test-model:latest',digest:mode==='move-source-tag'&&tags>1?'b'.repeat(64):digest},{name:alias,digest}]});}
        if(u.pathname==='/api/version')return Response.json({version:'0.13.0'});
        if(u.pathname==='/api/embed'){
          batches++;const body=JSON.parse(options.body);
          if(mode==='tighten-policy')process.env.RAG_ALLOWED_EMBEDDING_MODELS='approved-other';
          return Response.json({model:alias,embeddings:body.input.map(()=>Array(768).fill(0.5))});
        }
        assert.fail('Unexpected provider endpoint: '+u.pathname);
      };
      await assert.rejects(prepareIngestionPublication(job,Buffer.from('evidence '.repeat(2400)),new AbortController().signal,async()=>{}),
        error=>mode==='tighten-policy'?error.code==='MODEL_NOT_ALLOWED':/source|identity/i.test(error.message));
      assert.equal(batches,mode==='tighten-policy'?1:0);
    });
  }finally{
    globalThis.fetch=previousFetch;keys.forEach((key,i)=>{if(old[i]===undefined)delete process.env[key];else process.env[key]=old[i];});
  }
});
