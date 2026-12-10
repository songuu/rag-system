import test from 'node:test';import assert from 'node:assert/strict';import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {PostgresCorpusBuildStore}=await import('./corpus-build-store.ts');const f=await import('./test-fixtures/corpus-build-client-fixture.mjs');
const shard=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
function setup(value=f.receipt()){const calls=[],policies=[],resolutions=[];const client={async query(sql,args){calls.push({sql,args});if(value instanceof Error)throw value;return {rows:[{result:typeof value==='function'?value(sql,args):value}]};}};const deps={env:{},async resolveKnowledge(scope){resolutions.push(scope);return f.knowledge();},assertModelPolicy(config){policies.push(config);}};return{calls,policies,resolutions,deps,client,store:new PostgresCorpusBuildStore(client,deps)};}
const base=()=>({scope:{...f.scope},requestId:f.requestId});
test('request is one atomic private SQL operation with a freshly resolved active configuration',async()=>{const s=setup();assert.deepEqual(await s.store.request(base()),f.receipt());assert.match(s.calls[0].sql,/rag_request_corpus_build/);assert.equal(s.calls[0].args.length,4);assert.equal(JSON.parse(s.calls[0].args[3]).source,'active');assert.equal(s.policies.length,1);assert.equal(s.resolutions.length,1);});
test('claim and renew recheck current policy/config on every operation without caching',async()=>{const s=setup(f.leased());await s.store.claim({...base(),expectedFence:'0',leaseSeconds:30});await s.store.renew({...base(),token:f.token,fence:'1',leaseSeconds:30});assert.equal(s.resolutions.length,2);assert.equal(s.policies.length,2);s.deps.assertModelPolicy=()=>{throw new Error('private policy detail');};await assert.rejects(s.store.renew({...base(),token:f.token,fence:'1',leaseSeconds:30}),e=>e.status===403&&!e.message.includes('private policy'));assert.equal(s.calls.length,2);});
test('read/member reconciliation and emergency abandon do not require model admission',async()=>{const s=setup(sql=>sql.includes('members')?{items:f.members(),nextAfter:null}:sql.includes('abandon')?f.receipt({state:'abandoned',fence:'1'}):f.receipt());s.deps.resolveKnowledge=()=>{throw new Error('model unavailable');};assert.deepEqual(await s.store.read(base()),f.receipt());assert.equal((await s.store.readMembers(base())).items.length,1);assert.equal((await s.store.abandon({...base(),token:f.token,fence:'1'})).state,'abandoned');assert.equal(s.policies.length,0);assert.equal(await setup(null).store.read(base()),undefined);});
test('invalid input is rejected before SQL or configuration reads',async()=>{const s=setup();for(const patch of [{requestId:'bad'},{scope:{tenantId:'bad tenant',corpusId:'c'}}])await assert.rejects(s.store.request({...base(),...patch}),e=>e.status===400);for(const patch of [{expectedFence:'01'},{leaseSeconds:0},{leaseSeconds:301}])await assert.rejects(s.store.claim({...base(),expectedFence:'0',leaseSeconds:30,...patch}),e=>e.status===400);await assert.rejects(s.store.renew({...base(),token:'bad',fence:'1',leaseSeconds:30}),e=>e.status===400);assert.equal(s.calls.length,0);assert.equal(s.resolutions.length,0);});
test('known SQL failures retain domain semantics; unknown mutation failures preserve only the request identity',async()=>{for(const [code,status] of [['22023',400],['P0002',404],['P0001',409],['P0038',409],['P0039',409],['54000',422],['42501',403]]){const e=Object.assign(new Error('secret '+f.token),{code});await assert.rejects(setup(e).store.request(base()),error=>error.status===status&&!JSON.stringify(error).includes(f.token)&&!error.message.includes(f.token));}const s=setup(new Error('token='+f.token));await assert.rejects(s.store.renew({...base(),token:f.token,fence:'1',leaseSeconds:30}),error=>error.code==='CORPUS_BUILD_UNKNOWN'&&error.status===503&&error.requestId===f.requestId&&!JSON.stringify(error).includes(f.token)&&!String(error.stack).includes(f.token)&&error.cause===undefined);assert.equal(s.calls.length,1);});
test('legacy or unresolved embedding configuration fails before dispatch and receipts must match current configuration',async()=>{const s=setup();s.deps.resolveKnowledge=async()=>({...f.knowledge(),source:'legacy',revision:null});await assert.rejects(s.store.request(base()),e=>e.status===409);assert.equal(s.calls.length,0);const mismatched=setup(f.leased());mismatched.deps.resolveKnowledge=async()=>({...f.knowledge(),headVersion:'2'});await assert.rejects(mismatched.store.claim({...base(),expectedFence:'0',leaseSeconds:30}),e=>e.status===503);});
test('caller identity is copied before an asynchronous resolver can mutate inputs',async()=>{const s=setup(),input=base();s.deps.resolveKnowledge=async()=>{input.requestId='99999999-9999-4999-8999-999999999999';input.scope.tenantId='foreign';return f.knowledge();};await s.store.request(input);assert.equal(s.calls[0].args[0],f.requestId);assert.equal(s.calls[0].args[1],f.scope.tenantId);});

test('five-character transport codes remain indeterminate and recovery reads the original request',async()=>{
  for(const code of ['EPIPE','EPERM','ECONNRESET']){
    let committed=false;
    const s=setup(()=>{committed=true;throw Object.assign(new Error(`private token=${f.token}`),{code});});
    await assert.rejects(s.store.request(base()),error=>error.code==='CORPUS_BUILD_UNKNOWN'&&error.requestId===f.requestId&&error.cause===undefined);
    assert.equal(committed,true);
    assert.equal(s.calls.length,1);
    const reader=setup(f.receipt());
    assert.deepEqual(await reader.store.read(base()),f.receipt());
    assert.equal(reader.calls[0].args[0],s.calls[0].args[0]);
    assert.equal(reader.resolutions.length,0);
  }
});

test('active configuration identity and model admission are checked before every mutation dispatch',async()=>{
  const invalidKnowledge=[
    k=>({...k,scope:{...k.scope,corpusId:'foreign'}}),
    k=>({...k,headVersion:'01'}),k=>({...k,revision:'2'}),
    k=>({...k,configDigest:f.sha('f')}),k=>({...k,indexFingerprint:f.sha('f')}),
    k=>({...k,config:{...k.config,embedding:{...k.config.embedding,revision:null}}}),
    k=>({...k,config:{...k.config,embedding:{...k.config.embedding,dimension:1536}}}),
  ];
  for(const change of invalidKnowledge){
    const s=setup();s.deps.resolveKnowledge=async()=>change(f.knowledge());
    await assert.rejects(s.store.request(base()),error=>error.code==='CORPUS_BUILD_CONFIG_CHANGED');
    assert.equal(s.calls.length,0);assert.equal(s.policies.length,0);
  }
  for(const invoke of [store=>store.request(base()),store=>store.claim({...base(),expectedFence:'0',leaseSeconds:30}),
    store=>store.renew({...base(),token:f.token,fence:'1',leaseSeconds:30})]){
    const s=setup();s.deps.assertModelPolicy=()=>{throw new Error(`secret ${f.token}`);};
    await assert.rejects(invoke(s.store),error=>error.code==='CORPUS_BUILD_FORBIDDEN'&&error.requestId===f.requestId&&error.cause===undefined);
    assert.equal(s.calls.length,0);
  }
});

test('read errors are sanitized and cannot look like a successful empty scoped result',async()=>{
  const transport=setup(Object.assign(new Error(`secret ${f.token}`),{code:'EPIPE'}));
  await assert.rejects(transport.store.read(base()),error=>error.code==='CORPUS_BUILD_UNAVAILABLE'&&!JSON.stringify(error).includes(f.token));
  for(const result of [{},[],{...f.receipt(),token:f.token}]){
    await assert.rejects(setup(result).store.read(base()),error=>error.code==='CORPUS_BUILD_UNAVAILABLE');
  }
  for(const rows of [[],[{}],[{result:f.receipt()},{result:f.receipt()}]]){
    const store=new PostgresCorpusBuildStore({async query(){return {rows};}});
    await assert.rejects(store.read(base()),error=>error.code==='CORPUS_BUILD_UNAVAILABLE');
  }
  const s=setup({items:[],nextAfter:null});
  const page=await s.store.readMembers({...base(),afterDocumentId:'doc-1',limit:200});
  assert.deepEqual(page,{items:[],nextAfter:null});
  assert.deepEqual(s.calls[0].args,[f.requestId,f.scope.tenantId,f.scope.corpusId,'doc-1',200]);
  await assert.rejects(setup(Object.assign(new Error('missing scoped build'),{code:'P0002'})).store.readMembers(base()),error=>error.code==='CORPUS_BUILD_NOT_FOUND');
});

test('invalid fences, page limits and tokens never reach authority or policy',async()=>{
  const s=setup();
  for(const value of ['0','01','-1','1e2',1,'9223372036854775808']){
    await assert.rejects(s.store.renew({...base(),token:f.token,fence:value,leaseSeconds:30}),error=>error.code==='CORPUS_BUILD_INVALID');
  }
  await assert.rejects(s.store.claim({...base(),expectedFence:'9223372036854775807',leaseSeconds:30}),error=>error.code==='CORPUS_BUILD_CONFLICT');
  for(const limit of [0,201,1.1,Infinity,'50']){
    await assert.rejects(s.store.readMembers({...base(),limit}),error=>error.code==='CORPUS_BUILD_INVALID');
  }
  for(const afterDocumentId of ['', ' doc-1','doc\u0000-1','\ud800','x'.repeat(257)]){
    await assert.rejects(s.store.readMembers({...base(),afterDocumentId}),error=>error.code==='CORPUS_BUILD_INVALID');
  }
  await assert.rejects(s.store.abandon({...base(),token:'private invalid token',fence:'1'}),error=>error.code==='CORPUS_BUILD_INVALID'&&!error.message.includes('private'));
  assert.equal(s.calls.length,0);assert.equal(s.resolutions.length,0);assert.equal(s.policies.length,0);
});

test('claim, renewal and abandon receipts must bind the exact private lease operation',async()=>{
  const otherToken='44444444-4444-4444-8444-444444444444';
  const claim=setup(f.leased({fence:'2'}));
  await assert.rejects(claim.store.claim({...base(),expectedFence:'0',leaseSeconds:30}),error=>error.code==='CORPUS_BUILD_UNKNOWN');
  const renewal=setup({...f.leased(),lease:{...f.leased().lease,token:otherToken}});
  await assert.rejects(renewal.store.renew({...base(),token:f.token,fence:'1',leaseSeconds:30}),error=>error.code==='CORPUS_BUILD_UNKNOWN'&&!JSON.stringify(error).includes(otherToken));
  const abandon=setup(f.receipt());
  await assert.rejects(abandon.store.abandon({...base(),token:f.token,fence:'1'}),error=>error.code==='CORPUS_BUILD_UNKNOWN');
  const valid=setup(f.leased());
  await valid.store.renew({...base(),token:f.token.toUpperCase(),fence:'1',leaseSeconds:1});
  assert.deepEqual(valid.calls[0].args,[f.requestId,f.scope.tenantId,f.scope.corpusId,f.token,'1',1]);
});

test('configuration errors before dispatch remain separate from indeterminate mutation outcomes',async()=>{
  for(const [status,expected] of [[400,'CORPUS_BUILD_CONFIG_CHANGED'],[409,'CORPUS_BUILD_CONFIG_CHANGED'],
    [422,'CORPUS_BUILD_CONFIG_CHANGED'],[503,'CORPUS_BUILD_UNAVAILABLE']]){
    const s=setup();s.deps.resolveKnowledge=async()=>{throw Object.assign(new Error(`private ${f.token}`),{status});};
    await assert.rejects(s.store.request(base()),error=>error.code===expected&&error.requestId===f.requestId&&!JSON.stringify(error).includes(f.token));
    assert.equal(s.calls.length,0);
  }
});

test('unknown prototype property error codes preserve closed errors and request identity',async()=>{
  for(const code of ['constructor','__proto__','toString']){
    for(const [operation,expected] of [
      [store=>store.read(base()),'CORPUS_BUILD_UNAVAILABLE'],
      [store=>store.request(base()),'CORPUS_BUILD_UNKNOWN'],
    ]){
      const s=setup(Object.assign(new Error(`private ${f.token}`),{code}));
      await assert.rejects(operation(s.store),error=>error.code===expected&&error.status===503
        &&error.requestId===f.requestId&&!JSON.stringify(error).includes(f.token));
    }
  }
});

test('prepare shard intents rechecks model/config and keeps one exact scoped lease identity',async()=>{
  const s=setup(shard.plan()),input={...base(),token:f.token.toUpperCase(),fence:'1'};
  assert.deepEqual(await s.store.prepareShardIntents(input),shard.plan());
  assert.deepEqual(await s.store.prepareShardIntents(input),shard.plan());
  assert.equal(s.resolutions.length,2);assert.equal(s.policies.length,2);
  assert.match(s.calls[0].sql,/rag_prepare_corpus_shard_intents\(\$1::uuid,\$2,\$3,\$4::uuid,\$5::bigint\)/);
  assert.deepEqual(s.calls[0].args,[f.requestId,f.scope.tenantId,f.scope.corpusId,f.token,'1']);
  s.deps.assertModelPolicy=()=>{throw new Error(`secret ${f.token}`);};
  await assert.rejects(s.store.prepareShardIntents(input),error=>error.code==='CORPUS_BUILD_FORBIDDEN'&&!JSON.stringify(error).includes(f.token));
  assert.equal(s.calls.length,2);
});

test('historical shard reads are model-independent, token-free and preserve absent scoped plans',async()=>{
  const s=setup(shard.plan());s.deps.resolveKnowledge=()=>{throw new Error('model disabled');};
  const result=await s.store.readShardIntents({...base(),fence:'1'});
  assert.deepEqual(result,shard.plan());assert.equal(JSON.stringify(result).includes(f.token),false);
  assert.match(s.calls[0].sql,/rag_read_corpus_shard_intents/);
  assert.deepEqual(s.calls[0].args,[f.requestId,f.scope.tenantId,f.scope.corpusId,'1']);
  assert.equal(s.resolutions.length,0);assert.equal(s.policies.length,0);
  assert.equal(await setup(null).store.readShardIntents({...base(),fence:'1'}),undefined);
});

test('shard prepare rejects invalid leases and copies inputs before asynchronous config resolution',async()=>{
  const s=setup(shard.plan());
  for(const fence of ['0','01','-1',1,'9223372036854775808']){
    await assert.rejects(s.store.prepareShardIntents({...base(),token:f.token,fence}),error=>error.code==='CORPUS_BUILD_INVALID');
    await assert.rejects(s.store.readShardIntents({...base(),fence}),error=>error.code==='CORPUS_BUILD_INVALID');
  }
  await assert.rejects(s.store.prepareShardIntents({...base(),token:'private secret token',fence:'1'}),error=>error.status===400&&!error.message.includes('secret'));
  assert.equal(s.calls.length,0);assert.equal(s.resolutions.length,0);
  const input={...base(),token:f.token,fence:'1'};
  s.deps.resolveKnowledge=async()=>{input.fence='2';input.token=shard.id(99);input.scope.tenantId='foreign';return f.knowledge();};
  await s.store.prepareShardIntents(input);
  assert.deepEqual(s.calls[0].args,[f.requestId,f.scope.tenantId,f.scope.corpusId,f.token,'1']);
});

test('shard prepare binds fresh active configuration and rejects corrupt or foreign allocation receipts',async()=>{
  const legacy=setup(shard.plan());legacy.deps.resolveKnowledge=async()=>({...f.knowledge(),source:'legacy',revision:null});
  await assert.rejects(legacy.store.prepareShardIntents({...base(),token:f.token,fence:'1'}),error=>error.code==='CORPUS_BUILD_CONFIG_CHANGED');
  assert.equal(legacy.calls.length,0);
  for(const plan of [shard.plan({buildFence:'2'}),shard.plan({configHeadVersion:'2'}),shard.plan({requestId:shard.id(99)}),
    {...shard.plan(),token:f.token}]){
    await assert.rejects(setup(plan).store.prepareShardIntents({...base(),token:f.token,fence:'1'}),error=>error.code==='CORPUS_BUILD_UNKNOWN'&&error.requestId===f.requestId&&error.cause===undefined);
  }
  await assert.rejects(setup({...shard.plan(),token:f.token}).store.readShardIntents({...base(),fence:'1'}),error=>error.code==='CORPUS_BUILD_UNAVAILABLE'&&!JSON.stringify(error).includes(f.token));
});

test('unknown shard mutation acknowledgment reconciles the original request and build fence',async()=>{
  let committed=false;
  const writer=setup(()=>{committed=true;throw Object.assign(new Error(`private ${f.token}`),{code:'EPIPE'});});
  await assert.rejects(writer.store.prepareShardIntents({...base(),token:f.token,fence:'1'}),error=>error.code==='CORPUS_BUILD_UNKNOWN'
    &&error.requestId===f.requestId&&error.status===503&&!JSON.stringify(error).includes(f.token));
  assert.equal(committed,true);assert.equal(writer.calls.length,1);
  const reader=setup(shard.plan());
  assert.deepEqual(await reader.store.readShardIntents({...base(),fence:'1'}),shard.plan());
  assert.deepEqual(reader.calls[0].args,[...writer.calls[0].args.slice(0,3),writer.calls[0].args[4]]);
  for(const code of ['P0001','P0038','P0039']){
    await assert.rejects(setup(Object.assign(new Error(`private ${f.token}`),{code})).store.prepareShardIntents({...base(),token:f.token,fence:'1'}),error=>error.status===409&&!JSON.stringify(error).includes(f.token));
  }
});
