import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {withCorpusPrefilterFixture,CORPUS_PREFILTER_FUNCTION} from './corpus-prefilter-fixture.mjs';
import {CORPUS_CANDIDATE_READER_FUNCTIONS} from './corpus-candidate-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const enabled=process.env.T08_CORPUS_PREFILTER_ALLOW_LOCAL_DRILL==='1';
function hash(fields){const digest=createHash('sha256');for(const field of fields){const value=Buffer.from(String(field),'utf8'),length=Buffer.alloc(4);length.writeUInt32BE(value.length);digest.update(length).update(value);}return 'sha256:'+digest.digest('hex');}
function verifySnapshot(snapshot,view,pin){
 assert.equal(snapshot.profile,'corpus-candidate-filter-documents/v1');assert.equal(snapshot.pinId,pin.pinId);assert.equal(snapshot.rootId,view.root.rootId);
 assert.equal(snapshot.viewDigest,view.viewDigest);assert.equal(snapshot.headRevision,view.headRevision);assert.equal(snapshot.visibilityEpoch,view.visibilityEpoch);
 assert.equal(snapshot.onlineActivationAllowed,false);assert.equal(snapshot.physicalDeletionAuthorized,false);
 assert.equal(snapshot.documentCount,view.allowedDocumentCount);assert.equal(snapshot.documents.length,view.allowedDocumentCount);
 const ids=snapshot.documents.map(d=>d.documentId);assert.deepEqual(ids,[...new Set(ids)].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))));
 for(const row of snapshot.documents){assert.equal(view.tombstones.includes(row.documentId),false);
  assert.deepEqual(Object.keys(row).sort(),['documentId','documentGeneration','shardId','contentVersion','manifestDigest','sourceJson','sourceCreatedAt','projectionDigest'].sort());
  assert.equal(row.projectionDigest,hash(['corpus-candidate/filter-document/v1',view.viewDigest,pin.pinId,row.documentId,row.documentGeneration,row.shardId,row.contentVersion,row.manifestDigest,row.sourceJson,row.sourceCreatedAt]));
 }
 assert.equal(snapshot.receiptDigest,hash(['corpus-candidate/filter-documents/v1',pin.pinId,view.root.rootId,view.headRevision,view.visibilityEpoch,view.viewDigest,String(snapshot.documentCount),...snapshot.documents.map(d=>d.projectionDigest)]));
}

test('prefilter reads complete canonical prepared headers under a restricted six-entry secret pin',{skip:!enabled,timeout:240000},async()=>withCorpusPrefilterFixture(async ctx=>{
 const {db,scope,report}=ctx,args=[scope.tenantId,scope.corpusId];
 const {seedCorpusBuildFixture}=await import('../../src/lib/documents/test-fixtures/corpus-build-fixture.mjs');
 await seedCorpusBuildFixture(db,{scope,documentIds:['前过滤😀']});
 await db.query("update document_assets set original_name='catalog-only.txt',metadata=metadata||'{\"catalogOnly\":true}'::jsonb where(tenant_id,corpus_id,external_document_id)=($1,$2,$3)",[...args,'bounded-feed-document']);
 await ctx.seedPublishedRoot();const view=await ctx.candidateView(),pin=await ctx.acquireCandidatePin(view,{client:ctx.filteredReader});
 const result=await ctx.readFilterDocuments(pin);verifySnapshot(result,view,pin);assert.equal(result.documents.length,2);
 const source=JSON.parse(result.documents.find(d=>d.documentId==='bounded-feed-document').sourceJson);
 assert.equal(source.originalName,'保留引用😀.txt');assert.equal(source.sourceKind,'text');assert.deepEqual(source.documentMetadata,{category:'engineering',published:true});
 assert.equal(Object.hasOwn(source.documentMetadata,'catalogOnly'),false);
 const rights=(await db.query("select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prorettype<>'trigger'::regtype and has_function_privilege($1,p.oid,'execute') order by proname",[ctx.filteredRole])).rows.map(r=>r.proname);
 assert.deepEqual(rights,[...CORPUS_CANDIDATE_READER_FUNCTIONS,CORPUS_PREFILTER_FUNCTION].map(s=>s.split('(')[0]).sort());
 for(const role of [ctx.appRole,ctx.operatorRole,ctx.coordinatorRole,ctx.publisherRole,ctx.sharedReaderRole,ctx.candidateRole])assert.equal((await db.query("select has_function_privilege($1,to_regprocedure('public.'||$2),'execute') allowed",[role,CORPUS_PREFILTER_FUNCTION])).rows[0].allowed,false);
 const [{assertCorpusBuildOperatorPostgresCapability:buildCapability},{assertCorpusTrustedSealCoordinatorPostgresCapability:sealCapability},
  {assertCorpusRootPublisherPostgresCapability:publisherCapability,assertCorpusSharedReaderPostgresCapability:sharedCapability},
  {assertCorpusCandidateReaderPostgresCapability:candidateCapability}]=await Promise.all([
   import('../../src/lib/documents/corpus-build-capability.ts'),import('../../src/lib/documents/corpus-trusted-seal-capability.ts'),
   import('../../src/lib/documents/corpus-root-capability.ts'),import('../../src/lib/documents/corpus-candidate-capability.ts')]);
 const oldProfiles=[[ctx.operator,ctx.operatorRole,buildCapability],[ctx.coordinator,ctx.coordinatorRole,sealCapability],
  [ctx.publisher,ctx.publisherRole,publisherCapability],[ctx.sharedReader,ctx.sharedReaderRole,sharedCapability],[ctx.candidateReader,ctx.candidateRole,candidateCapability]];
 for(const [client,role,capability] of oldProfiles){
  await capability(client);
  await db.query(`grant execute on function public.${CORPUS_PREFILTER_FUNCTION} to "${role}"`);
  try{await assert.rejects(capability(client),/capability|isolated/);}finally{await db.query(`revoke execute on function public.${CORPUS_PREFILTER_FUNCTION} from "${role}"`);}
  await capability(client);
 }
 await db.query(`grant execute on function public.${CORPUS_PREFILTER_FUNCTION} to public`);
 try{for(const [client,,capability] of oldProfiles)await assert.rejects(capability(client),/capability|isolated/);}
 finally{await db.query(`revoke execute on function public.${CORPUS_PREFILTER_FUNCTION} from public`);}
 for(const [client,,capability] of oldProfiles)await capability(client);
 await assert.rejects(ctx.readFilterDocuments(pin,ctx.candidateReader),e=>e.code==='42501');
 await assert.rejects(ctx.filteredReader.query('select * from document_publication_assets'),e=>e.code==='42501');
 await assert.rejects(ctx.readFilterDocuments({...pin,secret:randomUUID()}),e=>e.code==='P0002');
 await assert.rejects(ctx.readFilterDocuments({pinId:randomUUID(),secret:randomUUID()}),e=>e.code==='P0002');
 await assert.rejects(ctx.filteredReader.query('select rag_read_corpus_candidate_filter_documents($1,$2,$3,$4)',[pin.pinId,pin.secret,scope.tenantId+'wrong',scope.corpusId]),e=>e.code==='P0002');
 await assert.rejects(ctx.filteredReader.query('select rag_read_corpus_candidate_filter_documents(null,null,$1,$2)',args),e=>e.code==='22023');
 const body=(await db.query("select pg_get_functiondef(to_regprocedure('public.'||$1)) sql",[CORPUS_PREFILTER_FUNCTION])).rows[0].sql;
 assert.doesNotMatch(body,/\bsource_identity_bytes\b|\bsource_bytes\b|document_publication_asset_chunks|rag_read_publication_view|rag_read_publication_chunk/);
 assert.match(body,/rag_read_corpus_candidate_reader_pin\(p_pin,p_secret,p_tenant,p_corpus,true\)/);
 await db.query('begin');try{await db.query('set local enable_seqscan=off');const plan=(await db.query('explain(format json) select manifest_json,manifest_digest,created_at from document_publication_assets where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4)',[...args,result.documents[0].documentId,result.documents[0].documentGeneration])).rows[0]['QUERY PLAN'][0].Plan;
  assert.equal(plan['Node Type'],'Index Scan');for(const field of ['tenant_id','corpus_id','document_id','generation'])assert.match(plan['Index Cond'],new RegExp(field));
 }finally{await db.query('rollback');}
 await ctx.finishCandidatePin(pin,true,ctx.filteredReader);await assert.rejects(ctx.readFilterDocuments(pin),e=>e.code==='P0001');
 report.verified={canonicalPreparedMetadataNotCatalog:true,completeCOrderedHeaderHashes:true,closedSixEntryRole:true,oldRolesUnchanged:true,oldRoleDirectAndPublicExtraEntryRejected:true,secretScopeAndStateBound:true,fullPreparedPrimaryKey:true,noRawOrChunkProjection:true};
}));

test('prefilter tombstones, ABA, current ACL and unknown pins reject stale authority',{skip:!enabled,timeout:240000},async()=>withCorpusPrefilterFixture(async ctx=>{
 const {db,scope,report}=ctx,args=[scope.tenantId,scope.corpusId];
 const {seedCorpusBuildFixture}=await import('../../src/lib/documents/test-fixtures/corpus-build-fixture.mjs');await seedCorpusBuildFixture(db,{scope,documentIds:['prefilter-remaining']});
 await ctx.seedPublishedRoot();const view=await ctx.candidateView(),pin=await ctx.acquireCandidatePin(view),generation=(await db.query('select active_generation from document_publication_heads where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[...args,'bounded-feed-document'])).rows[0].active_generation;
 await db.query('update document_publication_heads set revoked=true,active_generation=null,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[...args,'bounded-feed-document']);
 await assert.rejects(ctx.readFilterDocuments(pin),e=>e.code==='P0001');
 let current=await ctx.candidateView(),currentPin=await ctx.acquireCandidatePin(current),result=await ctx.readFilterDocuments(currentPin);verifySnapshot(result,current,currentPin);assert.deepEqual(result.documents.map(d=>d.documentId),['prefilter-remaining']);
 await ctx.finishCandidatePin(currentPin);
 await db.query('update document_publication_heads set revoked=false,active_generation=$4,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[...args,'bounded-feed-document',generation]);
 current=await ctx.candidateView();assert.deepEqual(current.tombstones,['bounded-feed-document']);currentPin=await ctx.acquireCandidatePin(current);
 await ctx.finishCandidatePin(currentPin,false);await assert.rejects(ctx.readFilterDocuments(currentPin),e=>e.code==='P0001');assert.equal((await ctx.readCandidatePin(currentPin,false)).state,'unknown');
 await db.query('update document_publication_heads set revoked=true,active_generation=null,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[...args,'prefilter-remaining']);
 current=await ctx.candidateView();currentPin=await ctx.acquireCandidatePin(current);result=await ctx.readFilterDocuments(currentPin);verifySnapshot(result,current,currentPin);assert.equal(result.documentCount,0);assert.deepEqual(result.documents,[]);await ctx.finishCandidatePin(currentPin);
 const aclPin=await ctx.acquireCandidatePin(await ctx.candidateView());await db.query('update rag_auth_principals set disabled=true where id=$1',[ctx.actor.actorId]);await assert.rejects(ctx.readFilterDocuments(aclPin),e=>e.code==='42501');await db.query('update rag_auth_principals set disabled=false where id=$1',[ctx.actor.actorId]);await assert.rejects(ctx.readFilterDocuments(aclPin),e=>e.code==='P0001');
 report.verified={singleWithdrawalRetainsOtherMetadata:true,headerAbaNeverResurrects:true,emptyMaskSnapshotComplete:true,unknownAndCurrentAclProtected:true};
}));

test('prefilter manifest proof corruption, missing history and capacity failures are never truncated',{skip:!enabled,timeout:240000},async()=>withCorpusPrefilterFixture(async ctx=>{
 const {db,scope,report}=ctx,args=[scope.tenantId,scope.corpusId];await ctx.seedPublishedRoot();const view=await ctx.candidateView(),pin=await ctx.acquireCandidatePin(view),member=(await db.query('select member_json m from corpus_publication_root_members where root_id=$1',[view.root.rootId])).rows[0].m;
 async function mutated(sql,values,codes,before){await db.query('begin');try{if(before)await db.query(before);await db.query('set local session_replication_role=replica');await db.query(sql,values);await db.query('set local session_replication_role=origin');await assert.rejects(ctx.readFilterDocuments(pin,db),e=>codes.includes(e.code));}finally{await db.query('rollback');}}
 await mutated("update document_publication_assets set manifest_json=manifest_json||' ' where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4)",[...args,member.documentId,member.documentGeneration],['P0038']);
 // A partially restored DB can lack the original storage constraint. The new
 // SQL entry must still enforce its own pre-parse proof budget.
 await mutated("update document_publication_assets set manifest_json=repeat('x',4194305) where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4)",[...args,member.documentId,member.documentGeneration],['54000'],'alter table document_publication_assets drop constraint document_publication_assets_manifest_json_check');
 await mutated('delete from corpus_publication_root_members where(root_id,document_id)=($1,$2)',[view.root.rootId,member.documentId],['P0038','P0001']);
 await mutated('delete from publication_resource_pin_members where pin_id=$1',[pin.pinId],['P0001']);
 await mutated('update knowledge_base_config_heads set version=version+1 where(tenant_id,corpus_id)=($1,$2)',args,['P0039']);
 const provider=view.root.shards[0].providers[0];await mutated('update publication_resources set epoch=epoch+1 where id=$1',[provider.resourceReferenceId],['P0001']);
 await db.query('begin');try{await db.query('select document_id from document_publication_heads where(tenant_id,corpus_id)=($1,$2) for update',args);
  const started=Date.now();await assert.rejects(ctx.readFilterDocuments(pin),e=>e.code==='55P03');assert.ok(Date.now()-started<3000);
 }finally{await db.query('rollback');}
 await ctx.filteredReader.query('begin isolation level repeatable read');try{await assert.rejects(ctx.readFilterDocuments(pin),e=>e.code==='55000');}finally{await ctx.filteredReader.query('rollback');}
 assert.equal((await ctx.readCandidatePin(pin)).state,'active');await ctx.finishCandidatePin(pin);
 report.verified={manifestHashCheckedBeforeProjection:true,oversizedManifestRejectedBeforeParse:true,missingRootAndPinHistoryFailClosed:true,currentConfigAndResourceEpochChecked:true,sourceHeaderNowaitAndReadCommittedOnly:true};
}));
