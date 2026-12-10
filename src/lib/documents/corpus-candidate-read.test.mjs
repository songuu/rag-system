import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-candidate-read.ts'),f=await import('./test-fixtures/corpus-candidate-client-fixture.mjs');
const root=await import('./corpus-root-publication.ts'),rf=await import('./test-fixtures/corpus-root-client-fixture.mjs');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const issued=g=>g.store.readView({scope:f.scope,actor:f.actor,trust:['external']});
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const frame=fields=>{const hash=createHash('sha256');for(const field of fields){const b=Buffer.from(field,'utf8'),n=Buffer.alloc(4);n.writeUInt32BE(b.length);hash.update(n).update(b);}return 'sha256:'+hash.digest('hex');};
function rehashView(view){view.root.resourceVectorDigest=root.computeCorpusRootResourceVectorDigest(view.root,view.root.shards);view.root.rootDigest=root.computeCorpusRootDigest(view.root);view.recipeDigest=p.computeCorpusCandidateRecipeDigest(view.root.rootDigest,view.recipeJson);view.tombstoneDigest=p.computeCorpusCandidateTombstoneDigest(view);view.viewDigest=p.computeCorpusCandidateViewDigest(view);return view;}
function interceptPage(g,mutate,{rehash=false}={}){const query=g.client.query.bind(g.client);g.client.query=async(sql,args)=>{const result=await query(sql,args);if(sql.includes('read_corpus_candidate_chunks')){const page=result.rows[0].result;mutate(page,args);if(rehash){for(const row of page.rows)row.projectionDigest=p.computeCorpusCandidateProjectionDigest(page.viewDigest,page.pinId,row);page.receiptDigest=p.computeCorpusCandidatePageDigest(page);}}return result;};}
test('canonical point read reproduces physical digest and emits only safe source evidence',async()=>{
  const g=f.candidateFixture(),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view});
  const [safe]=await g.store.readCandidates({pin,candidates:[g.hit]});
  assert.equal(safe.profile,'corpus-verified-candidate/v1');assert.equal(safe.content,g.row.content);assert.equal(safe.rowDigest,g.hit.rowDigest);
  assert.equal(g.store.isVerifiedCandidate(safe),true);assert.equal(g.store.isVerifiedCandidate({...safe}),false);
  assert.equal(Object.isFrozen(safe.filterMetadata.custom),true);
  assert.doesNotMatch(JSON.stringify(safe),/embedding|vector|memberJson|sourceJson|payloadJson|metadataJson|descriptorJson|NEVER_OUTPUT/);
  assert.deepEqual(JSON.parse(g.client.calls.at(-1).values[4]),[g.hit]);
});
test('issued views and opaque pins cannot be copied or shared between stores',async()=>{
  const g=f.candidateFixture(),view=await issued(g),other=new p.PostgresCorpusCandidateReaderStore(g.client);
  for(const copy of [structuredClone(view),{...view},p.parseCorpusCandidateViewData(view)])await assert.rejects(g.store.acquireReaderPin({scope:f.scope,view:copy}));
  await assert.rejects(other.acquireReaderPin({scope:f.scope,view}));
  const pin=await g.store.acquireReaderPin({scope:f.scope,view});await assert.rejects(other.readCandidates({pin,candidates:[g.hit]}));
  await assert.rejects(g.store.readReaderPin({pin:{...pin},requireCurrent:false}));assert.equal(JSON.stringify(pin),JSON.stringify({pinId:pin.pinId}));
});
test('complete work boundary pins first, tracks reads and checks freshness before release',async()=>{
  const g=f.candidateFixture(),view=await issued(g);
  assert.equal(await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async({track,readCandidates})=>{await track(async()=>g.events.push('provider'));return (await readCandidates([g.hit])).length;}),1);
  assert.deepEqual(g.events,['acquire','current','provider','candidates','current','settled']);
});
test('all six hashes preserve PG JSON text, C order and independent UTF8 length framing',()=>{
  const g=f.candidateFixture(),v=g.view,pinId=f.id(55),page=f.pageForCandidates(v,pinId,[g.hit],[g.sourceRow]),row=page.rows[0];
  assert.notEqual(v.recipeJson,canonicalJson(JSON.parse(v.recipeJson)));
  assert.equal(v.recipeDigest,frame(['corpus-candidate/recipe/v1',v.root.rootDigest,v.recipeJson]));
  assert.equal(v.tombstoneDigest,frame(['corpus-candidate/tombstones/v1',v.tenantId,v.corpusId,v.root.rootId,'0']));
  assert.equal(v.viewDigest,frame(['corpus-candidate/view/v1',v.tenantId,v.corpusId,f.actor.actorId,'oidc','member','null','1','external',v.headRevision,v.visibilityEpoch,v.aclFingerprint,v.root.rootDigest,v.root.resourceVectorDigest,v.recipeDigest,v.tombstoneDigest,'1']));
  const fields=[g.hit.provider,String(g.hit.shardId),g.hit.physicalGeneration,g.hit.documentId,g.hit.documentGeneration,String(g.hit.chunkIndex),g.hit.logicalChunkId,g.hit.rowDigest];
  assert.equal(page.requestDigest,frame(['corpus-candidate/request/v1',v.viewDigest,'1',...fields]));
  assert.equal(row.projectionDigest,frame(['corpus-candidate/projection/v1',v.viewDigest,pinId,'0',...fields,row.memberJson,row.sourceJson,row.sourceCreatedAt,row.payloadJson,row.sourceDescriptorDigest,row.logicalChunkId]));
  assert.equal(page.receiptDigest,frame(['corpus-candidate/page/v1',pinId,v.root.rootId,v.headRevision,v.visibilityEpoch,v.viewDigest,page.requestDigest,'1',row.projectionDigest]));
  assert.notEqual(p.computeCorpusCandidateProjectionDigest(v.viewDigest,pinId,{...row,payloadJson:canonicalJson(JSON.parse(row.payloadJson))}),row.projectionDigest);
  const view=structuredClone(v);view.root.documentCount=3;view.root.chunkCount=3;view.root.shards[0].rowCount=3;
  view.tombstones=['\ue000','\u{10000}'];view.allowedDocumentCount=1;rehashView(view);assert.deepEqual(p.parseCorpusCandidateViewData(view).tombstones,view.tombstones);
  view.tombstones.reverse();rehashView(view);assert.throws(()=>p.parseCorpusCandidateViewData(view));
});
test('view data rejects open shapes, wrong receipt digests, actor/trust drift and impossible counts',()=>{
  for(const mutate of [v=>v.extra=true,v=>v.profile='corpus-root-view/v1',v=>v.onlineActivationAllowed=true,v=>v.physicalDeletionAuthorized=true,
    v=>v.actor.accessMode='local-dev',v=>v.actor.role='root',v=>v.trust=['external','external'],v=>v.trust=['external','trusted'],v=>v.trust=['quarantined'],
    v=>v.headRevision='2',v=>v.visibilityEpoch='0',v=>v.allowedDocumentCount=0,v=>v.recipeDigest=f.sha('f'),v=>v.tombstoneDigest=f.sha('f'),v=>v.viewDigest=f.sha('f'),
    v=>v.recipeJson=f.pgJson({...JSON.parse(v.recipeJson),extra:true}),v=>v.recipeJson='{}',v=>v.tombstones=['same','same']]){
    const g=f.candidateFixture();mutate(g.view);assert.throws(()=>p.parseCorpusCandidateViewData(g.view),p.CorpusCandidateError);
  }
  const g=f.candidateFixture();g.view.tombstones=[g.hit.documentId];g.view.allowedDocumentCount=0;rehashView(g.view);assert.equal(p.parseCorpusCandidateViewData(g.view).allowedDocumentCount,0);
});
test('getters, proxies, hidden fields, symbols, sparse arrays and toJSON never run',async()=>{
  let calls=0;
  for(const mutate of [v=>Object.defineProperty(v,'recipeJson',{enumerable:true,get(){calls++;return '{}';}}),v=>v.root=new Proxy(v.root,{ownKeys(){calls++;return [];}}),
    v=>Object.defineProperty(v,'hidden',{value:1}),v=>v[Symbol('secret')]=1,v=>v.toJSON=()=>{calls++;return {};},v=>Object.setPrototypeOf(v,{bad:true}),
    v=>Object.defineProperty(v.actor,'actorId',{enumerable:true,get(){calls++;return f.id(10);}}),v=>{v.trust.length=2;}]){
    const g=f.candidateFixture();mutate(g.view);assert.throws(()=>p.parseCorpusCandidateViewData(g.view));
  }
  const g=f.candidateFixture(),view=await issued(g);
  await assert.rejects(g.store.acquireReaderPin(new Proxy({scope:f.scope,view},{ownKeys(){calls++;return [];}})));
  assert.throws(()=>p.parseCorpusCandidates(new Proxy([g.hit],{get(){calls++;return 1;}})));
  const hit={...g.hit};Object.defineProperty(hit,'rowDigest',{enumerable:true,get(){calls++;return f.sha('f');}});assert.throws(()=>p.parseCorpusCandidates([hit]));
  assert.equal(calls,0);
});
test('candidate requests validate the raw closed array and safe identities before any SQL',async()=>{
  const g=f.candidateFixture(),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view}),before=g.client.calls.length;
  for(const mutate of [h=>h.extra=true,h=>delete h.rowDigest,h=>h.provider='other',h=>h.shardId=(h.shardId+1)%8,h=>h.chunkIndex=-1,h=>h.chunkIndex=1000,h=>h.chunkIndex=0.5,
    h=>h.documentGeneration='01',h=>h.documentGeneration='9007199254740992',h=>h.physicalGeneration='bad',h=>h.documentId='中'.repeat(86),h=>h.documentId='\ud800',h=>h.rowDigest='bad',h=>h.logicalChunkId='bad']){
    const hit={...g.hit};mutate(hit);await assert.rejects(g.store.readCandidates({pin,candidates:[hit]}),p.CorpusCandidateError);
  }
  await assert.rejects(g.store.readCandidates({pin,candidates:[]}));
  await assert.rejects(g.store.readCandidates({pin,candidates:[g.hit,{...g.hit,provider:'elasticsearch'}]}));
  await assert.rejects(g.store.readCandidates({pin,candidates:Array(65).fill(g.hit)}),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
  assert.equal(g.client.calls.length,before);
  const sixtyFour=Array.from({length:64},(_,i)=>({...g.hit,logicalChunkId:'pub:'+i.toString(16).padStart(64,'0')}));assert.equal(p.parseCorpusCandidates(sixtyFour).length,64);
});
test('view and request parameters are copied before an asynchronous backend sees them',async()=>{
  const g=f.candidateFixture(),request={scope:{...f.scope},actor:{...f.actor},trust:['external']};const pending=g.store.readView(request);request.scope.tenantId='changed';request.actor.actorId=f.id(9);request.trust[0]='trusted';const view=await pending;
  const pin=await g.store.acquireReaderPin({scope:f.scope,view}),hit={...g.hit};const read=g.store.readCandidates({pin,candidates:[hit]});hit.rowDigest=f.sha('f');hit.documentId='changed';
  assert.equal((await read)[0].documentId,g.hit.documentId);assert.equal(view.tenantId,f.scope.tenantId);
});
test('reused shard reconstruction uses the root old physical generation and binds every hit field',async()=>{
  const g=f.candidateFixture();g.view.root.shards[0].reusedFromRootId=f.id(900);rehashView(g.view);
  const view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view});assert.equal((await g.store.readCandidates({pin,candidates:[g.hit]}))[0].rowDigest,g.row.rowDigest);
  await assert.rejects(g.store.readCandidates({pin,candidates:[{...g.hit,physicalGeneration:f.id(777)}]}),e=>e.code==='CORPUS_CANDIDATE_CONFLICT');
  assert.equal(g.client.calls.filter(call=>call.sql.includes('read_corpus_candidate_chunks')).length,1);
});
test('canonical mismatch, forged rowDigest and provider payload never acquire safe authority',async()=>{
  const cases=[page=>page.rows[0].candidate.rowDigest=f.sha('f'),page=>page.rows[0].ordinal=1,page=>page.rows[0].extra=true,page=>page.requestDigest=f.sha('f'),
    page=>page.rootId=f.id(9),page=>page.headRevision='2',page=>page.visibilityEpoch='2',page=>page.viewDigest=f.sha('e'),page=>page.rows[0].projectionDigest=f.sha('f'),
    page=>page.rows[0].logicalChunkId='pub:'+'f'.repeat(64),page=>{const row=page.rows[0],member=JSON.parse(row.memberJson);member.documentGeneration='2';row.memberJson=f.pgJson(member);},
    page=>{const row=page.rows[0],payload=JSON.parse(row.payloadJson);payload.content='provider forged body';row.payloadJson=f.pgJson(payload);},
    page=>{const row=page.rows[0],source=JSON.parse(row.sourceJson);source.originalName='forged.pdf';row.sourceJson=f.pgJson(source);}];
  for(let i=0;i<cases.length;i++){
    const g=f.candidateFixture(),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view});interceptPage(g,cases[i],{rehash:![6,7,8,9].includes(i)});
    await assert.rejects(g.store.readCandidates({pin,candidates:[g.hit]}),p.CorpusCandidateError);
  }
  const g=f.candidateFixture(),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view});await assert.rejects(g.store.readCandidates({pin,candidates:[{...g.hit,rowDigest:f.sha('f')}]}),e=>e.code==='CORPUS_CANDIDATE_INVALID');
});
test('default filters use the existing date and null versus missing canonical matcher',async()=>{
  for(const [documentMetadata,filter,allowed] of [
    [{released:'2026-11-11T08:00:00+08:00'},{field:'released',operator:'eq',value:'2026-11-11T00:00:00Z'},true],
    [{released:null},{field:'released',operator:'eq',value:null},true],
    [{},{field:'released',operator:'eq',value:null},false],
    [{released:'2026-11-12'},{field:'released',operator:'in',value:['2026-11-11']},false],
  ]){
    const g=f.candidateFixture({metadataFields:[{name:'released',type:'date',required:false}],documentMetadata,defaultFilter:[filter]}),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view});
    if(allowed)assert.equal((await g.store.readCandidates({pin,candidates:[g.hit]})).length,1);else await assert.rejects(g.store.readCandidates({pin,candidates:[g.hit]}),e=>e.code==='CORPUS_CANDIDATE_CONFLICT');
  }
  const g=f.candidateFixture({defaultFilter:[{field:'uploaded_at',operator:'eq',value:'2026-11-11T13:00:00.123+08:00'}]}),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view});assert.equal((await g.store.readCandidates({pin,candidates:[g.hit]})).length,1);
});
test('trust and tombstones reject even a fully rehashed canonical source proof',async()=>{
  const g=f.candidateFixture();g.view.trust=['trusted'];rehashView(g.view);
  const view=await g.store.readView({scope:f.scope,actor:f.actor,trust:['trusted']}),pin=await g.store.acquireReaderPin({scope:f.scope,view});await assert.rejects(g.store.readCandidates({pin,candidates:[g.hit]}));
  const h=f.candidateFixture();h.view.tombstones=[h.hit.documentId];h.view.allowedDocumentCount=0;rehashView(h.view);const v=await issued(h),hiddenPin=await h.store.acquireReaderPin({scope:f.scope,view:v}),before=h.client.calls.length;
  await assert.rejects(h.store.readCandidates({pin:hiddenPin,candidates:[h.hit]}),e=>e.code==='CORPUS_CANDIDATE_CONFLICT');assert.equal(h.client.calls.length,before);
});
test('tombstone compiler only accepts issued views and binds complete scope/trust/physical resources',async()=>{
  const g=f.candidateFixture(),id=g.hit.documentId+'" or true';g.view.tombstones=[id];g.view.allowedDocumentCount=0;rehashView(g.view);const view=await issued(g);
  for(const copy of [{...view},structuredClone(view),p.parseCorpusCandidateViewData(view)])assert.throws(()=>p.compileCorpusCandidateTombstoneFilters({store:g.store,view:copy}));
  assert.throws(()=>p.compileCorpusCandidateTombstoneFilters({store:new p.PostgresCorpusCandidateReaderStore(g.client),view}));
  const filters=p.compileCorpusCandidateTombstoneFilters({store:g.store,view});assert.equal(filters.length,2);assert.equal(Object.isFrozen(filters),true);
  for(const filter of filters){assert.equal(filter.physicalGeneration,g.row.physicalGeneration);assert.equal(filter.resourceName,view.root.shards[0].providers.find(resource=>resource.provider===filter.provider).resourceName);
    if(filter.provider==='milvus'){assert.match(filter.milvus.expression,/tenant_id == \{tenantId\}/);assert.match(filter.milvus.expression,/physical_generation == \{physicalGeneration\}/);assert.match(filter.milvus.expression,/trust_level in \{trustLevels\}/);assert.equal(filter.milvus.expression.includes(id),false);assert.doesNotMatch(filter.milvus.expression,/not in/i);}
    else assert.ok(Array.isArray(filter.elasticsearch.query.bool.filter));
  }
  // A document maps to exactly one shard, and its ID is always a bound value.
  const sameShard=g.hit.documentId;g.view.tombstones=[sameShard];rehashView(g.view);const exactView=await issued(g),exact=p.compileCorpusCandidateTombstoneFilters({store:g.store,view:exactView});
  assert.match(exact[0].milvus.expression,/document_id != \{tombstone0\}/);assert.equal(exact[0].milvus.parameters.tombstone0,sameShard);assert.deepEqual(exact[1].elasticsearch.query.bool.must_not,[{terms:{document_id:[sameShard]}}]);
});
test('explicit view, recipe, request, row/page and complete compiled package budgets fail closed',async()=>{
  const g=f.candidateFixture();assert.throws(()=>p.parseCorpusCandidateViewData({...g.view,recipeJson:' '.repeat(p.CORPUS_CANDIDATE_LIMITS.recipeBytes+1)}),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
  assert.throws(()=>p.copyCorpusCandidateData('a'.repeat(385*1024),384*1024),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
  assert.throws(()=>p.copyCorpusCandidateData({value:'a'.repeat(65536)},65536),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
  const page=f.pageForCandidates(g.view,f.id(4),[g.hit],[g.sourceRow]);page.rows[0].payloadJson='a'.repeat(256*1024+1);assert.throws(()=>p.parseCorpusCandidatePageData(page),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
  page.rows[0].payloadJson='a'.repeat(1024*1024);assert.throws(()=>p.parseCorpusCandidatePageData(page),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
  const tombstones=Array.from({length:1000},(_,i)=>i.toString().padStart(4,'0')+'x'.repeat(235)),shards=rf.shards(8,'2').map(shard=>({...shard,rowCount:125}));
  const value=f.viewFromRoot(rf.root({...f.scope,documentCount:1000,chunkCount:1000,shards}),JSON.parse(g.view.recipeJson),{tombstones});assert.ok(Buffer.byteLength(JSON.stringify(value))<384*1024);
  const client=f.fakeClient(()=>value),store=new p.PostgresCorpusCandidateReaderStore(client),view=await store.readView({scope:f.scope,actor:f.actor,trust:['external']});assert.equal(view.tombstones.length,1000);
  assert.throws(()=>p.compileCorpusCandidateTombstoneFilters({store,view}),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
  const tooMany={...value,tombstones:[...tombstones,'z']};assert.throws(()=>p.parseCorpusCandidateViewData(tooMany),e=>e.code==='CORPUS_CANDIDATE_CAPACITY_EXCEEDED');
});
test('detached SQL read and provider work drain before success or unknown; late registration is closed',async()=>{
  for(const aborting of [false,true]){
    const g=f.candidateFixture(),view=await issued(g),abort=new AbortController(),query=g.client.query.bind(g.client);let resolve,boundary,ran=false;
    const blocked=new Promise(r=>resolve=r);g.client.query=async(sql,args)=>{if(sql.includes('read_corpus_candidate_chunks'))await blocked;return query(sql,args);};
    const run=p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view,signal:abort.signal},async work=>{boundary=work;void work.readCandidates([g.hit]);void work.track(()=>blocked);return 42;});
    await turn();if(aborting)abort.abort();await turn();assert.deepEqual(g.events,['acquire','current']);
    assert.throws(()=>boundary.track(()=>{ran=true;}));assert.throws(()=>boundary.readCandidates([g.hit]));assert.equal(ran,false);resolve();
    if(aborting){await assert.rejects(run);assert.equal(g.state(),'unknown');}else{assert.equal(await run,42);assert.equal(g.state(),'released');}
  }
});
test('tracked failures, final stale view and lost finish ACK retain the original nonsecret pin',async()=>{
  for(const kind of ['tracked','stale','finish']){
    const g=f.candidateFixture(),view=await issued(g),query=g.client.query.bind(g.client);let checks=0,secret;
    g.client.query=async(sql,args)=>{if(sql.includes('read_corpus_candidate_reader_pin')&&args[4]&&++checks===2&&kind==='stale')throw new Error('backend password=SECRET');if(sql.includes('finish_corpus_candidate_reader_pin')&&args[4]&&kind==='finish'){secret=args[1];throw Error('secret='+secret);}return query(sql,args);};
    let failure;try{await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async work=>{if(kind==='tracked')void work.track(async()=>{throw new Error('provider failed');});return 42;});}catch(error){failure=error;}
    assert.ok(failure);assert.equal(g.events.at(-1),'unknown');assert.equal(failure.pin.pinId.length,36);assert.doesNotMatch(JSON.stringify(failure),/SECRET|password/);if(secret)assert.equal(JSON.stringify(failure).includes(secret),false);
    assert.equal((await g.store.readReaderPin({pin:failure.pin,requireCurrent:false})).state,'unknown');await assert.rejects(g.store.assertCurrent({pin:failure.pin}));
  }
});
test('acquire lost ACK never dispatches work and historical active state never revives local authority',async()=>{
  const g=f.candidateFixture(),view=await issued(g),query=g.client.query.bind(g.client);let secret,pinId,worked=false;
  g.client.query=async(sql,args)=>{if(sql.includes('acquire_corpus_candidate_reader_pin')){pinId=args[0];secret=args[1];await query(sql,args);throw Error('postgres://secret='+secret);}return query(sql,args);};
  let failure;try{await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async()=>{worked=true;});}catch(error){failure=error;}
  assert.equal(worked,false);assert.equal(failure.code,'CORPUS_CANDIDATE_PIN_UNKNOWN');assert.equal(failure.pin.pinId,pinId);assert.equal(JSON.stringify(failure).includes(secret),false);
  assert.equal((await g.store.readReaderPin({pin:failure.pin,requireCurrent:false})).state,'active');await assert.rejects(g.store.assertCurrent({pin:failure.pin}));await assert.rejects(g.store.readCandidates({pin:failure.pin,candidates:[g.hit]}));
  await assert.rejects(g.store.finishReaderPin({pin:failure.pin,outcome:'settled'}));assert.equal(g.client.calls.filter(call=>call.sql.includes('acquire_corpus_candidate_reader_pin')).length,1);
});
test('public finish can only retain unknown protection and candidate issuance does not prove later freshness',async()=>{
  const g=f.candidateFixture(),view=await issued(g),pin=await g.store.acquireReaderPin({scope:f.scope,view}),[candidate]=await g.store.readCandidates({pin,candidates:[g.hit]});
  await g.store.finishReaderPin({pin,outcome:'unknown'});assert.equal(g.state(),'unknown');assert.equal(g.store.isVerifiedCandidate(candidate),true);await assert.rejects(g.store.assertCurrent({pin}));await assert.rejects(g.store.finishReaderPin({pin,outcome:'settled'}));
});
test('backend errors have a closed code/status map and never expose backend detail or cause',async()=>{
  for(const [code,status,expected] of [['22023',400,'INVALID'],['42501',403,'FORBIDDEN'],['P0002',404,'NOT_FOUND'],['P0001',409,'CONFLICT'],['P0038',409,'SOURCE_CHANGED'],['P0039',409,'CONFIG_CHANGED'],['55P03',409,'CONFLICT'],['54000',422,'CAPACITY_EXCEEDED'],['08006',503,'UNAVAILABLE']]){
    const store=new p.PostgresCorpusCandidateReaderStore({async query(){throw Object.assign(Error('postgres://PASSWORD'),{code,detail:'secret',query:'raw SQL'});}});
    await assert.rejects(store.readView({scope:f.scope,actor:f.actor,trust:['external']}),error=>{assert.equal(error.status,status);assert.equal(error.code,'CORPUS_CANDIDATE_'+expected);assert.equal(error.cause,undefined);assert.doesNotMatch(JSON.stringify(error),/PASSWORD|secret|raw SQL/);return true;});
  }
});
test('work errors and custom abort reasons are sanitized before and after acquire',async()=>{
  for(const kind of ['work','tracked','pre-abort','post-abort']){
    const g=f.candidateFixture(),view=await issued(g),controller=new AbortController(),cause=Object.assign(Error('provider password=SECRET'),{detail:'SECRET',query:'SECRET'}),raw=Object.assign(new Error('token=SECRET',{cause}),{query:'SECRET'});
    if(kind==='pre-abort')controller.abort(raw);
    let failure;try{await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view,signal:controller.signal},async work=>{
      if(kind==='work')throw raw;
      if(kind==='tracked')void work.track(async()=>{throw raw;});
      if(kind==='post-abort')controller.abort(raw);
      return 42;
    });}catch(error){failure=error;}
    assert.equal(failure.code,'CORPUS_CANDIDATE_UNAVAILABLE');assert.equal(failure.cause,undefined);assert.doesNotMatch(JSON.stringify(failure),/SECRET|token|password|query/);
    if(kind==='pre-abort'){assert.equal(g.events.length,0);assert.equal(failure.pin,undefined);}else{assert.equal(g.state(),'unknown');assert.equal(failure.pin.pinId.length,36);}
  }
});

test('work boundaries reject proxy and accessor signals without running hooks',async()=>{
 const g=f.candidateFixture(),view=await issued(g);let hooks=0;
 const proxy=new Proxy(new AbortController().signal,{getPrototypeOf(){hooks++;return AbortSignal.prototype;}});
 const accessor=new AbortController().signal;Object.defineProperty(accessor,'throwIfAborted',{get(){hooks++;return()=>{};}});
 for(const signal of [proxy,accessor,Object.create(AbortSignal.prototype)])await assert.rejects(p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view,signal},async()=>42),error=>error.code==='CORPUS_CANDIDATE_INVALID');
 assert.equal(hooks,0);assert.equal(g.events.length,0);
});

test('work errors with a valid domain code are reconstructed without contaminated diagnostics',async()=>{
 const g=f.candidateFixture(),view=await issued(g),raw=new p.CorpusCandidateError('CORPUS_CANDIDATE_SOURCE_CHANGED');
 raw.message='password=SECRET';raw.query='SECRET';raw.detail='SECRET';raw.cause=Error('SECRET');
 let failure;try{await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async()=>{throw raw;});}catch(error){failure=error;}
 assert.notEqual(failure,raw);assert.equal(failure.code,'CORPUS_CANDIDATE_SOURCE_CHANGED');assert.equal(failure.cause,undefined);
 assert.doesNotMatch(JSON.stringify(failure),/SECRET|password|query|detail/);assert.equal(g.state(),'unknown');assert.ok(failure.pin.pinId);
});

test('hostile error prototypes cannot execute hooks or replace a reconciliation error',async()=>{
 const g=f.candidateFixture(),view=await issued(g);let hooks=0;
 const raw=Object.create(new Proxy({},{getPrototypeOf(){hooks++;throw Object.assign(Error('SECRET'),{query:'SECRET'});}}));
 let failure;try{await p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view},async()=>{throw raw;});}catch(error){failure=error;}
 assert.equal(hooks,0);assert.equal(failure.code,'CORPUS_CANDIDATE_UNAVAILABLE');assert.doesNotMatch(JSON.stringify(failure),/SECRET|query/);
 assert.equal(g.state(),'unknown');assert.ok(failure.pin.pinId);
});

test('a signal cannot gain accessors while pin acquisition is awaiting acknowledgement',async()=>{
 const g=f.candidateFixture(),view=await issued(g),controller=new AbortController(),signal=controller.signal,query=g.client.query.bind(g.client);
 let release,hooks=0,worked=false;const waiting=new Promise(resolve=>release=resolve);
 g.client.query=async(sql,args)=>{const result=await query(sql,args);if(sql.includes('acquire_corpus_candidate_reader_pin'))await waiting;return result;};
 const run=p.withCorpusCandidateReaderPin({store:g.store,scope:f.scope,view,signal},async()=>{worked=true;return 42;});await turn();
 const key=Object.getOwnPropertySymbols(signal).find(symbol=>symbol.description==='kAborted')??'throwIfAborted',before=Object.getOwnPropertyDescriptor(signal,key);
 Object.defineProperty(signal,key,{configurable:true,get(){hooks++;return false;}});release();
 try{await assert.rejects(run,error=>error.code==='CORPUS_CANDIDATE_INVALID'&&!!error.pin);}finally{if(before)Object.defineProperty(signal,key,before);else delete signal[key];}
 assert.equal(hooks,0);assert.equal(worked,false);assert.equal(g.state(),'unknown');
});
