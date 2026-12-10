import {randomBytes,randomUUID,createHash} from 'node:crypto';
import pg from 'pg';
import {grantCorpusTrustedSealCoordinatorRole} from '../migrate-postgres.mjs';
import {withCorpusProviderDispatchFixture} from './corpus-provider-dispatch-fixture.mjs';

export const trustedSealSha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
export const TRUSTED_SEAL_MUTATION='rag_corpus_trusted_seal(uuid,text,text,uuid,bigint,integer,uuid,text,jsonb)';
export const TRUSTED_SEAL_READ='rag_read_corpus_trusted_seal(uuid,text,text,bigint,integer)';

/** SQL-only authority fixture. It never claims external RBAC or RPC drainage. */
export async function withCorpusTrustedSealFixture(run,{chunks=6}={}){
 return withCorpusProviderDispatchFixture(async ctx=>run(await createCorpusTrustedSealContext(ctx)),{chunks});
}

/** Reuses a caller-owned isolated PG context, including verified backend identity. */
export async function createCorpusTrustedSealContext(ctx){
  const suffix=randomBytes(6).toString('hex'),role='seal_coordinator_'+suffix,password=randomBytes(32).toString('hex');
  await ctx.db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);
  await grantCorpusTrustedSealCoordinatorRole(ctx.db,role);
  const coordinatorOptions={...ctx.options,user:role,password};
  const coordinator=new pg.Client(coordinatorOptions),peerCoordinator=new pg.Client(coordinatorOptions);
  ctx.addClient(coordinator);ctx.addClient(peerCoordinator);await coordinator.connect();await peerCoordinator.connect();
  ctx.report.profile='t08-trusted-seal-pg/v1';ctx.report.syntheticCoordinatorEvidence=true;
  const backends={};
  for(const provider of ['milvus','elasticsearch']){
   const existing=(await ctx.db.query('select backend_id::text "backendId",backend_identity "backendIdentity" from publication_resource_backends where provider=$1 and verified',[provider])).rows[0];
   backends[provider]=existing??await ctx.attest(provider,'test-coordinator-'+provider+':'+suffix);
  }
  const configurationDigest=trustedSealSha('trusted-fixture-config:'+suffix);
  const openBody={configurationDigest,providers:['milvus','elasticsearch'].map(provider=>({provider,...backends[provider],adminUsername:provider==='milvus'?'root':'elastic'}))};
  const action=async(input,secret,action,body,client=coordinator)=>(await client.query(`select public.rag_corpus_trusted_seal($1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7::uuid,$8,$9::jsonb) result`,
   [input.requestId,ctx.scope.tenantId,ctx.scope.corpusId,input.token??null,input.fence,input.shardId,secret,action,JSON.stringify(body)])).rows[0].result;
  const read=async(input,client=coordinator)=>(await client.query('select public.rag_read_corpus_trusted_seal($1::uuid,$2,$3,$4::bigint,$5::integer) result',
   [input.requestId,ctx.scope.tenantId,ctx.scope.corpusId,input.fence,input.shardId])).rows[0].result;
  const newAttempt=async()=>{const input=await ctx.newLease(),secret=randomUUID(),receipt=await action(input,secret,'open',openBody);return {input,secret,receipt};};
  const event=async(attempt,provider,kind)=>{
   const state=await read(attempt.input),p=state.providers.find(p=>p.provider===provider),sequence=p.eventCount+1,eventDigest=trustedSealSha(provider+':'+sequence+':'+kind);
   const body={provider,sequence,kind,eventDigest};await action(attempt.input,attempt.secret,'begin_event',body);
   return action(attempt.input,attempt.secret,'ack_event',{provider,sequence,eventDigest,acknowledgementDigest:trustedSealSha('event-ack:'+eventDigest)});
  };
  const provision=async(attempt,provider)=>{
   const kinds=provider==='milvus'?['create_writer_role','create_writer_user','assign_writer_role','grant_writer','create_observer_role','create_observer_user','assign_observer_role','grant_observer']:
    ['create_writer_role','create_writer_user','create_observer_role','create_observer_user'];
   for(const kind of kinds)await event(attempt,provider,kind);
  };
  let nextResource=9200000;
  const completeWriter=async(attempt,provider)=>{
   const {corpusBuildFrameHash}=await import('../../src/lib/documents/corpus-build-protocol.ts');
   const owner=randomUUID(),input=attempt.input;let state=await ctx.action(input,provider,owner,'open',backends[provider]);
   const resourceId=provider==='milvus'?String(++nextResource):'fixture-'+randomUUID().replaceAll('-','');let sequence=0;
   const command=async(kind,rows=[])=>{
    sequence++;const body={sequence,kind,commandDigest:trustedSealSha(provider+':'+kind+':'+sequence+':'+resourceId),rowCount:rows.length,encodedBytes:100000,
     first:rows.length?{documentId:rows[0].member.documentId,chunkIndex:rows[0].payload.chunkIndex}:null,
     last:rows.length?{documentId:rows.at(-1).member.documentId,chunkIndex:rows.at(-1).payload.chunkIndex}:null,
     sourceBatchDigest:rows.length?corpusBuildFrameHash(['corpus-dispatch-source-batch/v1',state.operation.operationId,String(sequence),String(rows.length),
      ...rows.flatMap(row=>[row.member.documentId,row.member.documentGeneration,String(row.payload.chunkIndex),row.sourceDescriptorDigest])]):null};
    await ctx.action(input,provider,owner,'begin',body);
    state=await ctx.action(input,provider,owner,'ack',{sequence,commandDigest:body.commandDigest,resourceId,acknowledgementDigest:trustedSealSha('writer-ack:'+body.commandDigest)});
   };
   await command('create');if(provider==='milvus')await command('index');
   let cursor=null;do{const page=(await ctx.operator.query('select rag_read_corpus_prepared_feed($1,$2,$3,$4,$5,$6,64,$7) result',
    [input.requestId,ctx.scope.tenantId,ctx.scope.corpusId,input.token,input.fence,input.shardId,cursor])).rows[0].result;
    await command('insert',page.rows);cursor=page.nextCursor;}while(cursor);
   if(provider==='milvus'){await command('flush');await command('load');}else{await command('refresh');await command('write_block');}
   await action(input,attempt.secret,'written',{provider,resourceId});return state.operation;
  };
  const drain=async(attempt,provider,resourceId)=>{
   const kinds=provider==='milvus'?['revoke_writer','remove_writer_role','delete_writer_user','drop_writer_role']:['disable_writer','delete_writer_user','drop_writer_role'];
   for(const kind of kinds)await event(attempt,provider,kind);
   return action(attempt.input,attempt.secret,'drained',{provider,resourceId,writerSettlementDigest:trustedSealSha('settled:'+resourceId),writerFenceDigest:trustedSealSha('fenced:'+resourceId),isolationDigest:trustedSealSha('isolation:'+resourceId)});
  };
  const retire=async(attempt,provider)=>{for(const kind of ['retire_observer_user','retire_observer_role'])await event(attempt,provider,kind);};
  const sealBody=async attempt=>{const state=await read(attempt.input);return {manifestDigest:trustedSealSha('fixture-manifest:'+attempt.input.requestId),rowCount:state.expectedRowCount,
   providers:state.providers.map(p=>({provider:p.provider,resourceId:p.resourceId,schemaDigest:trustedSealSha('schema:'+p.provider),readbackDigest:trustedSealSha('readback:'+p.resourceId),isolationDigest:p.isolationDigest}))};};
  const seedSealedAttempt=async()=>{const attempt=await newAttempt();
   for(const provider of ['milvus','elasticsearch']){await provision(attempt,provider);const op=await completeWriter(attempt,provider);await drain(attempt,provider,op.resourceId);await retire(attempt,provider);}
   const body=await sealBody(attempt),receipt=await action(attempt.input,attempt.secret,'seal',body);return {...attempt,body,receipt};};
  return {...ctx,dispatchAction:ctx.action,coordinator,peerCoordinator,coordinatorOptions,coordinatorRole:role,backends,openBody,action,read,newAttempt,event,provision,completeWriter,drain,retire,sealBody,seedSealedAttempt};
}

/** Synthetic metadata only: real authenticated provider evidence is tested elsewhere. */
export async function seedTrustedSealMetadata(ctx){
 const trusted=await createCorpusTrustedSealContext(ctx),seed=await trusted.seedSealedAttempt();
 return {...seed,readKey:{requestId:seed.input.requestId,tenantId:ctx.scope.tenantId,corpusId:ctx.scope.corpusId,buildFence:seed.input.fence,shardId:seed.input.shardId},trusted};
}
