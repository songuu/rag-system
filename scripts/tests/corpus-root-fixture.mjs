import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {grantCorpusRootPublisherRole,grantCorpusSharedReaderRole} from '../migrate-postgres.mjs';
import {withCorpusProviderDispatchFixture} from './corpus-provider-dispatch-fixture.mjs';
import {createCorpusTrustedSealContext} from './corpus-trusted-seal-fixture.mjs';

import {CORPUS_ROOT_PUBLISHER_FUNCTIONS as CORPUS_ROOT_ENTRIES,CORPUS_SHARED_READER_FUNCTIONS as CORPUS_SHARED_ENTRIES} from '../../src/lib/documents/corpus-root-protocol-sql.mjs';
export {CORPUS_ROOT_ENTRIES,CORPUS_SHARED_ENTRIES};

/** Reuses one caller-owned isolated PG. Evidence is synthetic; providerCalls stays zero. */
export async function createCorpusRootContext(ctx){
 const trusted=ctx.seedSealedAttempt?ctx:await createCorpusTrustedSealContext(ctx);
 const suffix=randomBytes(6).toString('hex'),publisherRole='root_publisher_'+suffix,sharedReaderRole='root_reader_'+suffix;
 const publisherPassword=randomBytes(32).toString('hex'),sharedReaderPassword=randomBytes(32).toString('hex');
 for(const[role,password,grant]of [[publisherRole,publisherPassword,grantCorpusRootPublisherRole],[sharedReaderRole,sharedReaderPassword,grantCorpusSharedReaderRole]]){
  await ctx.db.query(`create role "${role}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);await grant(ctx.db,role);
 }
 const publisherOptions={...ctx.options,user:publisherRole,password:publisherPassword},sharedReaderOptions={...ctx.options,user:sharedReaderRole,password:sharedReaderPassword};
 const publisher=new pg.Client(publisherOptions),peerPublisher=new pg.Client(publisherOptions),sharedReader=new pg.Client(sharedReaderOptions),peerReader=new pg.Client(sharedReaderOptions);
 for(const client of[publisher,peerPublisher,sharedReader,peerReader]){ctx.addClient(client);await client.connect();}
 const actor={actorId:randomUUID(),accessMode:'oidc',role:'owner',apiCredentialId:null};
 await ctx.db.query('insert into rag_auth_principals(id,issuer,subject) values($1,$2,$1)',[actor.actorId,'https://root-fixture.invalid']);
 await ctx.db.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$2,'owner')",[actor.actorId,ctx.scope.tenantId]);
 await ctx.db.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')",[actor.actorId,ctx.scope.tenantId,ctx.scope.corpusId]);
 const call=async(name,args,client)=>(await client.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') result',args)).rows[0].result;
 const scopeArgs=[ctx.scope.tenantId,ctx.scope.corpusId];
 const head=(identity=actor,client=publisher)=>call('rag_read_corpus_publication_head',[...scopeArgs,identity],client);
 const prepare=async(input,{operationId=randomUUID(),expected,selections,identity=actor,client=publisher}={})=>{
  const h=expected??await head(identity,client);const body={actor:identity,expected:{headRevision:h.headRevision,visibilityEpoch:h.visibilityEpoch,rootId:h.rootId},planDigest:input.plan.planDigest,shards:selections};
  return call('rag_prepare_corpus_publication',[operationId,input.requestId,...scopeArgs,input.token,input.fence,body],client);
 };
 const commit=(operation,input,client=publisher)=>call('rag_commit_corpus_publication',[operation.operationId,...scopeArgs,input.token,input.fence,operation.intentDigest],client);
 const readOperation=(operationId,client=publisher)=>call('rag_read_corpus_publication',[operationId,...scopeArgs],client);
 const view=(identity=actor,trust=['external'],client=sharedReader)=>call('rag_read_corpus_root_view',[...scopeArgs,identity,trust],client);
 const acquire=(view,{pinId=randomUUID(),secret=randomUUID(),identity=view.actor,trust=view.trust,client=sharedReader}={})=>call('rag_acquire_corpus_reader_pin',[pinId,secret,...scopeArgs,identity,trust,view],client).then(pin=>({pin,pinId,secret}));
 const readPin=({pinId,secret},current=true,client=sharedReader)=>call('rag_read_corpus_reader_pin',[pinId,secret,...scopeArgs,current],client);
 const finish=({pinId,secret},settled=true,client=sharedReader)=>call('rag_finish_corpus_reader_pin',[pinId,secret,...scopeArgs,settled],client);
 const seedSealForInput=async input=>{
  const attempt={input,secret:randomUUID()};attempt.receipt=await trusted.action(input,attempt.secret,'open',trusted.openBody);
  for(const provider of['milvus','elasticsearch']){await trusted.provision(attempt,provider);const op=await trusted.completeWriter(attempt,provider);await trusted.drain(attempt,provider,op.resourceId);await trusted.retire(attempt,provider);}
  const body=await trusted.sealBody(attempt);attempt.body=body;attempt.receipt=await trusted.action(input,attempt.secret,'seal',body);return attempt;
 };
 const seedPublishedRoot=async({input,selections,expected}={})=>{
  input??=await trusted.newLease();const attempts=[];
  if(!selections){selections=[];for(const shard of input.plan.shards.filter(x=>x.chunkCount>0)){const attempt=await seedSealForInput({...input,shardId:shard.shardId});attempts.push(attempt);selections.push({shardId:shard.shardId,kind:'seal',sealAttemptId:attempt.receipt.attempt.sealAttemptId});}}
  const prepared=await prepare(input,{selections,expected});const operation=await commit(prepared,input);return {input,selections,attempts,prepared,operation,root:operation.root};
 };
 ctx.report.profile='t08-corpus-root-pg/v1';ctx.report.syntheticCoordinatorEvidence=true;ctx.report.providerCalls=0;
 return {...trusted,publisherRole,sharedReaderRole,publisher,peerPublisher,sharedReader,peerReader,publisherOptions,sharedReaderOptions,actor,head,prepare,commit,readOperation,view,acquire,readPin,finish,seedSealForInput,seedPublishedRoot};
}
export function withCorpusRootFixture(run,options){return withCorpusProviderDispatchFixture(async ctx=>run(await createCorpusRootContext(ctx)),options);}


