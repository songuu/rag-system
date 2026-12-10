import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
const {createIndexGenerationPlan,buildIndexGenerationFilters}=await import('./index-generation.ts');
const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const namespace=()=> 't08a_'+randomBytes(8).toString('hex');
function fixture(count=16,shardCount=8){return {namespace:namespace(),scope:{tenantId:'synthetic-tenant',corpusId:'synthetic-corpus'},generation:'1',
  embedding:{model:'synthetic-embedding',revision:hash('embedding'),dimension:768,indexSchema:'milvus-publication/v1'},shardCount,
  documents:Array.from({length:count},(_,i)=>({documentId:'doc-'+String(i).padStart(4,'0'),documentVersion:hash('doc-'+i),manifestDigest:hash('manifest-'+i),chunkCount:100}))};}
const invalid=e=>e?.code==='INDEX_GENERATION_INVALID';
const conflict=e=>e?.code==='INDEX_GENERATION_CONFLICT';
const queryScope=input=>({...input.scope,allowedTrustLevels:['external','reviewed']});
const tombstoneValues=f=>Object.entries(f.milvus.exprValues).filter(([key])=>/^withdrawnDocument\d+$/.test(key)).map(([,value])=>value);

test('1000 documents and 100000 chunks produce deterministic bounded resources without a chunk whitelist',()=>{
  for(const shardCount of [1,8]){
    const input=fixture(1000,shardCount),plan=createIndexGenerationPlan(input);
    assert.equal(plan.productionCapable,false);assert.equal(plan.documentCount,1000);assert.equal(plan.totalChunks,100000);
    assert.equal(plan.resources.length,shardCount);assert.equal(plan.resources.reduce((n,r)=>n+r.chunkCount,0),100000);
    assert.deepEqual(plan.documents.map(d=>d.documentId),input.documents.map(d=>d.documentId));
    assert.equal(new Set(plan.resources.flatMap(r=>r.documentIds)).size,1000);
    assert.deepEqual(createIndexGenerationPlan({...input,documents:[...input.documents].reverse()}),plan);
    for(const r of plan.resources){assert.match(r.collectionName,/^codex_t08a_[a-f0-9]{16}_s[0-7]_g1$/);assert.match(r.indexName,/^codex-layout-t08a-[a-f0-9]{16}-s[0-7]-g1$/);assert.equal(r.reused,false);assert.match(r.documentDigest,/^sha256:[a-f0-9]{64}$/);}
    const filters=buildIndexGenerationFilters(plan,queryScope(input),[]);
    assert.equal(filters.length,shardCount);assert.doesNotMatch(JSON.stringify(filters),/chunkIds|chunk_id|doc-0000/);
    assert.ok(Buffer.byteLength(JSON.stringify(filters))<16000);
  }
});

test('plans are deeply frozen detached snapshots and immutable generation identities are idempotent',()=>{
  const input=fixture(),plan=createIndexGenerationPlan(input),digest=plan.planDigest;
  input.documents[0].chunkCount=1;input.scope.tenantId='changed';input.embedding.dimension=1;
  assert.equal(plan.totalChunks,1600);assert.equal(plan.scope.tenantId,'synthetic-tenant');assert.equal(plan.embedding.dimension,768);
  assert.throws(()=>{plan.documents[0].chunkCount=1;},TypeError);assert.throws(()=>plan.resources[0].documentIds.push('injected'),TypeError);
  assert.throws(()=>{plan.scope.corpusId='other';},TypeError);assert.equal(plan.planDigest,digest);
  const changed={...fixture(),namespace:plan.namespace};changed.documents[0].manifestDigest=hash('changed');assert.throws(()=>createIndexGenerationPlan(changed),conflict);
});

test('a single document update rebuilds one bounded shard and preserves every reused resource generation',()=>{
  for(const shardCount of [1,8]){
    const input=fixture(1000,shardCount),first=createIndexGenerationPlan(input),documents=structuredClone(input.documents);
    documents[0].documentVersion=hash('updated-doc');
    const next=createIndexGenerationPlan({...input,generation:'2',documents,previous:first});
    const rebuilt=next.resources.filter(r=>!r.reused);assert.equal(rebuilt.length,1);
    assert.equal(rebuilt[0].generation,'2');assert.ok(rebuilt[0].documentIds.includes(documents[0].documentId));
    assert.equal(next.resources.filter(r=>r.reused).length,shardCount-1);
    for(const resource of next.resources.filter(r=>r.reused)){
      const old=first.resources.find(r=>r.shardId===resource.shardId);assert.equal(resource.collectionName,old.collectionName);assert.equal(resource.indexName,old.indexName);assert.equal(resource.generation,'1');
    }
    assert.ok(shardCount===1?rebuilt[0].chunkCount===100000:rebuilt[0].chunkCount<20000);
    const filters=buildIndexGenerationFilters(next,queryScope(input),[]);
    for(const f of filters)assert.ok(f.milvus.filter.includes('publication_generation == '+f.generation));
    assert.notEqual(next.planDigest,first.planDigest);
  }
});

test('chunk counts and document additions/removals invalidate only the affected shard contents',()=>{
  const input=fixture(1000),first=createIndexGenerationPlan(input),documents=structuredClone(input.documents);documents[0].chunkCount--;
  const second=createIndexGenerationPlan({...input,generation:'2',documents,previous:first});assert.equal(second.resources.filter(r=>!r.reused).length,1);
  const third=createIndexGenerationPlan({...input,generation:'3',documents:documents.slice(1),previous:second});assert.equal(third.totalChunks,99900);assert.equal(third.resources.filter(r=>!r.reused).length,1);
  const fourth=createIndexGenerationPlan({...input,generation:'4',documents,previous:third});assert.equal(fourth.resources.filter(r=>!r.reused).length,1);
});

test('an identical later snapshot reuses all physical resources without changing their pins',()=>{
  const input=fixture(),first=createIndexGenerationPlan(input),next=createIndexGenerationPlan({...input,generation:'2',previous:first});
  assert.ok(next.resources.every(r=>r.reused&&r.generation==='1'));assert.notEqual(next.planDigest,first.planDigest);
});

test('empty shards are omitted and resources never acquire a mutable alias',()=>{
  const input=fixture(1),plan=createIndexGenerationPlan(input);assert.equal(plan.resources.length,1);
  assert.equal(plan.resources[0].chunkCount,100);assert.equal(plan.resources[0].documentIds[0],input.documents[0].documentId);
  assert.doesNotMatch(JSON.stringify(plan),/alias|activeHead|writeable/);
});

test('forged previous plans, scope changes, embedding changes and generation reuse fail closed',()=>{
  const input=fixture(),first=createIndexGenerationPlan(input);
  for(const change of [
    {previous:structuredClone(first)}, {scope:{...input.scope,tenantId:'other'}}, {scope:{...input.scope,corpusId:'other'}},
    {shardCount:1}, {embedding:{...input.embedding,dimension:384}}, {embedding:{...input.embedding,revision:hash('next')}},
    {embedding:{...input.embedding,indexSchema:'next/v2'}}, {embedding:{...input.embedding,model:'other'}}, {namespace:namespace()},
  ])assert.throws(()=>createIndexGenerationPlan({...input,generation:'2',previous:first,...change}),invalid);
  for(const generation of ['0','01','1','-1','1.1','9007199254740992','9223372036854775807',1])assert.throws(()=>createIndexGenerationPlan({...input,generation,previous:first}),invalid);
});

test('namespace ownership is bound to scope, embedding and layout even without a previous plan',()=>{
  for(const change of [i=>{i.scope.tenantId='other';},i=>{i.embedding.dimension=384;},i=>{i.shardCount=1;}]){
    const input=fixture(),first=createIndexGenerationPlan(input),changed=structuredClone(input);change(changed);changed.generation='2';
    assert.throws(()=>createIndexGenerationPlan(changed),conflict);assert.equal(first.productionCapable,false);
  }
});

test('0 and 10 percent tombstone filters retain scope, trust and the resource generation in both backends',()=>{
  const input=fixture(1000),first=createIndexGenerationPlan(input),nextDocs=structuredClone(input.documents);nextDocs[0].documentVersion=hash('next');
  const next=createIndexGenerationPlan({...input,generation:'2',documents:nextDocs,previous:first});
  for(const plan of [first,next]){
    const withdrawn=input.documents.slice(0,100).map(d=>d.documentId),filters=buildIndexGenerationFilters(plan,queryScope(input),withdrawn);
    const filtered=filters.flatMap(f=>tombstoneValues(f));assert.deepEqual([...filtered].sort(),withdrawn);
    for(const f of filters){
      assert.equal(f.milvus.exprValues.tenantId,input.scope.tenantId);assert.equal(f.milvus.exprValues.corpusId,input.scope.corpusId);assert.deepEqual(f.milvus.exprValues.allowedTrustLevels,['external','reviewed']);
      assert.deepEqual(f.elasticsearchQuery.bool.filter,[{term:{tenant_id:input.scope.tenantId}},{term:{corpus_id:input.scope.corpusId}},{terms:{trust_level:['external','reviewed']}},{term:{publication_generation:f.generation}}]);
      if(tombstoneValues(f).length){for(const [index] of tombstoneValues(f).entries())assert.ok(f.milvus.filter.includes(`document_id != {withdrawnDocument${index}}`));assert.deepEqual(f.elasticsearchQuery.bool.must_not,[{terms:{document_id:tombstoneValues(f)}}]);}
      assert.ok(Object.isFrozen(f.milvus.exprValues));assert.ok(Object.isFrozen(f.elasticsearchQuery.bool.filter));
    }
  }
});

test('current tombstones continue filtering an old plan and unknown documents do not create allowlists',()=>{
  const input=fixture(),plan=createIndexGenerationPlan(input),withdrawn=[input.documents[0].documentId,'unknown','unknown'];
  const first=buildIndexGenerationFilters(plan,queryScope(input),withdrawn),second=buildIndexGenerationFilters(plan,queryScope(input),[]);
  assert.equal(first.flatMap(f=>tombstoneValues(f)).length,1);
  assert.ok(second.every(f=>tombstoneValues(f).length===0));
  assert.ok(second.every(f=>!f.milvus.filter.includes('document_id')));
});

test('query scopes cannot replace plan scope or accept empty and unknown trust policies',()=>{
  const input=fixture(),plan=createIndexGenerationPlan(input);
  for(const scope of [{...queryScope(input),tenantId:'other'},{...queryScope(input),corpusId:'other'},
    {...queryScope(input),allowedTrustLevels:[]},{...queryScope(input),allowedTrustLevels:['admin']},{...queryScope(input),tenantId:'tenant\u0000'}])assert.throws(()=>buildIndexGenerationFilters(plan,scope,[]),invalid);
  assert.throws(()=>buildIndexGenerationFilters(structuredClone(plan),queryScope(input),[]),invalid);
  assert.throws(()=>buildIndexGenerationFilters(plan,queryScope(input),['bad\u0000']),invalid);
  assert.throws(()=>buildIndexGenerationFilters(plan,queryScope(input),Array(1001).fill('doc')),invalid);
});

test('scope and document text is bound as template values rather than filter program text',()=>{
  const input=fixture(1);input.scope.tenantId='tenant" || true';input.documents[0].documentId='doc" || true';
  const plan=createIndexGenerationPlan(input),[filter]=buildIndexGenerationFilters(plan,queryScope(input),[input.documents[0].documentId]);
  assert.doesNotMatch(filter.milvus.filter,/true|tenant"|doc"/);assert.equal(filter.milvus.exprValues.withdrawnDocument0,input.documents[0].documentId);
});

test('strict namespaces, manifests, budgets and identities reject malformed caller data',()=>{
  for(const mutate of [
    i=>{i.namespace='rag-publication-business';},i=>{i.namespace='t08a_'+ 'a'.repeat(17);},i=>{i.namespace='t08a_'+ 'A'.repeat(16);},
    i=>{i.shardCount=2;},i=>{i.generation='01';},i=>{i.productionCapable=true;},i=>{i.scope.actorId='injected';},
    i=>{i.embedding.apiKey='secret';},i=>{i.embedding.dimension=0;},i=>{i.embedding.dimension=65537;},i=>{i.embedding.revision='latest';},
    i=>{i.documents=[];},i=>{i.documents=Array.from({length:1001},(_,n)=>({...i.documents[0],documentId:'d'+n}));},
    i=>{i.documents[0].chunkCount=NaN;},i=>{i.documents[0].chunkCount=0;},i=>{i.documents[0].chunkCount=100001;},
    i=>{i.documents[0].documentVersion='mutable';},i=>{delete i.documents[0].manifestDigest;},i=>{i.documents[0].manifestDigest='mutable';},i=>{i.documents[0].extra='wrong';},i=>{i.documents[0].documentId='bad\n';},
    i=>{i.documents.push({...i.documents[0]});},i=>{i.documents[0].documentId='x'.repeat(257);},
  ]){const input=fixture();mutate(input);assert.throws(()=>createIndexGenerationPlan(input),invalid,mutate.toString());}
  const tooMany=fixture(1000);tooMany.documents[0].chunkCount=101;assert.throws(()=>createIndexGenerationPlan(tooMany),invalid);
});

test('accessors, proxy objects and sparse manifests never execute caller-controlled getters',()=>{
  const input=fixture();let accessed=0;Object.defineProperty(input.documents[0],'chunkCount',{get(){accessed++;return 100;},enumerable:true});
  assert.throws(()=>createIndexGenerationPlan(input),invalid);assert.equal(accessed,0);
  const other=fixture();other.documents=new Array(2);assert.throws(()=>createIndexGenerationPlan(other),invalid);
  const proxied=fixture();proxied.scope=new Proxy(proxied.scope,{get(){accessed++;return 'injected';}});assert.throws(()=>createIndexGenerationPlan(proxied),invalid);assert.equal(accessed,0);
});


test('changed prepared manifest rebuilds a shard even when original version and chunk count are unchanged',()=>{
  const input=fixture(1000),first=createIndexGenerationPlan(input),documents=structuredClone(input.documents);
  documents[0].manifestDigest=hash('different-cleaning-recipe-with-same-count');
  const next=createIndexGenerationPlan({...input,generation:'2',documents,previous:first});
  assert.equal(next.resources.filter(r=>!r.reused).length,1);assert.ok(next.resources.find(r=>!r.reused).documentIds.includes(documents[0].documentId));
  assert.equal(next.documents[0].documentVersion,first.documents[0].documentVersion);assert.equal(next.documents[0].chunkCount,first.documents[0].chunkCount);
  assert.notEqual(next.planDigest,first.planDigest);
});


test('tombstone exclusions use bound inequalities for the supported Milvus 2.5 runtime',()=>{
 const input=fixture(2,1),plan=createIndexGenerationPlan(input),ids=input.documents.map(d=>d.documentId);
 const [filter]=buildIndexGenerationFilters(plan,queryScope(input),ids);
 assert.doesNotMatch(filter.milvus.filter,/not \(document_id in/);
 assert.match(filter.milvus.filter,/document_id != \{withdrawnDocument0\}.*document_id != \{withdrawnDocument1\}/);
 assert.equal(filter.milvus.exprValues.withdrawnDocument0,ids[0]);assert.equal(filter.milvus.exprValues.withdrawnDocument1,ids[1]);
});
