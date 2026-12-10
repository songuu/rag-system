import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import pg from 'pg';
import {runMigrationSession,grantCorpusBuildOperatorRole} from '../migrate-postgres.mjs';
import {createPrivateDirectory} from '../lib/rag-backup-state.mjs';
import {seedCorpusBuildFixture} from '../../src/lib/documents/test-fixtures/corpus-build-fixture.mjs';
import {seedPreparedFeedFixture} from './corpus-prepared-feed-fixture.mjs';
import {cleanupPreparedFeedDrill} from './corpus-prepared-feed-cleanup.mjs';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;
}}});
const enabled=process.env.T08_PREPARED_FEED_ALLOW_LOCAL_DRILL==='1';
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:60000}).trim();
const entry='public.rag_read_corpus_prepared_feed(uuid,text,text,uuid,bigint,integer,integer,jsonb)';
const helper='public.rag_assert_corpus_feed_headers(public.corpus_build_requests)';

test('private prepared feed streams bounded pages, preserves source IDs and fails closed on current-header drift',
  {skip:!enabled,timeout:240000},async()=>{
    const suffix=randomBytes(8).toString('hex'),name='rag-prepared-feed-t08-'+suffix,database='rag_feed_test_'+suffix;
    const owner='feed_owner',password=randomBytes(32).toString('hex'),role='feed_operator_'+suffix,rolePassword=randomBytes(32).toString('hex'),appRole='feed_app_'+suffix;
    const directory=path.resolve('.codex-tmp/t08-prepared-feed-'+suffix),envPath=path.join(directory,'postgres.env');
    const reportPath=path.resolve('.codex-tmp/t08-prepared-feed-drill-'+suffix+'.json');
    await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
    await writeFile(envPath,`POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${database}\n`,{flag:'wx',mode:0o600});
    const report={profile:'t08-prepared-feed-pg/v1',fixtureId:suffix,containerName:name,database,syntheticSqlSeals:true,
      providerCalls:0,modelCalls:0,providerDispatchAllowed:false,activeRootId:null,verified:{}};
    let id,db,operator,peer,primaryError;
    await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
    try{
      id=docker('run','--pull=never','--rm','-d','--name',name,'--env-file',envPath,'--publish','127.0.0.1:0:5432',
        '--tmpfs','/var/lib/postgresql/data:rw,size=512m','postgres:17-bookworm');assert.match(id,/^[a-f0-9]{64}$/);report.containerId=id;
      const ports=JSON.parse(docker('inspect',id,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];
      assert.equal(ports.length,1);assert.equal(ports[0].HostIp,'127.0.0.1');
      const options={host:'127.0.0.1',port:Number(ports[0].HostPort),database,user:owner,password,connectionTimeoutMillis:1000,statement_timeout:30000};
      for(let i=0;i<60;i++){const c=new pg.Client(options);try{await c.connect();db=c;break;}catch{await c.end().catch(()=>{});await delay(200);}}assert.ok(db);
      report.stage='migrations';await db.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);
      report.migrations=(await runMigrationSession(db,{appRole})).applied.length;assert.ok(report.migrations>=40);
      await db.query(`create role "${role}" login password '${rolePassword}' nosuperuser nocreatedb nocreaterole noinherit`);
      await grantCorpusBuildOperatorRole(db,role);
      operator=new pg.Client({...options,user:role,password:rolePassword});peer=new pg.Client({...options,user:owner,password});await operator.connect();await peer.connect();
      const {corpusBuildShardId}=await import('../../src/lib/documents/corpus-build-protocol.ts');
      const scope={tenantId:'feed-t-'+suffix,corpusId:'feed-c-'+suffix};
      report.stage='real-preparation';const fixture=await seedPreparedFeedFixture(db,{scope});
      const call=async(name,args)=>(await operator.query('select public.'+name+'('+args.map((_,index)=>'$'+(index+1)).join(',')+') as result',args)).rows[0].result;
      const newLease=async()=>{const binding={scope,requestId:randomUUID()};
        const knowledge=(await db.query('select rag_corpus_build_configuration($1,$2) result',[scope.tenantId,scope.corpusId])).rows[0].result;
        await call('rag_request_corpus_build',[binding.requestId,scope.tenantId,scope.corpusId,knowledge]);
        const lease=await call('rag_claim_corpus_build',[binding.requestId,scope.tenantId,scope.corpusId,'0',300]);
        const input={...binding,token:lease.lease.token,fence:lease.lease.fence};
        return {...input,plan:await call('rag_prepare_corpus_shard_intents',[binding.requestId,scope.tenantId,scope.corpusId,input.token,input.fence])};};
      const feed=(input,shardId,limit=64,cursor=null,client=operator)=>client.query(
        'select public.rag_read_corpus_prepared_feed($1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7::integer,$8::jsonb) as result',
        [input.requestId,input.scope.tenantId,input.scope.corpusId,input.token,input.fence,shardId,limit,cursor]).then(result=>result.rows[0].result);
      const collect=async(input,shardId,limit)=>{const rows=[];let cursor=null,pages=0;do{
        const page=await feed(input,shardId,limit,cursor);assert.ok(Buffer.byteLength(JSON.stringify(page),'utf8')<=1048576);
        assert.equal(page.profile,'corpus-prepared-feed/v1');assert.deepEqual(page.plan,input.plan);assert.deepEqual(page.embedding,fixture.knowledge.config.embedding);
        assert.equal(page.shardId,shardId);assert.ok(page.rows.length<=limit);assert.equal(JSON.stringify(page).includes(input.token),false);
        rows.push(...page.rows);cursor=page.nextCursor;pages++;assert.ok(pages<=100);
      }while(cursor);return {rows,pages};};
      report.stage='wire-bounds-and-stable-pagination';let input=await newLease();const shard=corpusBuildShardId(fixture.docs[0].documentId);
      const first=await feed(input,shard);assert.ok(first.rows.length>0&&first.rows.length<24);assert.ok(first.nextCursor);
      const packed=await collect(input,shard,64),single=await collect(input,shard,1);assert.deepEqual(packed.rows,single.rows);
      assert.equal(packed.rows.length,24);assert.ok(packed.pages>1);assert.equal(single.pages,24);
      assert.deepEqual(packed.rows.map(row=>row.payload.chunkIndex),Array.from({length:24},(_,i)=>i));
      for(const row of packed.rows){assert.deepEqual(row.source,{originalName:'保留引用😀.txt',sourceKind:'text',documentMetadata:{category:'engineering',published:true}});
        assert.match(row.sourceCreatedAt,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
        assert.equal(row.logicalChunkId,fixture.docs[0].manifests.milvus[row.payload.chunkIndex].chunkId);
        assert.equal(row.sourceDescriptorDigest,fixture.docs[0].manifests.milvus[row.payload.chunkIndex].descriptorDigest);
        assert.equal(Object.hasOwn(row.source,'knowledgeConfig'),false);assert.equal(Object.hasOwn(row.source,'retrieval_enabled'),false);}
      const emptyShard=input.plan.shards.find(value=>value.documentCount===0).shardId;const empty=await feed(input,emptyShard);
      assert.deepEqual(empty.rows,[]);assert.equal(empty.nextCursor,null);
      const explain=(value)=>{const result=[];const visit=node=>{result.push({type:node['Node Type'],relation:node['Relation Name'],index:node['Index Name'],rows:node['Actual Rows'],loops:node['Actual Loops'],
        sharedHitBlocks:node['Shared Hit Blocks'],sharedReadBlocks:node['Shared Read Blocks']});for(const child of node.Plans??[])visit(child);};visit(value[0].Plan);return result;};
      const preparedPlan=(await db.query(`explain(analyze,buffers,format json) select chunk_index,payload from document_publication_asset_chunks
        where(tenant_id,corpus_id,document_id,generation)=($1,$2,$3,$4) and chunk_index>=0 order by chunk_index limit 65 for share nowait`,
        [scope.tenantId,scope.corpusId,fixture.docs[0].documentId,fixture.docs[0].attempt.generation])).rows[0]['QUERY PLAN'];
      report.preparedPagePlan=explain(preparedPlan);
      assert.ok(report.preparedPagePlan.some(node=>node.index==='document_publication_asset_chunks_pkey'));
      Object.assign(report.verified,{realFloat32Preparation:true,byteBoundSmallerThanRowLimit:true,keysetLimitParity:true,contiguousRows:true,
        retainedLogicalIds:true,immutableSourceProjection:true,emptyShardNoCursor:true,noLeaseTokenInPage:true});
      report.stage='node-feed-to-physical-stream';
      const [{PostgresCorpusBuildStore},{createCorpusPhysicalRow},{createCorpusStreamedManifest}]=await Promise.all([
        import('../../src/lib/documents/corpus-build-store.ts'),import('../../src/lib/documents/corpus-physical-row.ts'),
        import('../../src/lib/documents/corpus-streamed-manifest.ts')]);
      const nodeStore=new PostgresCorpusBuildStore(operator,{env:fixture.env}),members=[];let afterDocumentId;
      do{const page=await nodeStore.readMembers({...input,afterDocumentId,limit:200});members.push(...page.items);afterDocumentId=page.nextAfter??undefined;}while(afterDocumentId);
      const consume=async(limit)=>{const stream=createCorpusStreamedManifest({plan:input.plan,embedding:fixture.knowledge.config.embedding,members,shardId:shard});
        let cursor;do{const page=await nodeStore.readPreparedFeed({...input,shardId:shard,limit,cursor});
          for(const row of page.rows)stream.append(createCorpusPhysicalRow({plan:page.plan,embedding:page.embedding,shardId:shard,row,metadataFields:fixture.knowledge.config.metadata.fields}));
          cursor=page.nextCursor??undefined;
        }while(cursor);return stream.finish();};
      const physicalPacked=await consume(64),physicalSingle=await consume(1);assert.deepEqual(physicalPacked,physicalSingle);
      assert.equal(physicalPacked.rowCount,24);assert.equal(physicalPacked.providerDispatchAllowed,false);assert.equal(physicalPacked.physicalDeletionAuthorized,false);
      assert.ok(Buffer.byteLength(JSON.stringify(physicalPacked))<4096);report.verified.realNodeFeedPhysicalManifestParity=true;report.physicalManifestDigest=physicalPacked.manifestDigest;
      report.stage='cursor-and-lease-rejection';
      for(const cursor of [{...first.nextCursor,corpusId:'foreign'},{...first.nextCursor,attemptId:randomUUID()},
        {...first.nextCursor,planDigest:'sha256:'+'f'.repeat(64)},{...first.nextCursor,limit:1},
        {...first.nextCursor,shardId:emptyShard},{...first.nextCursor,afterChunkIndex:1000},{...first.nextCursor,extra:true},
        {...first.nextCursor,afterChunkIndex:'0'}])await assert.rejects(feed(input,shard,64,cursor),error=>error.code==='22023');
      await assert.rejects(feed({...input,token:randomUUID()},shard),error=>error.code==='P0001');
      await assert.rejects(feed({...input,fence:'2'},shard),error=>error.code==='P0001');
      await assert.rejects(feed({...input,requestId:randomUUID()},shard),error=>error.code==='P0002');
      await operator.query('begin isolation level repeatable read');try{await assert.rejects(feed(input,shard),error=>error.code==='55000');}finally{await operator.query('rollback');}
      await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[input.requestId]);
      await assert.rejects(feed(input,shard,64,first.nextCursor),error=>error.code==='P0001');
      report.verified.cursorBindingAndDatabaseLease=true;report.verified.readCommittedRequired=true;
      report.stage='reclaim-and-old-cursor';
      const replacement=await call('rag_claim_corpus_build',[input.requestId,scope.tenantId,scope.corpusId,input.fence,300]);
      const reclaimed={...input,token:replacement.lease.token,fence:replacement.lease.fence};
      reclaimed.plan=await call('rag_prepare_corpus_shard_intents',[input.requestId,scope.tenantId,scope.corpusId,reclaimed.token,reclaimed.fence]);
      await assert.rejects(feed(reclaimed,shard,64,first.nextCursor),error=>error.code==='22023');
      await assert.rejects(feed(input,shard),error=>error.code==='P0001');report.verified.oldCursorRejectedAfterReclaim=true;
      report.stage='expiry-during-page';const timed=await newLease();
      await db.query("update corpus_build_requests set lease_expires_at=clock_timestamp()+interval '2 seconds' where request_id=$1 returning lease_expires_at",[timed.requestId]);
      let blockedPage;
      await peer.query('begin');try{
        await peer.query('lock table document_publication_asset_chunks in access exclusive mode');
        blockedPage=feed(timed,shard);blockedPage.catch(()=>{});let blocked=false;
        for(let i=0;i<50;i++){await db.query('select pg_stat_clear_snapshot()');
          const state=(await db.query("select exists(select 1 from pg_stat_activity where usename=$1 and wait_event_type='Lock' and query like '%rag_read_corpus_prepared_feed%') blocked",[role])).rows[0];
          if(state.blocked){blocked=true;break;}await delay(20);}
        assert.equal(blocked,true);await peer.query('select pg_sleep(2.1)');await peer.query('commit');
      }catch(error){await peer.query('rollback');await blockedPage?.catch(()=>{});throw error;}
      await assert.rejects(blockedPage,error=>error.code==='P0001');report.verified.expiryDuringPageRejected=true;
      report.stage='metadata-lock-and-drift';input=await newLease();
      await peer.query('begin');try{
        await peer.query('update document_assets set metadata=metadata where tenant_id=$1 and corpus_id=$2',[scope.tenantId,scope.corpusId]);
        await assert.rejects(feed(input,shard),error=>error.code==='55P03');
      }finally{await peer.query('rollback');}
      await feed(input,shard);
      await db.query("update document_assets set metadata=jsonb_set(metadata,'{operator_note}','\"changed\"') where tenant_id=$1 and corpus_id=$2",[scope.tenantId,scope.corpusId]);
      await assert.rejects(feed(input,shard),error=>error.code==='P0038');report.verified.legacyWriterLockAndMetadataDrift=true;
      report.stage='chunk-gap-corruption-and-oversize';input=await newLease();
      const documentId=fixture.docs[0].documentId,generation=fixture.docs[0].attempt.generation;
      const original=(await db.query('select payload from document_publication_asset_chunks where tenant_id=$1 and corpus_id=$2 and document_id=$3 and generation=$4 and chunk_index=0',
        [scope.tenantId,scope.corpusId,documentId,generation])).rows[0].payload;
      const replace=async(payload)=>{await db.query('delete from document_publication_asset_chunks where tenant_id=$1 and corpus_id=$2 and document_id=$3 and generation=$4 and chunk_index=0',[scope.tenantId,scope.corpusId,documentId,generation]);
        if(payload)await db.query('insert into document_publication_asset_chunks(tenant_id,corpus_id,document_id,generation,chunk_index,payload) values($1,$2,$3,$4,0,$5)',[scope.tenantId,scope.corpusId,documentId,generation,payload]);};
      try{await replace(null);await assert.rejects(feed(input,shard),error=>error.code==='P0038');
        await replace({...original,content:'corrupt'});await assert.rejects(feed(input,shard),error=>error.code==='P0038');
        await replace({...original,padding:'x'.repeat(262144)});await assert.rejects(feed(input,shard),error=>error.code==='54000');
      }finally{await replace(original);}
      assert.equal((await feed(input,shard)).rows[0].logicalChunkId,packed.rows[0].logicalChunkId);
      Object.assign(report.verified,{chunkDeletionRejected:true,payloadCorruptionRejected:true,legacyOversizedItemRejected:true});
      report.stage='whole-membership-drift';input=await newLease();
      const added=await seedCorpusBuildFixture(db,{scope,documentIds:['newly-published']});
      await assert.rejects(feed(input,shard),error=>error.code==='P0038');
      input=await newLease();const addedDoc=added.docs[0].documentId;
      const head=(await db.query('select revision::text from document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id=$3',[scope.tenantId,scope.corpusId,addedDoc])).rows[0];
      await db.query('select rag_request_publication_withdrawal($1,$2,$3,$4,$5,$6,$7,$8)',
        [randomUUID(),scope.tenantId,scope.corpusId,addedDoc,head.revision,'feed-fixture','revoke',['trusted','reviewed','external','quarantined']]);
      await assert.rejects(feed(input,shard),error=>error.code==='P0038');report.verified.newAndRevokedMemberOutsidePageRejected=true;
      report.stage='bounded-live-headers';input=await newLease();
      // Disaster fixture only: inconsistent historical live heads are ineligible.
      // The source port must enforce its scan budget before traversing arbitrary history.
      await db.query('begin');try{
        await db.query('alter table document_publication_heads disable trigger publication_resource_head_root');
        await db.query(`insert into document_assets(tenant_id,corpus_id,external_document_id,original_name,content_type,source_hash,metadata)
          select $1,$2,'legacy-ineligible-'||n,'legacy.txt','text/plain','legacy-fixture-hash-'||n,'{"retrieval_enabled":false}'::jsonb from generate_series(1,1000) n`,[scope.tenantId,scope.corpusId]);
        await db.query(`insert into document_publication_heads(tenant_id,corpus_id,document_id,generation,revision)
          select $1,$2,'legacy-ineligible-'||n,1,1 from generate_series(1,1000) n`,[scope.tenantId,scope.corpusId]);
        await db.query(`insert into document_publication_collection_reservations(physical_collection)
          select 'feed_disaster_'||$1||'_'||n from generate_series(1,1000) n`,[suffix]);
        await db.query(`insert into document_publication_attempts(tenant_id,corpus_id,document_id,generation,idempotency_key,
          content_version,manifest_digest,physical_collection,required_providers,status,expected_revision)
          select $1,$2,'legacy-ineligible-'||n,1,'legacy-'||n,$3,$3,'feed_disaster_'||$4||'_'||n,
            array['milvus','elasticsearch'],'published',1 from generate_series(1,1000) n`,[scope.tenantId,scope.corpusId,'sha256:'+'a'.repeat(64),suffix]);
        await db.query("update document_publication_heads set active_generation=1 where tenant_id=$1 and corpus_id=$2 and document_id like 'legacy-ineligible-%'",[scope.tenantId,scope.corpusId]);
        await db.query('set constraints all immediate');
        await db.query('alter table document_publication_heads enable trigger publication_resource_head_root');await db.query('commit');
      }catch(error){await db.query('rollback');throw error;}
      try{
        const headsPlan=(await db.query(`explain(analyze,buffers,format json) select x.* from document_publication_heads x
          where(x.tenant_id,x.corpus_id)=($1,$2) and not x.revoked and x.active_generation is not null
          order by x.document_id collate "C" limit 1001 for share nowait`,[scope.tenantId,scope.corpusId])).rows[0]['QUERY PLAN'];
        report.liveHeaderPlan=explain(headsPlan);assert.ok(report.liveHeaderPlan.some(node=>node.index==='document_publication_heads_live_corpus_feed'));
        await assert.rejects(feed(input,shard),error=>error.code==='54000');
      }
      finally{await db.query("delete from document_publication_heads where tenant_id=$1 and corpus_id=$2 and document_id like 'legacy-ineligible-%'",[scope.tenantId,scope.corpusId]);
        await db.query("delete from document_assets where tenant_id=$1 and corpus_id=$2 and external_document_id like 'legacy-ineligible-%'",[scope.tenantId,scope.corpusId]);}
      report.verified.liveHeaderAdmissionBudget=true;
      report.stage='utf8-multiple-document-boundaries';
      const sameShardIds=['A-feed-','中文😀-'].map(prefix=>{for(let n=0;;n++){const value=prefix+n;if(corpusBuildShardId(value)===shard)return value;}});
      await seedCorpusBuildFixture(db,{scope,documentIds:sameShardIds});input=await newLease();
      const multi=await collect(input,shard,64),orderedIds=[fixture.docs[0].documentId,...sameShardIds].sort((left,right)=>Buffer.compare(Buffer.from(left),Buffer.from(right)));
      assert.deepEqual(multi.rows.map(row=>[row.member.documentId,row.payload.chunkIndex]),orderedIds.flatMap(documentId=>
        Array.from({length:documentId===fixture.docs[0].documentId?24:1},(_,index)=>[documentId,index])));
      members.splice(0,members.length);afterDocumentId=undefined;
      do{const page=await nodeStore.readMembers({...input,afterDocumentId,limit:200});members.push(...page.items);afterDocumentId=page.nextAfter??undefined;}while(afterDocumentId);
      const multiPacked=await consume(64),multiSingle=await consume(1);assert.deepEqual(multiPacked,multiSingle);assert.equal(multiPacked.rowCount,26);
      report.verified.utf8DocumentBoundariesAndStreamParity=true;
      report.stage='configuration-drift';input=await newLease();let state=await fixture.configStore.getState(scope);
      const config=structuredClone(state.active.config);config.answer.contextTokenBudget++;
      state=await fixture.configStore.saveDraft(scope,{expectedVersion:state.version,config,actorId:'feed-fixture',source:'manual'});
      await fixture.configStore.activate(scope,{expectedVersion:state.version,draftRevision:state.draft.revision,actorId:'feed-fixture'});
      await assert.rejects(feed(input,shard),error=>error.code==='P0039');report.verified.configurationDriftRejected=true;
      report.stage='private-grants';
      const rights=(await db.query(`select bool_and(not has_function_privilege($1,to_regprocedure(s),'EXECUTE')) app_denied,
        bool_and(not exists(select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where p.oid=to_regprocedure(s) and a.grantee=0 and a.privilege_type='EXECUTE')) public_denied from unnest($2::text[]) s`,[appRole,[entry,helper]])).rows[0];
      assert.deepEqual(rights,{app_denied:true,public_denied:true});
      await assert.rejects(operator.query('select rag_assert_corpus_feed_headers(null::public.corpus_build_requests)'),error=>error.code==='42501');
      await assert.rejects(operator.query('select payload from document_publication_asset_chunks'),error=>error.code==='42501');
      await db.query(`set role "${appRole}"`);try{await assert.rejects(feed(input,shard,64,null,db),error=>error.code==='42501');}finally{await db.query('reset role');}
      report.verified.onlyPrivateEntryGranted=true;report.status='passed';report.pages=packed.pages;report.rows=packed.rows.length;
    }catch(error){primaryError=error;report.status='failed';report.error={name:error.name,message:error.message,code:error.code};throw error;}
    finally{
      try{await cleanupPreparedFeedDrill({clients:[db,operator,peer],containerId:id,containerName:name,envPath,reportPath,report,docker});}
      catch(error){if(!primaryError)throw error;}
      process.stdout.write(JSON.stringify({preparedFeedDrill:report.status,reportPath})+'\n');
    }
  });
