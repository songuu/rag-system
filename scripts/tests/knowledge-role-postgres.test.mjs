import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  assertKnowledgeRoleContainer, validateKnowledgeRoleAccess,
  validateKnowledgeRoleDirectory, startKnowledgeRolePostgres, createKnowledgeRoleQueryClient,
  validateKnowledgeRoleDockerEndpoint, resolveKnowledgeRoleDockerEndpoint,
  cleanupKnowledgeRoleContainer,
  validateKnowledgeRoleMigrations,
} from './knowledge-role-postgres.mjs';

const root=process.cwd(), temporaryRoot=path.resolve(root,'.codex-tmp');
const nonce='0123456789abcdef', containerId='a'.repeat(64);
const expected={nonce,containerId,containerName:'rag-t10c2-pg-'+nonce,database:'rag_auth_test_t10c2_'+nonce,imageId:'sha256:'+'b'.repeat(64)};
const inspection=()=>({Id:containerId,Name:'/'+expected.containerName,Image:expected.imageId,
  Labels:{'rag.acceptance':'t10c2','rag.acceptance.run':nonce},AutoRemove:true,
  Tmpfs:{'/var/lib/postgresql/data':'rw,size=512m'},
  Ports:{'5432/tcp':[{HostIp:'127.0.0.1',HostPort:'54321'}]}});

test('migration guard accepts only the fixed57 set ending0057',()=>{
  const migrations=count=>Array.from({length:count},(_,index)=>({version:String(index+1).padStart(4,'0')}));
  const accepted=migrations(57);
  assert.equal(validateKnowledgeRoleMigrations(accepted),accepted);
  const wrongLast=migrations(57);wrongLast[56]={version:'0056'};
  for(const invalid of [migrations(56),migrations(58),wrongLast,[],null]) {
    assert.throws(()=>validateKnowledgeRoleMigrations(invalid),{code:'T10C2_PG_MIGRATION_SET_INVALID'});
  }
});

async function ownedDirectory(t) {
  await mkdir(temporaryRoot,{recursive:true});
  const directory=await mkdtemp(path.join(temporaryRoot,'t10c2-browser-guard-'));
  t.after(async()=>{
    const target=path.resolve(directory);
    assert.equal(path.dirname(target),temporaryRoot);
    assert.match(path.basename(target),/^t10c2-browser-guard-[A-Za-z0-9]+$/);
    await rm(target,{recursive:true,force:true});
  });
  return directory;
}

test('directory guard accepts only an existing owned acceptance directory',async t=>{
  const directory=await ownedDirectory(t);
  assert.equal(await validateKnowledgeRoleDirectory(directory),directory);
  for(const invalid of [root,temporaryRoot,path.join(temporaryRoot,'auth-t03'),path.join(temporaryRoot,'t10c2-browser-nonexistent-'+randomBytes(4).toString('hex'))]) {
    await assert.rejects(validateKnowledgeRoleDirectory(invalid),{code:'T10C2_PG_DIRECTORY_INVALID'});
  }
  const file=path.join(directory,'not-a-directory');await writeFile(file,'fixture');
  await assert.rejects(validateKnowledgeRoleDirectory(file),{code:'T10C2_PG_DIRECTORY_INVALID'});
});

test('starter rejects invalid options before any Docker or database operation',async()=>{
  for(const options of [undefined,null,{}, {directory:root}, {directory:root,databaseUrl:'postgresql://credential@remote/production'}]) {
    await assert.rejects(startKnowledgeRolePostgres(options),error=>['T10C2_PG_OPTIONS_INVALID','T10C2_PG_DIRECTORY_INVALID'].includes(error.code));
  }
});

test('container ownership guard binds ID, image, run label, name, tmpfs and loopback port',()=>{
  assert.equal(assertKnowledgeRoleContainer(inspection(),expected),54321);
  const changes=[
    value=>{value.Id='c'.repeat(64);},value=>{value.Name='/unrelated-container';},
    value=>{value.Image='sha256:'+'c'.repeat(64);},
    value=>{value.Labels['rag.acceptance']='another-task';},
    value=>{value.Labels['rag.acceptance.run']='fedcba9876543210';},
    value=>{value.AutoRemove=false;},value=>{value.Tmpfs={};},
    value=>{value.Ports['5432/tcp'][0].HostIp='0.0.0.0';},
    value=>{value.Ports['5432/tcp'][0].HostPort='0';},
    value=>{value.Ports['5432/tcp'].push({HostIp:'::',HostPort:'54321'});},
  ];
  for(const change of changes){const value=inspection();change(value);assert.throws(()=>assertKnowledgeRoleContainer(value,expected),{code:'T10C2_PG_CONTAINER_OWNERSHIP_INVALID'});}
  for(const invalid of [null,[],{}, {...expected,database:'production'}]) {
    if(invalid===null||Array.isArray(invalid)||!('database' in invalid))assert.throws(()=>assertKnowledgeRoleContainer(invalid,expected),{code:'T10C2_PG_CONTAINER_OWNERSHIP_INVALID'});
    else assert.throws(()=>assertKnowledgeRoleContainer(inspection(),invalid),{code:'T10C2_PG_CONTAINER_OWNERSHIP_INVALID'});
  }
});

test('access control accepts only known accounts and fixed-scope grant/revoke operations',()=>{
  const grant={account:'alice',action:'grant',corpusId:'corpus-a',role:'viewer'};
  assert.deepEqual(validateKnowledgeRoleAccess(grant),grant);
  assert.notEqual(validateKnowledgeRoleAccess(grant),grant);
  assert.deepEqual(validateKnowledgeRoleAccess({account:'member',action:'revoke',corpusId:'corpus-b'}),{account:'member',action:'revoke',corpusId:'corpus-b'});
  for(const action of ['disable','enable'])assert.deepEqual(validateKnowledgeRoleAccess({account:'bob',action}),{account:'bob',action});
  const invalid=[null,[],{}, {...grant,account:'__proto__'}, {...grant,account:'foreign'},
    {...grant,corpusId:'foreign'}, {...grant,role:['admin']}, {...grant,role:'owner'},
    {...grant,role:'system-administrator'}, {...grant,systemAdministrator:true},
    {...grant,tenantId:'foreign'}, {...grant,action:'delete'},
    {account:'bob',action:'revoke',corpusId:'corpus-a',role:'admin'},
    {account:'bob',action:'disable',corpusId:'corpus-a'},
    {account:'bob',action:'enable',role:'admin'}];
  for(const input of invalid)assert.throws(()=>validateKnowledgeRoleAccess(input),{code:'T10C2_PG_ACCESS_INVALID'});
});

test('transaction adapter rolls back and preserves the original business conflict',async()=>{
  const commands=[],conflict=Object.assign(new Error('Safe conflict'),{code:'KNOWLEDGE_CONFIG_CONFLICT'});
  let released=0;
  const client=createKnowledgeRoleQueryClient({async connect(){return {async query(text){commands.push(text);return {rows:[],rowCount:0};},release(){released++;}};}},()=>true);
  await assert.rejects(client.withTransaction('configuration compare-and-swap',async()=>{throw conflict;}),error=>error===conflict);
  assert.deepEqual(commands,['begin','rollback']);assert.equal(released,1);
});

test('query adapter keeps the SQLSTATE and removes unsafe driver error context',async()=>{
  const client=createKnowledgeRoleQueryClient({async query(){throw Object.assign(new Error('PRIVATE_CONNECTION_DETAILS'),{code:'42501',detail:'PRIVATE_PARAMETER'});}},()=>true);
  await assert.rejects(client.query('fixture permission denial'),error=>{
    assert.equal(error.code,'42501');assert.ok(!error.message.includes('PRIVATE_'));assert.equal(error.cause,undefined);assert.equal(error.detail,undefined);return true;
  });
  const closed=createKnowledgeRoleQueryClient({},()=>false);
  await assert.rejects(closed.query('select 1'),{code:'T10C2_PG_CLOSED'});
});

test('Docker endpoint guard accepts only a Windows-local named pipe',()=>{
  const local='npipe:////./pipe/dockerDesktopLinuxEngine';
  assert.equal(validateKnowledgeRoleDockerEndpoint(local),local);
  for(const endpoint of ['tcp://127.0.0.1:2375','tcp://production.internal:2375','ssh://operator@host',
    'npipe:////production/pipe/docker_engine','npipe:////./pipe/docker_engine?secret=x',
    'npipe://user:secret@/pipe/docker_engine','unix:///var/run/docker.sock','',null,[]]) {
    assert.throws(()=>validateKnowledgeRoleDockerEndpoint(endpoint),{code:'T10C2_PG_DOCKER_ENDPOINT_INVALID'});
  }
});

test('Docker context overrides host; a selected remote endpoint is never silently replaced',async()=>{
  const local='npipe:////./pipe/dockerDesktopLinuxEngine',calls=[];
  const inspect=async name=>{calls.push(name);return local;};
  assert.equal(await resolveKnowledgeRoleDockerEndpoint({DOCKER_CONTEXT:'desktop-linux',DOCKER_HOST:'ssh://private@remote'},inspect),local);
  assert.deepEqual(calls,['desktop-linux']);calls.length=0;
  assert.equal(await resolveKnowledgeRoleDockerEndpoint({DOCKER_HOST:local},inspect),local);assert.deepEqual(calls,[]);
  assert.equal(await resolveKnowledgeRoleDockerEndpoint({},inspect),local);assert.deepEqual(calls,[undefined]);
  await assert.rejects(resolveKnowledgeRoleDockerEndpoint({DOCKER_HOST:'tcp://remote:2375'},inspect),{code:'T10C2_PG_DOCKER_ENDPOINT_INVALID'});
  await assert.rejects(resolveKnowledgeRoleDockerEndpoint({DOCKER_CONTEXT:'remote-context',DOCKER_HOST:local},async()=> 'ssh://private@remote'),{code:'T10C2_PG_DOCKER_ENDPOINT_INVALID'});
});

test('cleanup does not touch Docker before creation was attempted',async()=>{
  const calls=[];
  const result=await cleanupKnowledgeRoleContainer({expected:{...expected,containerId:null},creationAttempted:false,
    docker:async(...args)=>{calls.push(args);throw new Error('Docker must not be called');}});
  assert.equal(result.containerRemoved,true);assert.equal(result.cleanupConfirmed,true);assert.equal(result.creationOutcome,'not-attempted');assert.deepEqual(calls,[]);
});

test('lost create stdout plus unavailable daemon or inspect remains unconfirmed',async()=>{
  for(const brokenCommand of ['ps','inspect']) {
    const calls=[];
    await assert.rejects(cleanupKnowledgeRoleContainer({expected:{...expected,containerId:null},creationAttempted:true,
      docker:async(command,...args)=>{calls.push([command,...args]);if(command===brokenCommand)throw new Error('PRIVATE_DOCKER_DETAILS');return containerId;}}),error=>{
      assert.equal(error.code,'T10C2_PG_CLEANUP_UNCONFIRMED');assert.equal(error.cleanupConfirmed,false);assert.ok(!error.message.includes('PRIVATE_'));return true;
    });
    assert.ok(calls.every(([command])=>command!=='rm'));
  }
});

test('a successful name inventory can prove lost-create absence without deleting anything',async()=>{
  const calls=[];
  const result=await cleanupKnowledgeRoleContainer({expected:{...expected,containerId:null},creationAttempted:true,
    docker:async(...args)=>{calls.push(args);return '';}});
  assert.equal(result.containerRemoved,true);assert.equal(result.cleanupConfirmed,true);assert.equal(result.creationOutcome,'confirmed-absent');
  assert.equal(calls.length,1);assert.equal(calls[0][0],'ps');assert.ok(calls[0].includes('name=^/'+expected.containerName+'$'));
});

test('lost-create recovery verifies ID labels image and name before removal by ID',async()=>{
  const calls=[];let present=true,verifiedBeforeDrain=false;
  const target={...expected,containerId:null};
  const result=await cleanupKnowledgeRoleContainer({expected:target,creationAttempted:true,
    beforeRemoval:async id=>{assert.equal(id,containerId);verifiedBeforeDrain=true;},
    docker:async(command,...args)=>{
      calls.push([command,...args]);
      if(command==='ps')return present?containerId:'';
      if(command==='inspect')return JSON.stringify(inspection());
      assert.equal(command,'rm');assert.ok(verifiedBeforeDrain);assert.deepEqual(args,['-f',containerId]);present=false;return containerId;
    }});
  assert.equal(result.containerRemoved,true);assert.equal(result.cleanupConfirmed,true);assert.equal(target.containerId,containerId);
  assert.ok(calls.filter(([command])=>command==='inspect').length>=2);
  assert.equal(calls.filter(([command])=>command==='rm').length,1);
});

test('foreign recovered ownership and failures after known-ID discovery cannot claim removal',async()=>{
  for(const scenario of ['foreign','known-id-daemon','remove-unavailable']) {
    const calls=[],target={...expected,containerId:scenario==='foreign'?null:containerId};
    await assert.rejects(cleanupKnowledgeRoleContainer({expected:target,creationAttempted:true,
      docker:async(command,...args)=>{
        calls.push([command,...args]);
        if(scenario==='known-id-daemon'&&command==='ps')throw new Error('Daemon unavailable');
        if(command==='ps')return containerId;
        if(command==='inspect'){const actual=inspection();if(scenario==='foreign')actual.Labels['rag.acceptance.run']='foreign';return JSON.stringify(actual);}
        throw new Error('Removal outcome unknown');
      }}),error=>error.code==='T10C2_PG_CLEANUP_UNCONFIRMED'&&error.cleanupConfirmed===false);
    if(scenario!=='remove-unavailable')assert.ok(calls.every(([command])=>command!=='rm'));
    if(scenario==='foreign')assert.equal(target.containerId,null);
  }
});
