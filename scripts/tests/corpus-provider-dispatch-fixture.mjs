import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import pg from 'pg';
import {runMigrationSession,grantCorpusBuildOperatorRole} from '../migrate-postgres.mjs';
import {createPrivateDirectory} from '../lib/rag-backup-state.mjs';
import {seedPreparedFeedFixture} from './corpus-prepared-feed-fixture.mjs';
import {cleanupPreparedFeedDrill} from './corpus-prepared-feed-cleanup.mjs';

/** Caller-owned callback receives test credentials in memory only. All resources
 * are this fixture's temporary no-volume PG container, never a business DB. */
export async function withCorpusProviderDispatchFixture(run,{chunks=24,metadataFields,preparationSettings,embeddingSettings}={}) {
  const suffix=randomBytes(8).toString('hex'),name='rag-provider-dispatch-t08-'+suffix,database='rag_dispatch_test_'+suffix;
  const owner='dispatch_owner',password=randomBytes(32).toString('hex'),role='dispatch_operator_'+suffix;
  const rolePassword=randomBytes(32).toString('hex'),appRole='dispatch_app_'+suffix;
  const directory=path.resolve('.codex-tmp/t08-provider-dispatch-'+suffix),envPath=path.join(directory,'postgres.env');
  const reportPath=path.resolve('.codex-tmp/t08-provider-dispatch-drill-'+suffix+'.json');
  const report={profile:'t08-provider-dispatch-pg/v1',fixtureId:suffix,containerName:name,database,syntheticSqlSeals:true,providerCalls:0,modelCalls:0,verified:{}};
  const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',windowsHide:true,timeout:60000}).trim();
  const clients=[];let id,db,operator,peer,primaryError,value;
  await mkdir(path.dirname(directory),{recursive:true});await createPrivateDirectory(directory);
  try {
    await writeFile(envPath,`POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${database}\n`,{flag:'wx',mode:0o600});
    await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
    id=docker('run','--pull=never','--rm','-d','--name',name,'--env-file',envPath,'--publish','127.0.0.1:0:5432',
      '--tmpfs','/var/lib/postgresql/data:rw,size=512m','postgres:17-bookworm');assert.match(id,/^[a-f0-9]{64}$/);report.containerId=id;
    const ports=JSON.parse(docker('inspect',id,'--format','{{json .NetworkSettings.Ports}}'))['5432/tcp'];
    assert.equal(ports.length,1);assert.equal(ports[0].HostIp,'127.0.0.1');
    const options={host:'127.0.0.1',port:Number(ports[0].HostPort),database,user:owner,password,connectionTimeoutMillis:1000,statement_timeout:30000};
    for(let i=0;i<60;i++){const c=new pg.Client(options);try{await c.connect();db=c;clients.push(c);break;}catch{await c.end().catch(()=>{});await delay(200);}}assert.ok(db);
    report.stage='migrations';await db.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);
    report.migrations=(await runMigrationSession(db,{appRole})).applied.length;assert.ok(report.migrations>=41);
    await db.query(`create role "${role}" login password '${rolePassword}' nosuperuser nocreatedb nocreaterole noinherit`);
    await grantCorpusBuildOperatorRole(db,role);
    const operatorOptions={...options,user:role,password:rolePassword};
    operator=new pg.Client(operatorOptions);peer=new pg.Client(operatorOptions);clients.push(operator,peer);await operator.connect();await peer.connect();
    const scope={tenantId:'dispatch-t-'+suffix,corpusId:'dispatch-c-'+suffix};
    report.stage='real-preparation';const fixture=await seedPreparedFeedFixture(db,{scope,chunks,metadataFields,preparationSettings,embeddingSettings});
    const call=async(name,args,client=operator)=>(await client.query('select public.'+name+'('+args.map((_,index)=>'$'+(index+1)).join(',')+') as result',args)).rows[0].result;
    const newLease=async()=>{const binding={scope,requestId:randomUUID()};
      const knowledge=(await db.query('select rag_corpus_build_configuration($1,$2) result',[scope.tenantId,scope.corpusId])).rows[0].result;
      await call('rag_request_corpus_build',[binding.requestId,scope.tenantId,scope.corpusId,knowledge]);
      const lease=await call('rag_claim_corpus_build',[binding.requestId,scope.tenantId,scope.corpusId,'0',300]);
      const input={...binding,token:lease.lease.token,fence:lease.lease.fence};
      const plan=await call('rag_prepare_corpus_shard_intents',[binding.requestId,scope.tenantId,scope.corpusId,input.token,input.fence]);
      return {...input,plan,shardId:plan.shards.find(shard=>shard.chunkCount>0).shardId};};
    const attest=async(provider,identity)=>{const backend=(await db.query('select backend_id::text id from publication_resource_backends where provider=$1',[provider])).rows[0];
      await db.query('select rag_attest_publication_reference_backend($1,$2,$3,$4)',[provider,backend.id,identity,'sha256:'+'e'.repeat(64)]);
      return {backendId:backend.id,backendIdentity:identity};};
    const action=(input,provider,ownerToken,action,body,client=operator)=>call('rag_corpus_provider_dispatch',
      [input.requestId,scope.tenantId,scope.corpusId,input.token??null,input.fence,input.shardId,provider,ownerToken,action,body],client);
    const read=(input,provider,after=0,limit=100,client=operator)=>call('rag_read_corpus_provider_dispatch',
      [input.requestId,scope.tenantId,scope.corpusId,input.fence,input.shardId,provider,after,limit],client);
    value=await run({db,operator,peer,options,operatorOptions,scope,fixture,report,newLease,attest,action,read,
      appRole,operatorRole:role,addClient:client=>clients.push(client),reportPath});
    report.status='passed';
  }catch(error){primaryError=error;report.status='failed';report.error={name:error.name,code:error.code,message:error.message};throw error;}
  finally {
    try{await cleanupPreparedFeedDrill({clients,containerId:id,containerName:name,envPath,reportPath,report,docker});}
    catch(error){if(!primaryError)throw error;}
    process.stdout.write(JSON.stringify({providerDispatchDrill:report.status,reportPath})+'\n');
  }
  return {value,report,reportPath};
}
