import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
  throw error;
}}});
const {PostgresIngestionRetryStore}=await import('./postgres-ingestion-retry-store.ts');
const {PostgresQueryError}=await import('../postgres/client.ts');
const {createLegacyKnowledgeConfig}=await import('../knowledge/legacy-config.ts');
const {knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
const scope={tenantId:'retry-tenant',corpusId:'retry-corpus'};
const parentRequestId='11111111-1111-4111-8111-111111111111';
const retryRequestId='22222222-2222-4222-8222-222222222222';
const parentId='33333333-3333-4333-8333-333333333333';
const config=createLegacyKnowledgeConfig({});
config.ingestion.parserRevision='sha256:'+'a'.repeat(64);
config.embedding.model='rag-publication-'+'b'.repeat(64)+':latest';
config.embedding.revision='sha256:'+'b'.repeat(64);
const knowledge={scope,source:'legacy',revision:null,headVersion:'0',config,
 configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
const bytes=Buffer.from('retained source');
const sourceHash='sha256:'+createHash('sha256').update(bytes).digest('hex');
const input=()=>({...scope,parentRequestId,retryRequestId,actorId:'actor-a',accessMode:'oidc',role:'member',knowledge});
const parent=()=>({...scope,tenant_id:scope.tenantId,corpus_id:scope.corpusId,id:parentId,request_id:parentRequestId,
 document_id:'upload:'+parentRequestId,upload_id:'44444444-4444-4444-8444-444444444444',filename:'retained.txt',content_type:'text/plain',
 expected_chunk_hash:null,input_digest:'sha256:'+'a'.repeat(64),actor_id:'actor-a',access_mode:'oidc',submitted_role:'member',api_credential_id:null,
 knowledge_json:knowledge,document_metadata:{},source_bytes:bytes.length,source_chunks:1,source_sha256:sourceHash,
 status:'failed',attempts:3,max_attempts:3,lease_token:null,lease_expires_at:null,lease_generation:'3',error_code:'FIXTURE_FAILED',
 created_at:'2026-11-30T00:00:00Z',updated_at:'2026-11-30T00:00:00Z'});
function fixture(options={}){
 const calls=[];let job,link,authorizationCount=0;const original=parent();
 const retained=options.bytes??bytes;
 Object.assign(original,{source_bytes:retained.length,source_chunks:Math.ceil(retained.length/262144),
  source_sha256:'sha256:'+createHash('sha256').update(retained).digest('hex')},options.parent);
 const client={async query(sql,values=[]){calls.push({sql,values});if(options.onQuery)await options.onQuery(sql,values);
  if(sql.includes('rag_lock_ingestion_authorization'))return {rows:options.authorized===false||options.denyFinalAuthorization&&++authorizationCount>1?[]:[{workspace_role:'member',knowledge_role:'member',credential_role:'owner'}]};
  if(sql.includes('rag_ingestion_retry_blocked'))return {rows:[{blocked:options.blocked??false}]};
  if(sql.includes('knowledge_base_config_heads'))return {rows:options.configRows??[]};
  if(sql.startsWith('select')&&sql.includes('ingestion_manual_retries')){
   if(sql.includes('retry_request_id=$3'))return {rows:values[2]===parentRequestId?(options.parentLink?[options.parentLink]:[]):link?[link]:options.exactLink?[options.exactLink]:[]};
   if(sql.includes('parent_request_id=$3'))return {rows:link?[link]:options.childRows??(options.childExists?[{retry_request_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}]:[])};
   return {rows:options.parentLink?[options.parentLink]:[]};
  }
  if(sql.startsWith('select')&&sql.includes('ingestion_jobs')){
   if(sql.includes('chunk_index'))return {rows:options.chunkRows??[{chunk_index:values[3],data:retained.subarray(values[3]*262144,(values[3]+1)*262144)}]};
   if(sql.includes('j.request_id=$3')){
    if(values[2]===parentRequestId)return {rows:options.missingParent?[]:[original]};
    return {rows:job?[job]:options.collision?[{...original,request_id:retryRequestId}]:[]};
   }
   if(sql.includes('j.id=$1'))return {rows:job?[job]:[]};
  }
  if(sql.includes('count(*)')&&sql.includes('ingestion_upload_chunks'))return {rows:[options.stats??{chunk_count:String(original.source_chunks),byte_size:String(retained.length),first_index:0,last_index:original.source_chunks-1}]};
  if(sql.includes('rag_read_publication_request_state'))return {rows:[{state:null}]};
  if(sql.startsWith('insert into public.ingestion_jobs')){
   job={...original,id:values[0],tenant_id:values[1],corpus_id:values[2],request_id:values[3],document_id:values[4],upload_id:values[5],
    input_digest:values[9],actor_id:values[10],access_mode:values[11],submitted_role:values[12],api_credential_id:values[13],
    knowledge_json:JSON.parse(values[14]),document_metadata:JSON.parse(values[15]),status:'queued',attempts:0,error_code:null};
  }
  if(sql.startsWith('insert into public.ingestion_manual_retries'))link={tenant_id:values[0],corpus_id:values[1],parent_request_id:values[2],retry_request_id:values[3],root_request_id:values[4],depth:values[5],intent_digest:values[6]};
  return {rows:[]};
 },async withTransaction(operation,work){calls.push({sql:'BEGIN '+operation,values:[]});
  try{const result=await work(this);if(options.loseAck)throw new PostgresQueryError('commit',new Error('private commit sentinel'));
   calls.push({sql:'COMMIT',values:[]});return result;
  }catch(error){calls.push({sql:'ROLLBACK',values:[]});if(options.wrapErrors)throw new PostgresQueryError(operation,error);throw error;}
 }};
 return {client,calls,original,get job(){return job;},get link(){return link;},set link(value){link=value;}};
}
const make=(f,options={})=>new PostgresIngestionRetryStore(f.client,{env:{RAG_ACCESS_MODE:'oidc'},...options});
test('invalid authority, scopes and UUID pairs reject before database IO',async()=>{
 const f=fixture();const store=make(f);
 for(const patch of [{parentRequestId:'bad'},{retryRequestId:parentRequestId},{tenantId:'../bad'},{actorId:''},{role:'viewer'},{apiCredentialId:'bad'}]){
  await assert.rejects(store.acceptRetry({...input(),...patch}),{code:'INGESTION_RETRY_INVALID'});
 }
 assert.equal(f.calls.length,0);
 await assert.rejects(new PostgresIngestionRetryStore({query:async()=>assert.fail('no IO')}).acceptRetry(input()),{code:'INGESTION_RETRY_UNAVAILABLE'});
});
test('first acceptance locks config then parent then current auth; source/job/receipt share one transaction',async()=>{
 const f=fixture(),snapshot=structuredClone(f.original);const receipt=await make(f).acceptRetry(input());
 assert.equal(receipt.replayed,false);assert.equal(receipt.depth,1);assert.equal(receipt.rootRequestId,parentRequestId);
 assert.equal(receipt.job.requestId,retryRequestId);assert.equal(receipt.job.state,'queued');assert.equal(receipt.job.attempts,0);
 assert.deepEqual(f.original,snapshot);assert.notEqual(f.job.upload_id,f.original.upload_id);
 const configIndex=f.calls.findIndex(c=>c.sql.includes('rag_lock_knowledge_config'));
 const parentIndex=f.calls.findIndex(c=>c.sql.includes('for update of j'));
 const authIndex=f.calls.findIndex(c=>c.sql.includes('rag_lock_ingestion_authorization'));
 assert.ok(configIndex<parentIndex&&parentIndex<authIndex);
 assert.equal(f.calls.filter(c=>c.sql.startsWith('BEGIN')).length,1);
 const chunks=f.calls.filter(c=>c.sql.includes('insert into public.ingestion_upload_chunks'));
 assert.equal(chunks.length,1);assert.deepEqual(chunks[0].values[2],bytes);
 assert.ok(f.calls.some(c=>c.sql.includes("'statement_timeout','15000'")&&c.values.includes('150000')));
 assert.equal(f.calls.at(-1).sql,'COMMIT');
 assert.ok(f.calls.every(c=>!/^select.*public\.(publication_requests|document_publication_heads|connector_document_bindings)/s.test(c.sql)));
});
test('same UUID replay neither copies source nor rebinds accepted role or credential',async()=>{
 const f=fixture();const store=make(f);const first=await store.acceptRetry(input());f.calls.length=0;
 const result=await store.acceptRetry({...input(),role:'admin',apiCredentialId:'55555555-5555-4555-8555-555555555555',knowledge:{...knowledge,headVersion:'4'}});
 assert.equal(result.replayed,true);assert.deepEqual(result.job,first.job);assert.equal(result.job.apiCredentialId,undefined);
 assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')&&!c.sql.includes('c.chunk_index')));
});
test('missing or foreign parent remains indistinguishable and precedes receipt lookup',async()=>{
 for(const options of [{missingParent:true},{parent:{actor_id:'other'}},{parent:{access_mode:'local-dev'}}]){
  const f=fixture(options);await assert.rejects(make(f).getRetry(input()),{code:'INGESTION_RETRY_NOT_FOUND'});
  assert.ok(f.calls.every(c=>!c.sql.includes('ingestion_manual_retries')));
 }
});
test('GET authorizes parent and returns only an exact immutable link; absent link is null without writes',async()=>{
 const f=fixture();const store=make(f);assert.equal(await store.getRetry(input()),null);
 assert.ok(f.calls.some(c=>c.sql.includes('rag_lock_ingestion_authorization')));
 assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')&&!c.sql.startsWith('update')));
 await store.acceptRetry(input());f.calls.length=0;const result=await store.getRetry(input());
 assert.equal(result.replayed,true);assert.equal(result.job.requestId,retryRequestId);
 assert.ok(f.calls.every(c=>!c.sql.includes('rag_ingestion_retry_blocked')&&!c.sql.includes('knowledge_base_config_heads')&&!c.sql.includes('c.chunk_index')));
});
test('current authorization denial survives real transaction error wrapping',async()=>{
 const f=fixture({authorized:false,wrapErrors:true});await assert.rejects(make(f).acceptRetry(input()),{code:'RAG_CAPABILITY_FORBIDDEN',status:403});
 assert.equal(f.calls.at(-1).sql,'ROLLBACK');assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
});
test('failed-only, no lease, publication and connector blocker checks reject before copying',async()=>{
 for(const options of [{parent:{status:'prepared'}},{parent:{status:'running',lease_token:parentId}},{parent:{lease_token:parentId}},{blocked:true}]){
  const f=fixture(options);await assert.rejects(make(f).acceptRetry(input()),{code:'INGESTION_RETRY_NOT_ELIGIBLE'});
  assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
 }
});
test('malformed blocker result fails closed and does not copy',async()=>{
 const f=fixture({blocked:'false'});await assert.rejects(make(f).acceptRetry(input()),{code:'INGESTION_RETRY_UNAVAILABLE'});
 assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
});
test('ordinary UUID collision and existing parent child reject without new upload',async()=>{
 for(const options of [{collision:true},{childExists:true}]){
  const f=fixture(options);await assert.rejects(make(f).acceptRetry(input()),{code:'INGESTION_RETRY_CONFLICT'});
  assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
 }
});
test('lineage carries root and enforces at most three manual children',async()=>{
 const f=fixture({parentLink:{root_request_id:parentId,depth:2}});const receipt=await make(f).acceptRetry(input());
 assert.equal(receipt.rootRequestId,parentId);assert.equal(receipt.depth,3);
 const limited=fixture({parentLink:{root_request_id:parentId,depth:3}});
 await assert.rejects(make(limited).acceptRetry(input()),{code:'INGESTION_RETRY_LIMIT'});
 assert.ok(limited.calls.every(c=>!c.sql.startsWith('insert')));
});
test('configuration identity drift rejects while a later draft head alone is irrelevant',async()=>{
 const changed=structuredClone(knowledge);changed.config.ingestion.chunking.sizeChars=300;
 changed.configDigest=knowledgeConfigDigest(changed.config);changed.indexFingerprint=knowledgeIndexFingerprint(changed.config);
 const f=fixture();await assert.rejects(make(f).acceptRetry({...input(),knowledge:changed}),{code:'KNOWLEDGE_CONFIG_CHANGED'});
 assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
});
test('missing, discontinuous, extra and corrupt retained chunks roll back atomically',async()=>{
 for(const options of [{chunkRows:[]},{chunkRows:[{chunk_index:1,data:bytes}]},{chunkRows:[{chunk_index:0,data:Buffer.from('corrupted source')}]},
  {stats:{chunk_count:'2',byte_size:String(bytes.length),first_index:0,last_index:1}}]){
  const f=fixture(options);await assert.rejects(make(f).acceptRetry(input()),{code:'INGESTION_RETRY_SOURCE_UNAVAILABLE'});
  assert.equal(f.calls.at(-1).sql,'ROLLBACK');assert.ok(f.calls.every(c=>!c.sql.startsWith('insert into public.ingestion_jobs')));
 }
});
test('abort during chunk copy and the independent total deadline roll back before commit',async()=>{
 const controller=new AbortController();const f=fixture({onQuery(sql){if(sql.includes('c.chunk_index'))controller.abort();}});
 await assert.rejects(make(f).acceptRetry({...input(),signal:controller.signal}),{code:'INGESTION_RETRY_CANCELLED'});
 assert.equal(f.calls.at(-1).sql,'ROLLBACK');
 let time=0;const slow=fixture({onQuery(sql){if(sql.includes('rag_ingestion_retry_blocked'))time=120001;}});
 await assert.rejects(make(slow,{now:()=>time}).acceptRetry(input()),{code:'INGESTION_RETRY_UNAVAILABLE'});
 assert.ok(slow.calls.every(c=>!c.sql.startsWith('insert')));
});
test('COMMIT ACK uncertainty names only the supplied retry pair and never retries mutation',async()=>{
 const f=fixture({loseAck:true});await assert.rejects(make(f).acceptRetry(input()),error=>{
  assert.equal(error.code,'INGESTION_RETRY_UNKNOWN');assert.equal(error.parentRequestId,parentRequestId);assert.equal(error.retryRequestId,retryRequestId);
  assert.ok(!error.message.includes('sentinel'));return true;
 });assert.equal(f.calls.filter(c=>c.sql.startsWith('BEGIN')).length,1);
});

test('multi-chunk copy awaits each bounded index and stores exactly the verified bytes',async()=>{
 const retained=Buffer.alloc(262144*2+7,67),f=fixture({bytes:retained});
 const result=await make(f).acceptRetry(input());
 assert.equal(result.job.sourceBytes,retained.length);assert.equal(result.job.sourceChunks,3);
 const reads=f.calls.filter(c=>c.sql.includes('select c.chunk_index,c.data'));
 const writes=f.calls.filter(c=>c.sql.startsWith('insert into public.ingestion_upload_chunks'));
 assert.deepEqual(reads.map(c=>c.values[3]),[0,1,2]);assert.deepEqual(writes.map(c=>c.values[2].length),[262144,262144,7]);
 for(let i=0;i<2;i++)assert.ok(f.calls.indexOf(writes[i])<f.calls.indexOf(reads[i+1]));
 assert.ok(reads.every(c=>c.sql.includes('c.chunk_index=$4')));
});
test('final authorization and abort after child insertion roll the whole acceptance back',async()=>{
 const denied=fixture({denyFinalAuthorization:true});
 await assert.rejects(make(denied).acceptRetry(input()),{code:'RAG_CAPABILITY_FORBIDDEN'});
 assert.ok(denied.calls.some(c=>c.sql.startsWith('insert into public.ingestion_manual_retries')));
 assert.equal(denied.calls.at(-1).sql,'ROLLBACK');
 const controller=new AbortController();const cancelled=fixture({onQuery(sql){if(sql.startsWith('insert into public.ingestion_manual_retries'))controller.abort();}});
 await assert.rejects(make(cancelled).acceptRetry({...input(),signal:controller.signal}),{code:'INGESTION_RETRY_CANCELLED'});
 assert.equal(cancelled.calls.at(-1).sql,'ROLLBACK');
});
test('known receipt ignores later parent retention damage and execution-config drift, while a wrong relation stays hidden',async()=>{
 const f=fixture(),store=make(f);await store.acceptRetry(input());
 f.original.source_sha256=null;f.original.source_bytes=null;f.original.status='prepared';f.calls.length=0;
 const receipt=await store.acceptRetry({...input(),knowledge:{...knowledge,headVersion:'9'}});
 assert.equal(receipt.replayed,true);assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
 f.link={...f.link,parent_request_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'};
 assert.equal(await store.getRetry(input()),null);
 await assert.rejects(store.acceptRetry(input()),{code:'INGESTION_RETRY_CONFLICT'});
});

test('the new child snapshots the locked current least role after a route-context downgrade race',async()=>{
 const f=fixture();const receipt=await make(f).acceptRetry({...input(),role:'owner'});
 assert.equal(receipt.job.role,'member');assert.equal(f.job.submitted_role,'member');
});

test('invalid trusted execution snapshot is a safe configuration error before database IO',async()=>{
 const f=fixture();await assert.rejects(make(f).acceptRetry({...input(),knowledge:{...knowledge,configDigest:'bad'}}),
  {code:'KNOWLEDGE_CONFIG_INVALID'});assert.equal(f.calls.length,0);
});

test('current model policy tightened while waiting for config lock rejects before source or child writes',async()=>{
 for(const policy of ['RAG_ALLOWED_LLM_MODELS','RAG_ALLOWED_EMBEDDING_MODELS']){
  const env={RAG_ACCESS_MODE:'oidc'};
  const f=fixture({wrapErrors:true,onQuery(sql){if(sql.includes('rag_lock_knowledge_config'))env[policy]='approved-other';}});
  await assert.rejects(make(f,{env}).acceptRetry(input()),{code:'MODEL_NOT_ALLOWED',status:403});
  assert.ok(f.calls.some(c=>c.sql.includes('rag_lock_knowledge_config')));
  assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
  assert.equal(f.calls.at(-1).sql,'ROLLBACK');
 }
});

test('model policy changes after durable acceptance do not hide or mutate its historical receipt',async()=>{
 const env={RAG_ACCESS_MODE:'oidc'},f=fixture(),store=make(f,{env});
 const first=await store.acceptRetry(input());f.calls.length=0;
 env.RAG_ALLOWED_LLM_MODELS='approved-other';env.RAG_ALLOWED_EMBEDDING_MODELS='approved-other';
 assert.deepEqual((await store.acceptRetry(input())).job,first.job);
 assert.deepEqual((await store.getRetry(input())).job,first.job);
 assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')));
});

const eligibilityInput=()=>({...scope,parentRequestId,actorId:'actor-a',accessMode:'oidc',role:'member'});
const activeKnowledge={...knowledge,source:'active',revision:'1',headVersion:'1'};
function eligibilityFixture(options={}){
 const revision={tenant_id:scope.tenantId,corpus_id:scope.corpusId,revision:'1',config_json:config,
  config_digest:knowledge.configDigest,index_fingerprint:knowledge.indexFingerprint,actor_id:'actor-a',source:'manual',created_at:'2026-11-30T00:00:00Z'};
 return fixture({...options,parent:{knowledge_json:activeKnowledge,...options.parent},
  configRows:options.configRows??[{version:'1',active_revision:'1',draft_revision:null,active:revision,draft:null}]});
}
const eligibilityEnv=()=>({RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true'});
const eligibilityStore=(f,env=eligibilityEnv())=>make(f,{env});
test('eligibility reads current authorization under config/parent locks and never copies or mutates source',async()=>{
 const f=eligibilityFixture(),before=structuredClone(f.original);
 assert.deepEqual(await eligibilityStore(f).getEligibility(eligibilityInput()),{
  success:true,parentRequestId,backendVerified:false,eligibility:{allowed:true,reason:'AVAILABLE'},
 });
 assert.deepEqual(f.original,before);assert.equal(f.job,undefined);assert.equal(f.link,undefined);
 const configIndex=f.calls.findIndex(c=>c.sql.includes('rag_lock_knowledge_config'));
 const parentIndex=f.calls.findIndex(c=>c.sql.includes('for update of j'));
 const authIndex=f.calls.findIndex(c=>c.sql.includes('rag_lock_ingestion_authorization'));
 assert.ok(configIndex<parentIndex&&parentIndex<authIndex);
 assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')&&!c.sql.startsWith('update')&&!c.sql.startsWith('delete')&&!c.sql.includes('c.data')));
 assert.ok(f.calls.some(c=>c.sql.includes('idle_in_transaction_session_timeout')&&c.values.includes('20000')));
});
test('eligibility rejects invalid input before IO and hides absent/foreign parents before link inspection',async()=>{
 const empty=eligibilityFixture();
 for(const patch of [{parentRequestId:'invalid'},{actorId:''},{tenantId:'../bad'},{role:'viewer'}])await assert.rejects(eligibilityStore(empty).getEligibility({...eligibilityInput(),...patch}),{code:'INGESTION_RETRY_INVALID'});
 assert.equal(empty.calls.length,0);
 for(const options of [{missingParent:true},{parent:{actor_id:'foreign'}},{parent:{access_mode:'single-tenant-token'}}]){
  const f=eligibilityFixture(options);await assert.rejects(eligibilityStore(f).getEligibility(eligibilityInput()),{code:'INGESTION_RETRY_NOT_FOUND'});
  assert.ok(f.calls.every(c=>!c.sql.includes('ingestion_manual_retries')));
 }
 const denied=eligibilityFixture({authorized:false,wrapErrors:true});
 await assert.rejects(eligibilityStore(denied).getEligibility(eligibilityInput()),{code:'RAG_CAPABILITY_FORBIDDEN',status:403});
});
test('eligibility exposes fixed admission reasons without reading raw source',async()=>{
 const cases=[
  [{parent:{status:'queued'}},'NOT_FAILED'],[{parent:{status:'running'}},'NOT_FAILED'],[{parent:{status:'prepared'}},'NOT_FAILED'],
  [{parent:{status:'cancelled'}},'NOT_FAILED'],[{parent:{lease_token:parentId}},'NOT_ELIGIBLE'],[{blocked:true},'NOT_ELIGIBLE'],
  [{stats:{chunk_count:'0',byte_size:'0',first_index:null,last_index:null}},'SOURCE_UNAVAILABLE'],
  [{parent:{source_sha256:null}},'SOURCE_UNAVAILABLE'],[{parentLink:{root_request_id:parentId,depth:3}},'LIMIT_REACHED'],
  [{configRows:[]},'CONFIGURATION_CHANGED'],
 ];
 for(const [options,reason]of cases){const f=eligibilityFixture(options),result=await eligibilityStore(f).getEligibility(eligibilityInput());
  assert.deepEqual(result.eligibility,{allowed:false,reason});assert.equal(result.child,undefined);
  assert.ok(f.calls.every(c=>!c.sql.startsWith('insert')&&!c.sql.includes('c.data')));
 }
 const f=eligibilityFixture();assert.equal((await eligibilityStore(f,{RAG_ACCESS_MODE:'oidc'}).getEligibility(eligibilityInput())).eligibility.reason,'INTAKE_PAUSED');
});
test('eligibility recognizes the accepted child before paused intake, damaged parent retention or changed model policy',async()=>{
 const f=fixture(),store=make(f);const first=await store.acceptRetry(input());
 f.original.source_sha256=null;f.original.status='prepared';f.calls.length=0;
 const result=await eligibilityStore(f,{RAG_ACCESS_MODE:'oidc',RAG_ALLOWED_LLM_MODELS:'other'}).getEligibility(eligibilityInput());
 assert.deepEqual(result,{success:true,parentRequestId,backendVerified:false,eligibility:{allowed:false,reason:'ALREADY_RETRIED'},
  child:{retryRequestId,rootRequestId:parentRequestId,depth:1,ingestionState:'queued',createdAt:first.job.createdAt}});
 assert.ok(f.calls.every(c=>!c.sql.includes('knowledge_base_config_heads')&&!c.sql.includes('ingestion_upload_chunks')&&!c.sql.startsWith('insert')));
});
test('eligibility maps current model policy to a fixed reason while real configuration/blocker failures remain unavailable',async()=>{
 for(const name of ['RAG_ALLOWED_LLM_MODELS','RAG_ALLOWED_EMBEDDING_MODELS']){
  const env=eligibilityEnv(),f=eligibilityFixture({onQuery(sql){if(sql.includes('rag_lock_knowledge_config'))env[name]='other';}});
  assert.deepEqual((await eligibilityStore(f,env).getEligibility(eligibilityInput())).eligibility,{allowed:false,reason:'MODEL_NOT_ALLOWED'});
 }
 for(const options of [{blocked:'false'},{configRows:[{version:'bad',active:null,draft:null}]}]){
  const f=eligibilityFixture(options);await assert.rejects(eligibilityStore(f).getEligibility(eligibilityInput()),error=>error.status===503);
 }
});
