import {randomBytes} from 'node:crypto';
import {readPrivateBackupJson,backupV2Secret,restoreV2Secret,BackupV2ConfigurationError} from './rag-backup-config-v2.mjs';
import {copyBackupPlanData,stableBackupJson} from './rag-backup-document-resources.mjs';
import {buildNativeInventoryGroups,createNativeInventoryReceipt,verifyNativeBackendInventory} from './rag-backup-native-inventory-v2.mjs';
let helpersPromise;
const helpers=()=>helpersPromise??=import('../../src/lib/documents/corpus-backup-credentials.ts').then(m=>({...m.default,...m}));
async function defaults(){const [m,e]=await Promise.all([import('@zilliz/milvus2-sdk-node'),import('@elastic/elasticsearch')]);return {milvus:config=>new m.MilvusClient(config),elasticsearch:config=>new e.Client(config)};}
const failure=()=>new BackupV2ConfigurationError();
function managed(raw,provider){
 let closing;const close=()=>closing??=Promise.resolve().then(()=>provider==='milvus'?raw.closeConnection():raw.close());
 const client=new Proxy(raw,{get(target,key){if(key==='closeConnection'&&provider==='milvus'||key==='close'&&provider==='elasticsearch')return close;const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});
 return {client,close};
}
const key=resource=>stableBackupJson([resource.provider,resource.backendId,resource.backendIdentity,resource.resourceName,resource.resourceId]);
function milvusOptions(profile,password,env,timeoutMs,secret=backupV2Secret){
 const ca=profile.endpoint.caRef?secret(profile.endpoint.caRef,env,256*1024):undefined;
 return {address:profile.endpoint.address,username:profile.username,password,ssl:profile.endpoint.tls,...(ca?{tls:{rootCert:Buffer.from(ca)}}:{}),
  database:'default',logLevel:'error',trace:false,timeout:timeoutMs,maxRetries:0,isGlobal:false,__SKIP_CONNECT__:true,
  channelOptions:{'grpc.enable_retries':0,'grpc.max_receive_message_length':32*1024*1024}};
}
/** Restore is an explicit operator capability with a different secret domain.
 * The provider adapter confines all mutations to this fresh quarantine prefix. */
export async function createRestoreV2ClientFactory(options,overrides){
 let manifest;const secrets=new Map();
 const env=options.env??process.env,timeoutMs=options.timeoutMs??30000;
 try{
  if(!/^t08restore_[a-f0-9]{16}$/.test(options.namespace)||!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>30000)throw failure();
  manifest=copyBackupPlanData(await readPrivateBackupJson(options.credentialsFile,128*1024),128*1024);
  if(Object.keys(manifest).sort().join(',')!=='namespace,profile,profiles'||manifest.profile!=='corpus-restore-credentials/v1'||manifest.namespace!==options.namespace||!Array.isArray(manifest.profiles)||manifest.profiles.length!==2)throw failure();
  const seen=new Set();for(const p of manifest.profiles){
   if(Object.keys(p).sort().join(',')!=='backendIdentity,endpoint,passwordRef,provider,username'||!['milvus','elasticsearch'].includes(p.provider)||seen.has(p.provider)
    ||typeof p.username!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(p.username)||typeof p.backendIdentity!=='string'||!p.backendIdentity||p.backendIdentity.length>256||/[\x00-\x20\x7f]/.test(p.backendIdentity)
    ||typeof p.passwordRef!=='string'||!/^env:RAG_CORPUS_RESTORE_[A-Z0-9_]{1,96}$/.test(p.passwordRef))throw failure();seen.add(p.provider);
   if(p.provider==='milvus'){
    if(Object.keys(p.endpoint).sort().join(',')!=='address,caRef,tls'||typeof p.endpoint.address!=='string'||typeof p.endpoint.tls!=='boolean')throw failure();
    const match=/^(localhost|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[a-fA-F0-9:]+\]):([1-9][0-9]{0,4})$/.exec(p.endpoint.address);
    if(!match||Number(match[2])>65535||!p.endpoint.tls&&!['localhost','127.0.0.1','[::1]'].includes(match[1])||!p.endpoint.tls&&p.endpoint.caRef!==null)throw failure();
    if(p.endpoint.caRef!==null&&!/^env:RAG_CORPUS_RESTORE_[A-Z0-9_]{1,96}$/.test(p.endpoint.caRef))throw failure();
   }else{
    if(Object.keys(p.endpoint).sort().join(',')!=='caRef,node'||!/^env:RAG_CORPUS_RESTORE_[A-Z0-9_]{1,96}$/.test(p.endpoint.caRef))throw failure();
    const url=new URL(p.endpoint.node);if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||!/^elasticsearch-cluster:[A-Za-z0-9_-]{1,128}$/.test(p.backendIdentity))throw failure();
   }
   // Admit the complete explicit writer configuration before the first create.
   // Snapshot data properties now so later env changes cannot switch authority.
   const password=restoreV2Secret(p.passwordRef,env),ca=p.endpoint.caRef?restoreV2Secret(p.endpoint.caRef,env,256*1024):null;
   secrets.set(p.provider,{password,ca});
  }
 }catch{throw failure();}
 let closing=false,constructors;const clients=new Map(),owned=[];
 return Object.freeze({
  async clientForProvider(provider,wire){
   try{
    if(closing||!['milvus','elasticsearch'].includes(provider)||!wire||typeof wire.rpc!=='function')throw failure();
    if(clients.has(provider))return await clients.get(provider);
    const pending=(async()=>{
     const p=manifest.profiles.find(p=>p.provider===provider),{password,ca}=secrets.get(provider);constructors??=overrides??await defaults();
     const config=provider==='milvus'?milvusOptions(p,password,env,timeoutMs,()=>ca):{node:p.endpoint.node,auth:{username:p.username,password},tls:{ca},maxRetries:0,requestTimeout:timeoutMs,maxResponseSize:32*1024*1024};
     const holder=managed(await constructors[provider](config),provider);owned.push(holder);
     if(provider==='milvus'){
      const response=await wire.rpc(()=>holder.client.describeUser({username:p.username,includeRoleInfo:true,timeout:timeoutMs}));
      const status=response.status??response;if(status.error_code!=='Success'||!Array.isArray(response.results)||response.results.length!==1||response.results[0].user?.name!==p.username)throw failure();
     }else{
      const response=await wire.rpc(()=>holder.client.security.authenticate()),identity=response?.body??response;
      const info=await wire.rpc(()=>holder.client.info()),body=info?.body??info;
      if(identity.username!==p.username||identity.authentication_type!=='realm'||identity.api_key!==undefined||'elasticsearch-cluster:'+body.cluster_uuid!==p.backendIdentity)throw failure();
     }
     return holder.client;
    })();clients.set(provider,pending);void pending.catch(()=>{});return await pending;
   }catch{throw failure();}
  },
  async close(){closing=true;await Promise.allSettled([...clients.values()]);let failed=false;for(const holder of owned){try{await holder.close();}catch{failed=true;}}if(failed)throw failure();},
 });
}
function deniedMilvus(error){return error&&[7,16].includes(Number(Object.getOwnPropertyDescriptor(error,'code')?.value));}
function deniedEs(error){return error?.statusCode===401||error?.meta?.statusCode===401;}
export async function createBackupV2ClientFactory(options,overrides){
 let manifest,resources,library;
 try{
  library=await helpers();manifest=library.parseCorpusBackupCredentialManifest(await readPrivateBackupJson(options.credentialsFile));
  resources=copyBackupPlanData(options.resources,8*1024*1024);
  if(!Array.isArray(resources)||!resources.length||resources.length>4608)throw failure();
 }catch{throw failure();}
 const env=options.env??process.env,timeoutMs=options.timeoutMs??30000;if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>30000)throw failure();
 const profiles=new Map(),routes=new Map(),byProfile=new Map(),owned=[],initializations=new Set();let closing=false,constructors;
 const nativeGroups=buildNativeInventoryGroups(resources);
 for(const profile of manifest.profiles){
  const matched=resources.filter(r=>r.provider===profile.provider&&r.backendId===profile.backendId&&r.backendIdentity===profile.backendIdentity&&profile.resources.includes(r.resourceName));
  const names=new Set(matched.map(r=>r.resourceName));
  if(names.size!==profile.resources.length||profile.resources.some(name=>!names.has(name)))throw failure();
  const reader={provider:profile.provider,backendId:profile.backendId,backendIdentity:profile.backendIdentity,username:profile.username,role:profile.role,resources:profile.resources};
  profiles.set(profile,{profile,reader,matched,wire:null,nativeGroup:nativeGroups.find(g=>g.provider===profile.provider&&g.backendId===profile.backendId&&g.backendIdentity===profile.backendIdentity)});
  for(const resource of matched){const id=key(resource);if(routes.has(id))throw failure();routes.set(id,profile);}
 }
 if(routes.size!==resources.length)throw failure();
 async function verify(entry,client,wire){
  const {profile,reader}=entry;if(!wire||typeof wire.rpc!=='function')throw failure();
  if(profile.provider==='milvus'){
   const calls=await Promise.allSettled([
    wire.rpc(()=>client.describeUser({username:profile.username,includeRoleInfo:true,timeout:timeoutMs})),
    wire.rpc(()=>client.listGrants({roleName:profile.role,db_name:'*',timeout:timeoutMs})),
    wire.rpc(()=>client.listGrants({roleName:'public',db_name:'*',timeout:timeoutMs})),
   ]);
   const failed=calls.find(v=>v.status==='rejected');if(failed)throw failure();
   const values=calls.map(v=>v.value);library.assertCorpusMilvusBackupReaderPrivileges(reader,values[0],{[profile.role]:values[1],public:values[2]});
  }else{
   const calls=await Promise.allSettled([wire.rpc(()=>client.security.authenticate()),wire.rpc(()=>client.security.getUserPrivileges()),wire.rpc(()=>client.info())]);
   const failed=calls.find(v=>v.status==='rejected');if(failed)throw failure();const values=calls.map(v=>v.value?.body??v.value);
   if('elasticsearch-cluster:'+values[2]?.cluster_uuid!==profile.backendIdentity)throw failure();
   library.assertCorpusElasticsearchBackupReaderPrivileges(reader,values[0],values[1]);
  }
 }
 async function negative(entry,wire,password){
  const {profile,matched}=entry;
  for(const anonymous of [false,true]){
   const incorrect='incorrect-'+randomBytes(16).toString('hex');
   const config=profile.provider==='milvus'?milvusOptions(profile,anonymous?undefined:incorrect,env,timeoutMs):
    {node:profile.endpoint.node,...(anonymous?{}:{auth:{username:profile.username,password:incorrect}}),tls:{ca:backupV2Secret(profile.endpoint.caRef,env,256*1024)},maxRetries:0,requestTimeout:timeoutMs,maxResponseSize:32*1024*1024};
   if(profile.provider==='milvus'&&anonymous){delete config.username;delete config.password;}
   const probe=managed(await constructors[profile.provider](config),profile.provider);owned.push(probe);
   try{
    await wire.rpc(async()=>{
     try{
      if(profile.provider==='milvus'){
       const result=await probe.client.query({collection_name:matched[0].resourceName,filter:'',output_fields:['count(*)'],consistency_level:0,timeout:timeoutMs});
       const status=result?.status??result;if(['PermissionDenied','NotAuthenticated'].includes(status?.error_code))return {denied:true};
      }else await probe.client.security.authenticate();
     }catch(error){if(profile.provider==='milvus'?deniedMilvus(error):deniedEs(error))return {denied:true};throw failure();}
     throw failure();
    });
   }finally{await wire.rpc(()=>probe.close(),{cleanup:true});}
  }
  if(!password)throw failure();
 }
 async function obtain(profile,wire){
  if(byProfile.has(profile))return byProfile.get(profile);
  const entry=profiles.get(profile);entry.wire=wire;
  const promise=(async()=>{
   const password=backupV2Secret(profile.passwordRef,env);constructors??=overrides??await defaults();
   const config=profile.provider==='milvus'?milvusOptions(profile,password,env,timeoutMs):{node:profile.endpoint.node,auth:{username:profile.username,password},
    tls:{ca:backupV2Secret(profile.endpoint.caRef,env,256*1024)},maxRetries:0,requestTimeout:timeoutMs,maxResponseSize:32*1024*1024};
   const holder=managed(await constructors[profile.provider](config),profile.provider);owned.push(holder);
   try{await verify(entry,holder.client,wire);await negative(entry,wire,password);await verifyNativeBackendInventory({group:entry.nativeGroup,client:holder.client,wire});return holder.client;}catch{await holder.close();throw failure();}
  })();byProfile.set(profile,promise);initializations.add(promise);void promise.catch(()=>{});try{return await promise;}finally{initializations.delete(promise);}
 }
 return Object.freeze({
  async clientForResource(resource,wire){
   try{if(closing)throw failure();const selected=key(copyBackupPlanData(resource,64*1024)),profile=routes.get(selected);if(!profile)throw failure();return await obtain(profile,wire);}catch{throw failure();}
  },
  async assertCurrent(){try{if(closing||byProfile.size!==profiles.size)throw failure();for(const [profile,promise] of byProfile){const entry=profiles.get(profile),client=await promise;await verify(entry,client,entry.wire);await verifyNativeBackendInventory({group:entry.nativeGroup,client,wire:entry.wire});}return createNativeInventoryReceipt(resources);}catch{throw failure();}},
  async close(){closing=true;await Promise.allSettled([...initializations]);let failed=false;for(const holder of owned){try{await holder.close();}catch{failed=true;}}if(failed)throw failure();},
 });
}
