import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {withCorpusCandidateFixture,CORPUS_CANDIDATE_READER_FUNCTIONS} from './corpus-candidate-fixture.mjs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const enabled=process.env.T08_CORPUS_CANDIDATE_ALLOW_LOCAL_DRILL==='1';
const fields=['provider','shardId','physicalGeneration','documentId','documentGeneration','chunkIndex','logicalChunkId','rowDigest'];
test('candidate tombstones retain unchanged members and canonical candidate proofs remain private',{skip:!enabled,timeout:240000},async()=>withCorpusCandidateFixture(async ctx=>{
 const {db,scope,report}=ctx;report.stage='two-members-and-private-role';
 const {seedCorpusBuildFixture}=await import('../../src/lib/documents/test-fixtures/corpus-build-fixture.mjs');
 await seedCorpusBuildFixture(db,{scope,documentIds:['candidate-unchanged']});
 const first=await ctx.seedPublishedRoot(),view=await ctx.candidateView();
 assert.equal(view.profile,'corpus-candidate-view/v1');assert.equal(view.root.rootId,first.root.rootId);assert.equal(view.allowedDocumentCount,2);assert.deepEqual(view.tombstones,[]);
 const rights=(await db.query("select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prorettype<>'trigger'::regtype and has_function_privilege($1,p.oid,'execute') order by proname",[ctx.candidateRole])).rows.map(r=>r.proname);assert.deepEqual(rights,CORPUS_CANDIDATE_READER_FUNCTIONS.map(s=>s.split('(')[0]).sort());
 await assert.rejects(ctx.candidateReader.query('select * from corpus_candidate_reader_pins'),e=>e.code==='42501');
 for(const role of[ctx.publisherRole,ctx.sharedReaderRole,ctx.operatorRole,ctx.coordinatorRole,ctx.appRole])for(const signature of CORPUS_CANDIDATE_READER_FUNCTIONS)assert.equal((await db.query("select has_function_privilege($1,to_regprocedure('public.'||$2),'execute') allowed",[role,signature])).rows[0].allowed,false);
 const hash=fields=>{const digest=createHash('sha256');for(const field of fields){const value=Buffer.from(field,'utf8'),length=Buffer.alloc(4);length.writeUInt32BE(value.length);digest.update(length).update(value);}return 'sha256:'+digest.digest('hex');};
 assert.equal(view.recipeDigest,hash(['corpus-candidate/recipe/v1',view.root.rootDigest,view.recipeJson]));assert.equal(view.tombstoneDigest,hash(['corpus-candidate/tombstones/v1',scope.tenantId,scope.corpusId,view.root.rootId,'0']));
 assert.equal(view.viewDigest,hash(['corpus-candidate/view/v1',scope.tenantId,scope.corpusId,ctx.actor.actorId,'oidc',ctx.actor.role,'null','1','external',view.headRevision,view.visibilityEpoch,view.aclFingerprint,view.root.rootDigest,view.root.resourceVectorDigest,view.recipeDigest,view.tombstoneDigest,'2']));
 report.verified.closedFiveEntryRoleAndViewFraming=true;
 report.stage='canonical-projection-and-full-pin';
 const pinned=await ctx.acquireCandidatePin(view),{candidate:hit,row}=await ctx.makeCandidate(view,'candidate-unchanged');
 assert.equal(pinned.pin.resourceCount,view.root.shards.length*2);
 const page=await ctx.readCandidates(pinned,[hit]);assert.equal(page.rows.length,1);assert.deepEqual(page.rows[0].candidate,hit);assert.equal(page.rows[0].ordinal,0);assert.equal(JSON.parse(page.rows[0].payloadJson).content,row.content);
 assert.equal(page.requestDigest,hash(['corpus-candidate/request/v1',view.viewDigest,'1',...fields.map(k=>String(hit[k]))]));
 const projected=page.rows[0];assert.equal(projected.projectionDigest,hash(['corpus-candidate/projection/v1',view.viewDigest,pinned.pinId,'0',...fields.map(k=>String(hit[k])),projected.memberJson,projected.sourceJson,projected.sourceCreatedAt,projected.payloadJson,projected.sourceDescriptorDigest,projected.logicalChunkId]));
 assert.equal(page.receiptDigest,hash(['corpus-candidate/page/v1',pinned.pinId,view.root.rootId,view.headRevision,view.visibilityEpoch,view.viewDigest,page.requestDigest,'1',projected.projectionDigest]));
 assert.equal((await ctx.readCandidatePin(pinned)).state,'active');
 await assert.rejects(ctx.readCandidates({...pinned,secret:randomUUID()},[hit]),e=>e.code==='P0002');
 await assert.rejects(ctx.readCandidates(pinned,[hit,{...hit,provider:'elasticsearch'}]),e=>e.code==='22023');
 await assert.rejects(ctx.readCandidates({pinId:randomUUID(),secret:randomUUID()},Array.from({length:65},()=>hit)),e=>e.code==='54000');
 await assert.rejects(ctx.readCandidates(pinned,[{...hit,extra:true}]),e=>e.code==='22023');
 await assert.rejects(ctx.readCandidates(pinned,[{...hit,physicalGeneration:randomUUID()}]),e=>e.code==='P0001');
 await assert.rejects(ctx.readCandidates(pinned,[{...hit,documentGeneration:'9007199254740992'}]),e=>e.code==='22023');
 await assert.rejects(db.query('select rag_finish_publication_reader_pin($1,$2,$3,true)',[pinned.pinId,scope.tenantId,scope.corpusId]),e=>e.code==='42501');
 await assert.rejects(ctx.finish(pinned),e=>e.code==='P0002');
 report.verified.completeCanonicalProofAndRawAdmissionBudget=true;
 report.stage='old-lease-not-required';
 await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[first.input.requestId]);
 assert.equal((await ctx.candidateView()).viewDigest,view.viewDigest);report.verified.noOldLeaseRequired=true;
 report.stage='withdraw-and-reenable-tombstones';
 const original='bounded-feed-document',originalMember=(await db.query('select member_json from corpus_publication_root_members where(root_id,document_id)=($1,$2)',[first.root.rootId,original])).rows[0].member_json;
 await db.query('update document_publication_heads set revoked=true,active_generation=null,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[scope.tenantId,scope.corpusId,original]);
 await assert.rejects(ctx.readCandidatePin(pinned),e=>e.code==='P0001');await assert.rejects(ctx.view(),e=>e.code==='P0038');assert.equal((await ctx.finishCandidatePin(pinned)).state,'released');
 const current=await ctx.candidateView();assert.deepEqual(current.tombstones,[original]);assert.equal(current.allowedDocumentCount,1);assert.notEqual(current.viewDigest,view.viewDigest);
 const currentPin=await ctx.acquireCandidatePin(current);assert.equal((await ctx.readCandidates(currentPin,[hit])).rows.length,1);
 const oldHit=(await ctx.makeCandidate(current,original)).candidate;await assert.rejects(ctx.readCandidates(currentPin,[oldHit]),e=>e.code==='P0001');await ctx.finishCandidatePin(currentPin);
 await db.query('update document_publication_heads set revoked=false,active_generation=$4,revision=revision+1 where(tenant_id,corpus_id,document_id)=($1,$2,$3)',[scope.tenantId,scope.corpusId,original,originalMember.documentGeneration]);
 const reenabled=await ctx.candidateView();assert.deepEqual(reenabled.tombstones,[original]);assert.notEqual(reenabled.viewDigest,current.viewDigest);
 report.verified.withdrawReenableNeverResurrectsOldMember=true;
 report.stage='metadata-ABA-and-all-hidden';
 await db.query("update document_assets set metadata=metadata||'{\"candidateABA\":true}'::jsonb where(tenant_id,corpus_id,external_document_id)=($1,$2,$3)",[scope.tenantId,scope.corpusId,'candidate-unchanged']);
 await db.query("update document_assets set metadata=metadata-'candidateABA' where(tenant_id,corpus_id,external_document_id)=($1,$2,$3)",[scope.tenantId,scope.corpusId,'candidate-unchanged']);
 const hidden=await ctx.candidateView();assert.equal(hidden.allowedDocumentCount,0);assert.deepEqual(hidden.tombstones,[original,'candidate-unchanged'].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))));
 const hiddenPin=await ctx.acquireCandidatePin(hidden);assert.equal(hiddenPin.pin.resourceCount,view.root.shards.length*2);assert.equal((await ctx.finishCandidatePin(hiddenPin)).state,'released');
 report.verified.metadataABAAndZeroAllowedView=true;
}));


test('candidate persisted snapshot, ACK histories, current ACL/config and pins fail closed after partial restore',{skip:!enabled,timeout:240000},async()=>withCorpusCandidateFixture(async ctx=>{
 const {db,scope,report}=ctx;const first=await ctx.seedPublishedRoot(),view=await ctx.candidateView(),pin=await ctx.acquireCandidatePin(view);
 const member=(await db.query('select document_id,member_json from corpus_publication_root_members where root_id=$1',[first.root.rootId])).rows[0];
 report.stage='fourteen-persisted-member-fields';
 for(const[field,value]of Object.entries(member.member_json)){
  let changed;if(field==='documentId')changed=value+'-wrong';else if(field==='assetId')changed=randomUUID();else if(['contentVersion','manifestDigest','canonicalMetadataDigest'].includes(field))changed='sha256:'+'f'.repeat(64);else if(typeof value==='number')changed=value+1;else changed=(BigInt(value)+1n).toString();
  await db.query('begin');try{
   await db.query('set local session_replication_role=replica');
   await db.query('update corpus_publication_root_members set document_id=case when $2=\'documentId\' then $4 else document_id end,member_json=jsonb_set(member_json,array[$2],$3::jsonb) where root_id=$1',[first.root.rootId,field,JSON.stringify(changed),field==='documentId'?changed:member.document_id]);
   await db.query('update corpus_build_members set document_id=case when $2=\'documentId\' then $4 else document_id end,member_json=jsonb_set(member_json,array[$2],$3::jsonb) where request_id=$1',[first.input.requestId,field,JSON.stringify(changed),field==='documentId'?changed:member.document_id]);
   await db.query('set local session_replication_role=origin');await assert.rejects(ctx.candidateView(ctx.actor,['external'],db),e=>['P0038','P0001'].includes(e.code));
  }finally{await db.query('rollback');}
 }
 report.verified.allFourteenPersistedMemberFieldsBound=true;
 for(const[path,value]of [[['root','generation'],'999'],[['root','shards'],[]]]){
  await db.query('begin');try{await db.query('set local session_replication_role=replica');await db.query('update corpus_publication_operations set committed_receipt=jsonb_set(committed_receipt,$2,$3::jsonb) where operation_id=$1',[first.root.operationId,path,JSON.stringify(value)]);await db.query('set local session_replication_role=origin');await assert.rejects(ctx.candidateView(ctx.actor,['external'],db),e=>e.code==='P0001');}finally{await db.query('rollback');}
 }
 report.verified.savedRootScalarAndShardReceiptCannotOverrideRegistry=true;
 const resource=view.root.shards[0].providers[0];
 for(const[table,where,args]of[
  ['corpus_provider_steps','operation_id=$1 and sequence=2',[resource.operationId]],
  ['corpus_trusted_seal_events','seal_attempt_id=$1 and provider=$2 and sequence=2',[view.root.shards[0].sealAttemptId,resource.provider]],
  ['corpus_publication_root_members','root_id=$1',[view.root.rootId]],
  ['publication_resource_root_members','root_id=$1 and resource_id=$2',[view.root.rootId,resource.resourceReferenceId]],
 ]){
  await db.query('begin');try{await db.query('set local session_replication_role=replica');const deleted=await db.query('delete from '+table+' where '+where,args);assert.ok(deleted.rowCount>0);await db.query('set local session_replication_role=origin');await assert.rejects(ctx.candidateView(ctx.actor,['external'],db),e=>['P0038','P0001'].includes(e.code));}finally{await db.query('rollback');}
 }
 report.verified.actualAckAndExactMemberHistoryRequired=true;
 for(const method of[()=>ctx.readCandidatePin(pin,true,db),()=>ctx.readCandidatePin(pin,false,db),()=>ctx.acquireCandidatePin(view,{pinId:pin.pinId,secret:pin.secret,client:db})]){
  await db.query('begin');try{await db.query('set local session_replication_role=replica');await db.query('delete from publication_resource_pin_members where pin_id=$1 and resource_id=$2',[pin.pinId,resource.resourceReferenceId]);await db.query('set local session_replication_role=origin');await assert.rejects(method(),e=>e.code==='P0001');}finally{await db.query('rollback');}
 }
 report.verified.partialCandidatePinRestoreFailClosed=true;
 const hit=(await ctx.makeCandidate(view,member.document_id)).candidate;
 await db.query('begin');try{await db.query('set local session_replication_role=replica');await db.query("update document_publication_assets set source_identity_bytes=convert_to(repeat('x',16777217),'UTF8') where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4)",[scope.tenantId,scope.corpusId,member.document_id,member.member_json.documentGeneration]);await db.query('set local session_replication_role=origin');await assert.rejects(ctx.readCandidates(pin,[hit],db),e=>e.code==='54000');}finally{await db.query('rollback');}
 report.verified.sourceIdentityProofBudgetBeforeHash=true;
 await db.query('begin');try{await db.query('set local session_replication_role=replica');await db.query('update knowledge_base_config_heads set version=version+1 where(tenant_id,corpus_id)=($1,$2)',[scope.tenantId,scope.corpusId]);await db.query('set local session_replication_role=origin');await assert.rejects(ctx.candidateView(ctx.actor,['external'],db),e=>e.code==='P0039');}finally{await db.query('rollback');}
 await db.query('begin');try{await db.query('update publication_resources set epoch=epoch+1 where id=$1',[resource.resourceReferenceId]);await assert.rejects(ctx.candidateView(ctx.actor,['external'],db),e=>e.code==='P0001');}finally{await db.query('rollback');}
 report.verified.configAndEpochFailureRejectWholeView=true;
 await ctx.finishCandidatePin(pin);const unknown=await ctx.acquireCandidatePin(await ctx.candidateView());assert.equal((await ctx.finishCandidatePin(unknown,false)).state,'unknown');await assert.rejects(ctx.finishCandidatePin(unknown,true),e=>e.code==='P0001');assert.equal((await ctx.readCandidatePin(unknown,false)).state,'unknown');
 const aclPin=await ctx.acquireCandidatePin(await ctx.candidateView());await db.query('update rag_auth_principals set disabled=true where id=$1',[ctx.actor.actorId]);await db.query('update rag_auth_principals set disabled=false where id=$1',[ctx.actor.actorId]);await assert.rejects(ctx.readCandidatePin(aclPin,true),e=>e.code==='P0001');assert.equal((await ctx.finishCandidatePin(aclPin)).state,'released');
 report.verified.unknownNoThawAndAclABA=true;
 report.stage='legacy-reverse-lock-and-isolation';
 const current=await ctx.candidateView(),currentPin=await ctx.acquireCandidatePin(current);await db.query('begin');try{await db.query('select document_id from document_publication_heads where(tenant_id,corpus_id)=($1,$2) for update',[scope.tenantId,scope.corpusId]);const started=Date.now();await assert.rejects(ctx.readCandidatePin(currentPin),e=>e.code==='55P03');assert.ok(Date.now()-started<3000);}finally{await db.query('rollback');}
 await ctx.finishCandidatePin(currentPin);await ctx.candidateReader.query('begin isolation level repeatable read');try{await assert.rejects(ctx.candidateView(),e=>e.code==='55000');}finally{await ctx.candidateReader.query('rollback');}
 report.verified.headerNowaitAndReadCommittedOnly=true;
}));


test('candidate reads exactly 64 indexed canonical chunks, rejects oversized pages and never truncates',{skip:!enabled,timeout:360000},async()=>withCorpusCandidateFixture(async ctx=>{
 const {db,scope,report}=ctx;report.stage='small-seventy-chunk-canonical-source';
 const {seedPreparedFeedFixture}=await import('./corpus-prepared-feed-fixture.mjs');
 await seedPreparedFeedFixture(db,{scope,documentId:'candidate-seventy',chunks:70,contentFactory:index=>'bounded candidate content '+index});
 await ctx.seedPublishedRoot();const view=await ctx.candidateView(),pin=await ctx.acquireCandidatePin(view),hits=[];
 for(let i=0;i<64;i++)hits.push((await ctx.makeCandidate(view,'candidate-seventy',i,i%2?'elasticsearch':'milvus')).candidate);
 const page=await ctx.readCandidates(pin,hits);assert.equal(page.rows.length,64);assert.deepEqual(page.rows.map(r=>r.ordinal),Array.from({length:64},(_,i)=>i));assert.deepEqual(page.rows.map(r=>r.candidate),hits);assert.ok(Buffer.byteLength(JSON.stringify(page))<=1048576);
 assert.equal(JSON.parse(page.rows[63].payloadJson).content,'bounded candidate content 63');report.verified.sixtyFourExactCanonicalCandidates=true;
 const large=[];for(let i=0;i<9;i++)large.push((await ctx.makeCandidate(view,'bounded-feed-document',i)).candidate);
 await assert.rejects(ctx.readCandidates(pin,large),e=>e.code==='54000');assert.equal((await ctx.readCandidatePin(pin)).state,'active');report.verified.oversizedWholePageFailsWithoutTruncation=true;
 await assert.rejects(ctx.readCandidates(pin,[{...hits[0],documentId:'candidate-seventy'+'x'.repeat(65536)}]),e=>e.code==='54000');
 await db.query('begin');try{await db.query('set local enable_seqscan=off');const plan=(await db.query('explain (format json) select payload from document_publication_asset_chunks where(tenant_id,corpus_id,document_id,generation,chunk_index)=($1,$2,$3,$4,$5)',[scope.tenantId,scope.corpusId,hits[0].documentId,hits[0].documentGeneration,hits[0].chunkIndex])).rows[0]['QUERY PLAN'][0].Plan;assert.equal(plan['Node Type'],'Index Scan');for(const key of['tenant_id','corpus_id','document_id','generation','chunk_index'])assert.match(plan['Index Cond'],new RegExp(key));}finally{await db.query('rollback');}
 const source=(await db.query("select pg_get_functiondef('public.rag_read_corpus_candidate_chunks(uuid,uuid,text,text,jsonb)'::regprocedure) sql")).rows[0].sql;assert.doesNotMatch(source,/\bsource_bytes\b|rag_read_publication_view|rag_read_publication_chunk|rag_corpus_build_snapshot/);assert.match(source,/chunk_index\)=\(p_tenant,p_corpus/);
 report.verified.fullChunkPrimaryKeyAndNoRawSourceOrCorpusChunkScan=true;
 const unknown={pinId:randomUUID(),secret:randomUUID()};await ctx.acquireCandidatePin(view,{...unknown});assert.equal((await ctx.readCandidatePin(unknown,false)).state,'active');await ctx.finishCandidatePin(unknown);assert.equal((await ctx.readCandidatePin(unknown,false)).state,'released');
 await ctx.finishCandidatePin(pin);report.verified.originalPinIdentityReconcilesMetadataAck=true;
},{chunks:9}));
