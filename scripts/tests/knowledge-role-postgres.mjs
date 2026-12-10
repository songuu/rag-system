import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';
import { loadMigrations, runMigrationSession } from '../migrate-postgres.mjs';

const execute=promisify(execFile), image='postgres:17-bookworm';
const scope=Object.freeze({tenantId:'t10c2-browser-tenant',corpora:Object.freeze(['corpus-a','corpus-b'])});
const seeds=Object.freeze({alice:{displayName:'Alice',role:'admin'},bob:{displayName:'Bob',role:'admin'},
  member:{displayName:'Member',role:'member'},viewer:{displayName:'Viewer',role:'viewer'}});
const roles=['viewer','member','admin'];
const systemEnvironmentNames=new Set(['PATH','SYSTEMROOT','WINDIR','TEMP','TMP','COMSPEC','PATHEXT','SYSTEMDRIVE','APPDATA','LOCALAPPDATA','USERPROFILE','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','DOCKER_CONFIG']);
let typescriptResolutionInstalled=false;

function rejected(code) {const error=new Error(code);error.code=code;return error;}
function requireThat(condition,code){if(!condition)throw rejected(code);}
function plain(value){return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function safeFailure(stage,error) {
  const code=typeof error?.code==='string'&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:'UNAVAILABLE';
  const failure=new Error(`T10c2 isolated PostgreSQL failed during ${stage} (${code}).`);
  failure.code='T10C2_PG_FIXTURE_FAILURE';failure.stage=stage;
  if(error?.cleanupConfirmed===false)failure.cleanupConfirmed=false;
  return failure;
}
function databaseFailure(operation,error) {
  const code=typeof error?.code==='string'&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:'T10C2_PG_DRIVER_FAILURE';
  const failure=new Error(`Isolated PostgreSQL ${operation} failed (${code}).`);failure.code=code;return failure;
}

/** Accept the current contiguous migration baseline ending at 0057; byte and ledger checks remain separate. */
export function validateKnowledgeRoleMigrations(migrations) {
  requireThat(Array.isArray(migrations)&&migrations.length===57&&migrations.at(-1)?.version==='0057','T10C2_PG_MIGRATION_SET_INVALID');
  return migrations;
}

/** Resolve before any Docker call: neither another fixture nor a junction is an owned target. */
export async function validateKnowledgeRoleDirectory(directory) {
  const code='T10C2_PG_DIRECTORY_INVALID';
  requireThat(typeof directory==='string'&&directory.length>0,code);
  const intended=path.resolve(process.cwd(),'.codex-tmp'), candidate=path.resolve(directory);
  requireThat(path.dirname(candidate)===intended&&/^t10c2-browser-[A-Za-z0-9][A-Za-z0-9-]{0,79}$/.test(path.basename(candidate)),code);
  try {
    const [actualRoot,actualDirectory,information]=await Promise.all([realpath(intended),realpath(candidate),lstat(candidate)]);
    requireThat(information.isDirectory()&&!information.isSymbolicLink()&&path.dirname(actualDirectory)===actualRoot&&actualDirectory===candidate,code);
  } catch {throw rejected(code);}
  return candidate;
}

/** Selected inspect fields deliberately omit Config.Env and its generated password. */
function assertContainerIdentity(actual,expected) {
  const code='T10C2_PG_CONTAINER_OWNERSHIP_INVALID';
  requireThat(plain(actual)&&plain(expected),code);
  requireThat(/^[a-f0-9]{16}$/.test(expected.nonce)&&/^[a-f0-9]{64}$/.test(expected.containerId)
    &&expected.containerName==='rag-t10c2-pg-'+expected.nonce&&expected.database==='rag_auth_test_t10c2_'+expected.nonce
    &&/^sha256:[a-f0-9]{64}$/.test(expected.imageId),code);
  requireThat(actual.Id===expected.containerId&&actual.Name==='/'+expected.containerName&&actual.Image===expected.imageId
    &&actual.Labels?.['rag.acceptance']==='t10c2'&&actual.Labels?.['rag.acceptance.run']===expected.nonce&&actual.AutoRemove===true,code);
}
export function assertKnowledgeRoleContainer(actual,expected) {
  assertContainerIdentity(actual,expected);
  const code='T10C2_PG_CONTAINER_OWNERSHIP_INVALID';
  requireThat(plain(actual.Tmpfs)&&Object.keys(actual.Tmpfs).length===1
    &&typeof actual.Tmpfs['/var/lib/postgresql/data']==='string'&&actual.Tmpfs['/var/lib/postgresql/data'].includes('size=512m')
    &&(actual.Binds===null||actual.Binds===undefined||Array.isArray(actual.Binds)&&actual.Binds.length===0),code);
  const binding=actual.Ports?.['5432/tcp'];
  requireThat(plain(actual.Ports)&&Object.keys(actual.Ports).length===1&&Array.isArray(binding)&&binding.length===1
    &&binding[0].HostIp==='127.0.0.1'&&/^[1-9][0-9]{0,4}$/.test(binding[0].HostPort),code);
  const port=Number(binding[0].HostPort);requireThat(port<=65535,code);return port;
}

export function validateKnowledgeRoleAccess(input) {
  const code='T10C2_PG_ACCESS_INVALID';
  requireThat(plain(input)&&Object.keys(input).every(key=>['account','action','corpusId','role'].includes(key))
    &&Object.hasOwn(seeds,input.account)&&['grant','revoke','disable','enable'].includes(input.action),code);
  if(input.action==='grant'||input.action==='revoke') {
    requireThat(scope.corpora.includes(input.corpusId),code);
    if(input.action==='grant')requireThat(typeof input.role==='string'&&roles.includes(input.role),code);
    else requireThat(input.role===undefined,code);
  } else requireThat(input.corpusId===undefined&&input.role===undefined,code);
  return {...input};
}

export function validateKnowledgeRoleDockerEndpoint(endpoint) {
  requireThat(typeof endpoint==='string'&&/^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(endpoint),'T10C2_PG_DOCKER_ENDPOINT_INVALID');
  return endpoint;
}
export async function resolveKnowledgeRoleDockerEndpoint(env,inspectContext) {
  const context=typeof env.DOCKER_CONTEXT==='string'?env.DOCKER_CONTEXT.trim():'';
  const host=typeof env.DOCKER_HOST==='string'?env.DOCKER_HOST.trim():'';
  if(context){
    requireThat(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(context),'T10C2_PG_DOCKER_ENDPOINT_INVALID');
    return validateKnowledgeRoleDockerEndpoint(await inspectContext(context));
  }
  return validateKnowledgeRoleDockerEndpoint(host||await inspectContext(undefined));
}
function dockerEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name])=>systemEnvironmentNames.has(name.toUpperCase())));
}
async function dockerAt(endpoint,...arguments_) {
  validateKnowledgeRoleDockerEndpoint(endpoint);
  // Explicit --host plus a stripped environment pins every mutation to the
  // endpoint we inspected; inherited context/TLS settings cannot redirect it.
  const result=await execute('docker',['--host',endpoint,...arguments_],{env:dockerEnvironment(),encoding:'utf8',windowsHide:true,timeout:45_000,maxBuffer:1024*1024});
  return result.stdout.trim();
}
async function inspectContainer(docker,id) {
  const format='{"Id":{{json .Id}},"Name":{{json .Name}},"Image":{{json .Image}},"Labels":{{json .Config.Labels}},"AutoRemove":{{json .HostConfig.AutoRemove}},"Tmpfs":{{json .HostConfig.Tmpfs}},"Ports":{{json .NetworkSettings.Ports}},"Binds":{{json .HostConfig.Binds}}}';
  return JSON.parse(await docker('inspect','--type','container',id,'--format',format));
}
async function containerPresent(docker,id) {
  const ids=await docker('ps','-a','--no-trunc','--filter','id='+id,'--format','{{.ID}}');
  return ids.split('\n').includes(id);
}

/** The Docker callback is injected for failure-path tests, never for guessing ownership. */
export async function cleanupKnowledgeRoleContainer({expected,creationAttempted,docker,beforeRemoval=async()=>{}}) {
  try {
    requireThat(typeof creationAttempted==='boolean'&&plain(expected),'T10C2_PG_CONTAINER_OWNERSHIP_INVALID');
    if(!creationAttempted) {
      requireThat(expected.containerId===null,'T10C2_PG_CONTAINER_OWNERSHIP_INVALID');
      await beforeRemoval(null);
      return {containerRemoved:true,cleanupConfirmed:true,creationOutcome:'not-attempted'};
    }
    let id=expected.containerId;
    if(!id) {
      // A successful inventory, rather than an arbitrary inspect exception,
      // distinguishes a missing container from a disconnected daemon.
      const inventory=await docker('ps','-a','--no-trunc','--filter','name=^/'+expected.containerName+'$','--format','{{.ID}}');
      const ids=inventory.split('\n').map(value=>value.trim()).filter(Boolean);
      if(!ids.length) {
        await beforeRemoval(null);
        return {containerRemoved:true,cleanupConfirmed:true,creationOutcome:'confirmed-absent'};
      }
      requireThat(ids.length===1&&/^[a-f0-9]{64}$/.test(ids[0]),'T10C2_PG_CONTAINER_OWNERSHIP_INVALID');
      id=ids[0];
      assertContainerIdentity(await inspectContainer(docker,id),{...expected,containerId:id});
      expected.containerId=id;
    }
    requireThat(/^[a-f0-9]{64}$/.test(id),'T10C2_PG_CONTAINER_OWNERSHIP_INVALID');
    if(!await containerPresent(docker,id)) {
      await beforeRemoval(null);
      return {containerRemoved:true,cleanupConfirmed:true,creationOutcome:'confirmed-absent'};
    }
    assertContainerIdentity(await inspectContainer(docker,id),expected);
    await beforeRemoval(id);
    if(await containerPresent(docker,id)) {
      assertContainerIdentity(await inspectContainer(docker,id),expected);
      await docker('rm','-f',id);
    }
    requireThat(!await containerPresent(docker,id),'T10C2_PG_CONTAINER_REMAINS');
    return {containerRemoved:true,cleanupConfirmed:true,creationOutcome:'verified-id-removed'};
  } catch {
    const failure=rejected('T10C2_PG_CLEANUP_UNCONFIRMED');failure.cleanupConfirmed=false;throw failure;
  }
}
async function protect(file) {
  if(process.platform!=='win32')return;
  const account=(await execute('whoami',[],{encoding:'utf8',windowsHide:true})).stdout.trim();
  requireThat(account.length>0,'T10C2_PG_ACL_UNAVAILABLE');
  await execute('icacls',[file,'/inheritance:r','/grant:r',account+':(F)'],{windowsHide:true,encoding:'utf8'});
}
export function createKnowledgeRoleQueryClient(pool,open) {
  const query=async(text,values)=>{
    requireThat(open(),'T10C2_PG_CLOSED');
    try{return await pool.query(text,values);}catch(error){throw databaseFailure('query',error);}
  };
  return Object.freeze({query,async withTransaction(_operation,work){
    requireThat(open(),'T10C2_PG_CLOSED');let connection,businessFailure=false;
    try {
      connection=await pool.connect();await connection.query('begin');
      let result;
      try {result=await work({query:async(text,values)=>{
        try{return await connection.query(text,values);}catch(error){throw databaseFailure('transaction query',error);}
      }});} catch(error){businessFailure=true;throw error;}
      await connection.query('commit');return result;
    } catch(error){if(connection)await connection.query('rollback').catch(()=>{});if(businessFailure)throw error;throw databaseFailure('transaction setup or commit',error);}
    finally{connection?.release();}
  }});
}

export async function startKnowledgeRolePostgres(options) {
  requireThat(plain(options)&&Object.keys(options).length===1&&Object.hasOwn(options,'directory'),'T10C2_PG_OPTIONS_INVALID');
  const directory=await validateKnowledgeRoleDirectory(options.directory);
  const nonce=randomBytes(8).toString('hex'), containerName='rag-t10c2-pg-'+nonce;
  const database='rag_auth_test_t10c2_'+nonce, ownerRole='rag_auth_owner_t10c2_'+nonce, applicationRole='rag_auth_app_t10c2_'+nonce;
  const ownerPassword=randomBytes(32).toString('hex'), applicationPassword=randomBytes(32).toString('hex');
  const credentialFile=path.join(directory,'postgres-container-'+nonce+'.env');
  const expected={nonce,containerName,database,containerId:null,imageId:null};
  let endpoint;
  const docker=(...arguments_)=>dockerAt(endpoint,...arguments_);
  const cookies=new Map();let stage='image verification',ownerPool,applicationPool,operatorClient,appClient,authStore;
  let state='starting',closePromise,ledger,migrationFiles,identities,port;
  let credentialFileCreated=false,databaseVerified=false,creationAttempted=false;

  const removeCredential=async()=>{
    if(!credentialFileCreated)return;
    requireThat(path.dirname(path.resolve(credentialFile))===directory,'T10C2_PG_CREDENTIAL_PATH_INVALID');
    try{await unlink(credentialFile);}catch(error){if(error.code!=='ENOENT')throw error;}
    credentialFileCreated=false;
  };
  const close=()=>closePromise??=(async()=>{
    const cleanup={containerRemoved:false,cleanupConfirmed:false,credentialFilesRemaining:credentialFileCreated?1:0,databaseIdentityVerified:databaseVerified,
      applicationPoolClosed:false,operatorPoolClosed:false};
    try {
      const removal=await cleanupKnowledgeRoleContainer({expected,creationAttempted,docker,beforeRemoval:async id=>{
        if(id&&databaseVerified&&ownerPool) {
          const actual=(await ownerPool.query('select current_database() as database,current_user as role')).rows[0];
          requireThat(actual.database===database&&actual.role===ownerRole,'T10C2_PG_DATABASE_IDENTITY_CHANGED');
        }
        state='closing';cookies.clear();
        if(applicationPool){await applicationPool.end();cleanup.applicationPoolClosed=true;}
        if(ownerPool){await ownerPool.end();cleanup.operatorPoolClosed=true;}
      }});
      Object.assign(cleanup,removal);
      await removeCredential();cleanup.credentialFilesRemaining=0;state='closed';return Object.freeze(cleanup);
    } catch(error){
      state='closed';cookies.clear();await Promise.allSettled([applicationPool?.end(),ownerPool?.end()]);await removeCredential().catch(()=>{});
      // This file contains only the identity needed for later verified cleanup.
      // It deliberately cannot reconnect to PostgreSQL or authenticate a user.
      if(creationAttempted&&!cleanup.containerRemoved) {
        const pending=path.join(directory,'postgres-cleanup-pending-'+nonce+'.json');
        try{await writeFile(pending,JSON.stringify({profile:'t10c2-pg-cleanup-pending/v1',cleanupConfirmed:false,
          ...expected,dockerEndpoint:endpoint,databaseIdentityVerified:databaseVerified},null,2),{flag:'wx',mode:0o600});}catch{/* Failure to persist cannot turn unknown cleanup into success. */}
      }
      const failure=safeFailure('owned fixture cleanup',error);failure.cleanupConfirmed=false;throw failure;
    }
  })();

  try {
    stage='local Docker endpoint verification';
    endpoint=await resolveKnowledgeRoleDockerEndpoint(process.env,async context=>{
      const result=await execute('docker',['context','inspect',...(context?[context]:[]),'--format','{{.Endpoints.docker.Host}}'],
        {env:dockerEnvironment(),encoding:'utf8',windowsHide:true,timeout:15_000,maxBuffer:1024*1024});
      return result.stdout.trim();
    });
    stage='image verification';
    expected.imageId=await docker('image','inspect',image,'--format','{{.Id}}');
    requireThat(/^sha256:[a-f0-9]{64}$/.test(expected.imageId),'T10C2_PG_IMAGE_INVALID');
    stage='migration source verification';
    const migrations=validateKnowledgeRoleMigrations(await loadMigrations(path.resolve('db/postgres/migrations')));
    migrationFiles=Object.freeze(Object.fromEntries(await Promise.all(migrations.map(async migration=>[
      migration.filename,createHash('sha256').update(await readFile(path.join('db/postgres/migrations',migration.filename))).digest('hex')]))));
    stage='private credential preparation';
    await writeFile(credentialFile,'',{flag:'wx',mode:0o600});
    credentialFileCreated=true;await protect(credentialFile);
    await writeFile(credentialFile,`POSTGRES_USER=${ownerRole}\nPOSTGRES_PASSWORD=${ownerPassword}\nPOSTGRES_DB=${database}\n`,{flag:'w'});
    stage='owned container creation';
    creationAttempted=true;
    const createdId=await docker('run','--pull=never','--rm','-d','--name',containerName,
      '--label','rag.acceptance=t10c2','--label','rag.acceptance.run='+nonce,'--env-file',credentialFile,
      '--publish','127.0.0.1:0:5432','--tmpfs','/var/lib/postgresql/data:rw,size=512m',expected.imageId);
    requireThat(/^[a-f0-9]{64}$/.test(createdId),'T10C2_PG_CONTAINER_ID_INVALID');expected.containerId=createdId;
    port=assertKnowledgeRoleContainer(await inspectContainer(docker,expected.containerId),expected);
    // Docker has consumed the file; no live connection URL or password is persisted.
    await removeCredential();
    stage='database readiness';
    const poolOptions={host:'127.0.0.1',port,database,ssl:false,max:4,connectionTimeoutMillis:1000,idleTimeoutMillis:1000,
      statement_timeout:10_000,query_timeout:12_000};
    ownerPool=new pg.Pool({...poolOptions,user:ownerRole,password:ownerPassword});
    ownerPool.on('error',()=>{});
    let actual;
    for(let attempt=0;attempt<40;attempt++){
      try{actual=(await ownerPool.query("select current_database() as database,current_user as role,current_setting('server_version_num') as version")).rows[0];break;}
      catch{await pause(250);}
    }
    requireThat(actual?.database===database&&actual?.role===ownerRole&&Math.floor(Number(actual?.version)/10000)===17,'T10C2_PG_DATABASE_IDENTITY_INVALID');
    databaseVerified=true;
    stage='application role and migrations';
    await ownerPool.query(`create role "${applicationRole}" login nosuperuser nocreatedb nocreaterole noinherit password ${pg.escapeLiteral(applicationPassword)}`);
    const connection=await ownerPool.connect();
    try {
      const applied=await runMigrationSession(connection,{appRole:applicationRole,migrations,seedScope:{tenantId:scope.tenantId,corpusId:scope.corpora[0]}});
      requireThat(applied.applied.length===migrations.length&&applied.skipped.length===0,'T10C2_PG_MIGRATION_LEDGER_INVALID');
    } finally{connection.release();}
    ledger=(await ownerPool.query('select version,name,checksum from public.rag_schema_migrations order by version')).rows;
    requireThat(ledger.length===migrations.length&&ledger.every((row,index)=>row.version===migrations[index].version&&row.name===migrations[index].name&&row.checksum===migrations[index].checksum),'T10C2_PG_MIGRATION_LEDGER_INVALID');
    applicationPool=new pg.Pool({...poolOptions,user:applicationRole,password:applicationPassword});applicationPool.on('error',()=>{});
    operatorClient=createKnowledgeRoleQueryClient(ownerPool,()=>state!=='closed'&&state!=='closing');
    appClient=createKnowledgeRoleQueryClient(applicationPool,()=>state!=='closed'&&state!=='closing');
    identities=Object.freeze({operator:Object.freeze((await operatorClient.query('select current_database() as database,current_user as role')).rows[0]),
      application:Object.freeze((await appClient.query('select current_database() as database,current_user as role')).rows[0])});
    requireThat(identities.operator.database===database&&identities.application.database===database
      &&identities.operator.role===ownerRole&&identities.application.role===applicationRole&&ownerRole!==applicationRole,'T10C2_PG_DATABASE_IDENTITY_INVALID');
    stage='native auth store loading';
    if(!typescriptResolutionInstalled){registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
      if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;
    }}});typescriptResolutionInstalled=true;}
    const [{PostgresRagAuthStore},{applyRagAccessChange},{createRagSecret,hashRagSecret,serializeRagCookie}]=await Promise.all([
      import('../../src/lib/security/postgres-auth-store.ts'),import('../../src/lib/security/access-operator.ts'),import('../../src/lib/security/session.ts')]);
    const configuration={databaseUrl:`postgresql://${applicationRole}:${applicationPassword}@127.0.0.1:${port}/${database}`,
      defaultTenantId:scope.tenantId,defaultCorpusId:scope.corpora[0],sslMode:'disable',maxConnections:4,idleTimeoutMs:1000,
      connectionTimeoutMs:1000,persistenceBackend:'postgres',vectorBackend:'milvus'};
    authStore=new PostgresRagAuthStore(configuration,appClient);
    stage='native accounts and membership';
    const issuer='https://t10c2.invalid/'+nonce, accounts={};
    for(const [account,seed] of Object.entries(seeds)) {
      for(const corpusId of scope.corpora)await applyRagAccessChange(operatorClient,{action:'grant',issuer,subject:account,
        tenantId:scope.tenantId,corpusId,workspaceRole:seed.role,knowledgeRole:seed.role,systemAdministrator:false,reason:'Owned T10c2 browser acceptance seed'});
      const principal=await authStore.upsertPrincipal({issuer,subject:account,displayName:seed.displayName});
      accounts[account]=Object.freeze({principalId:principal.id,displayName:seed.displayName,role:seed.role});
      const token=createRagSecret('session'),now=new Date(),expiresAt=new Date(now.getTime()+3600_000).toISOString();
      await authStore.createSession({tokenHash:hashRagSecret('session',token),principalId:principal.id,createdAt:now.toISOString(),expiresAt});
      cookies.set(account,serializeRagCookie('rag-session',token,{secure:false,maxAge:3600}));
    }
    Object.freeze(accounts);state='running';
    const cookieFor=account=>{requireThat(state==='running','T10C2_PG_CLOSED');requireThat(Object.hasOwn(accounts,account),'T10C2_PG_ACCESS_INVALID');return cookies.get(account);};
    const changeAccess=async input=>{
      requireThat(state==='running','T10C2_PG_CLOSED');const change=validateKnowledgeRoleAccess(input);
      return await applyRagAccessChange(operatorClient,{action:change.action,issuer,subject:change.account,
        reason:'Owned T10c2 browser authorization transition',
        ...(['grant','revoke'].includes(change.action)?{tenantId:scope.tenantId,corpusId:change.corpusId}:{}),
        ...(change.action==='grant'?{workspaceRole:change.role,knowledgeRole:change.role,systemAdministrator:false}:{})});
    };
    const facts=async()=>{
      requireThat(state==='running','T10C2_PG_CLOSED');
      try {
        const actual=(await operatorClient.query('select current_database() as database,current_user as role')).rows[0];
        requireThat(actual.database===database&&actual.role===ownerRole,'T10C2_PG_DATABASE_IDENTITY_CHANGED');
        for(const [filename,expectedHash] of Object.entries(migrationFiles))requireThat(createHash('sha256').update(await readFile(path.join('db/postgres/migrations',filename))).digest('hex')===expectedHash,'T10C2_PG_MIGRATION_SOURCE_CHANGED');
        const currentLedger=(await operatorClient.query('select version,name,checksum from public.rag_schema_migrations order by version')).rows;
        requireThat(JSON.stringify(currentLedger)===JSON.stringify(ledger),'T10C2_PG_MIGRATION_LEDGER_CHANGED');
        const counts=(await operatorClient.query(`select
          (select count(*) from public.rag_auth_principals)::int as principals,
          (select count(*) from public.rag_auth_principals where system_administrator)::int as system_administrators,
          (select count(*) from public.rag_auth_principals where disabled)::int as disabled_principals,
          (select count(*) from public.rag_auth_sessions where revoked_at is null)::int as active_sessions,
          (select count(*) from public.rag_auth_sessions where revoked_at is not null)::int as revoked_sessions,
          (select count(*) from public.rag_auth_api_credentials where revoked_at is null)::int as active_credentials,
          (select count(*) from public.rag_auth_api_credentials where revoked_at is not null)::int as revoked_credentials,
          (select count(*) from public.rag_auth_audit_events)::int as audit_events,
          (select count(*) from public.knowledge_base_config_revisions)::int as configuration_revisions`)).rows[0];
        const access=[];
        for(const [account,value] of Object.entries(accounts))for(const corpusId of scope.corpora) {
          const granted=await authStore.getKnowledgeAccess(value.principalId,scope.tenantId,corpusId);
          access.push({account,corpusId,workspaceRole:granted?.workspaceRole??null,knowledgeRole:granted?.knowledgeRole??null});
        }
        return {nativeDatabase:true,image,imageId:expected.imageId,containerId:expected.containerId,containerName,database,
          port,identities,migrationCount:ledger.length,migrationSha256:{...migrationFiles},ledger:currentLedger,counts,access,
          credentialFilesRemaining:credentialFileCreated?1:0,productionDatabaseUsed:false};
      } catch(error){throw safeFailure('public native evidence readback',error);}
    };
    // Keep the random application DSN inside this owned fixture. Tests exercise
    // the real short-lived metadata connector without exposing credentials in facts.
    const createRecordTransactionRunner=async()=>{
      requireThat(state==='running','T10C2_PG_CLOSED');
      const {createRetrievalRecordTransactionRunner}=await import('../../src/lib/documents/retrieval-record-database.ts');
      const run=createRetrievalRecordTransactionRunner({env:{NODE_ENV:'test',RAG_ACCESS_MODE:'oidc',
        RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_RETRIEVAL_RECORDS_PROFILE:'search-records/v1',
        RAG_PERSISTENCE_BACKEND:'postgres',POSTGRES_URL:configuration.databaseUrl,POSTGRES_SSL_MODE:'disable'}});
      return (kind,work)=>{requireThat(state==='running','T10C2_PG_CLOSED');return run(kind,work);};
    };
    const withOperatorConnection=async work=>{
      requireThat(state==='running','T10C2_PG_CLOSED');
      const connection=await ownerPool.connect();
      try{return await work({query:async(text,values)=>{
        try{return await connection.query(text,values);}catch(error){throw databaseFailure('owned operator connection',error);}
      }});}finally{connection.release();}
    };
    return Object.freeze({authStore,appClient,operatorClient,accounts,scope,cookieFor,changeAccess,facts,close,createRecordTransactionRunner,withOperatorConnection});
  } catch(error) {
    try{await close();}catch(cleanupError){throw safeFailure('startup and cleanup',cleanupError);}
    const failure=safeFailure(stage,error);failure.cleanupConfirmed=true;throw failure;
  }
}
