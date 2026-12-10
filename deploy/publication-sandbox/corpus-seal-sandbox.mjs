import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync,realpathSync,lstatSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {Client as ElasticsearchClient} from '@elastic/elasticsearch';
import {MilvusClient} from '@zilliz/milvus2-sdk-node';
import {createSandbox} from './sandbox.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const services=['etcd','minio','milvus','elasticsearch'];
// Cold authenticated startup must use the same bounded RPC budget as the drill.
// Five seconds timed out an already-issued security mutation under local load.
const rpcTimeoutMs=30000;
function run(args){try{return execFileSync('docker',args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:120000}).trim();}catch{throw new Error('Isolated corpus seal Docker operation failed.');}}
async function ready(label,work){for(let n=0;n<90;n++){try{return await work();}catch{await delay(1000);}}throw new Error('Isolated corpus seal '+label+' did not become ready.');}
function status(value){assert.equal((value.status??value).error_code,'Success');}

/** Fresh authenticated backend subset only. Existing/global services and the old
 * sandbox RBAC bootstrap are never used. All credentials stay in private files
 * or memory, and cleanup verifies Docker identity before touching the project. */
export async function withCorpusSealSandbox(work){
 const id=createSandbox(),project='ragcorpus'+id,path=resolve(root,'runtime',id);
 const compose=args=>run(['compose','--env-file',join(path,'.env'),'-p',project,'-f',join(root,'compose.yaml'),...args]);
 const owned=()=>{const ids=run(['ps','-aq','--filter','label=com.docker.compose.project='+project]).split(/\s+/).filter(Boolean);return ids.length?JSON.parse(run(['inspect',...ids])):[];};
 const verify=(containers,original)=>{assert.ok(containers.length<=services.length);if(original)assert.deepEqual(containers.map(c=>c.Id).sort(),original);
  const seen=new Set();for(const c of containers){assert.match(c.Id,/^[a-f0-9]{64}$/);const labels=c.Config.Labels;
   assert.equal(labels['com.docker.compose.project'],project);assert.ok(services.includes(labels['com.docker.compose.service']));assert.ok(!seen.has(labels['com.docker.compose.service']));seen.add(labels['com.docker.compose.service']);
   for(const m of c.Mounts){if(m.Type==='volume'){
    if(!m.Name.startsWith(project+'_')){assert.equal(labels['com.docker.compose.service'],'minio');assert.equal(m.Destination,'/data');assert.match(m.Name,/^[a-f0-9]{64}$/);const volume=JSON.parse(run(['volume','inspect',m.Name]))[0];assert.deepEqual(volume.Labels,{'com.docker.volume.anonymous':''});}
   }else if(m.Type==='bind'){
    const source=m.Source.replaceAll('\\','/').toLowerCase(),allowed=[join(root,'milvus-user.yaml'),join(path,'tls.key'),join(path,'tls.crt')].map(p=>p.replaceAll('\\','/').toLowerCase());
    // Docker Desktop exposes Windows bind paths through its host mount prefix.
    assert.ok(allowed.some(p=>source===p||source.endsWith('/'+p.replace(':',''))||source.endsWith('/'+p.slice(2))));assert.equal(m.RW,false);
   }else assert.fail('Unexpected isolated mount type.');}
  }};
 let original,primary;const clients=[],metadata={profile:'corpus-authenticated-isolated-stack/v1',project,containers:[],authorization:true,tls:true,neo4jStarted:false};
 try{
  compose(['up','-d','--pull','never',...services]);const containers=owned();verify(containers);assert.equal(containers.length,services.length);original=containers.map(c=>c.Id).sort();metadata.containers=containers.map(c=>({id:c.Id,imageId:c.Image,service:c.Config.Labels['com.docker.compose.service']}));
  const port=(service,internal)=>{const found=/^127\.0\.0\.1:(\d+)$/.exec(compose(['port',service,String(internal)]));assert.ok(found);return Number(found[1]);};
  const credentials=JSON.parse(readFileSync(join(path,'credentials.json'),'utf8'));
  const address='127.0.0.1:'+port('milvus',19530),node='https://127.0.0.1:'+port('elasticsearch',9200),ca=readFileSync(join(path,'tls.crt'),'utf8');
  const es=new ElasticsearchClient({node,auth:{username:'elastic',password:credentials.elasticAdmin},tls:{ca},maxRetries:0,requestTimeout:rpcTimeoutMs});clients.push(()=>es.close());
  await ready('Elasticsearch',()=>es.info());const users=await ready('Elasticsearch security',()=>es.security.getUser());
  for(const name of Object.keys(users))if(name!=='elastic')await es.security.disableUser({username:name});
  const milvus=(password)=>new MilvusClient({address,username:'root',password,timeout:rpcTimeoutMs,maxRetries:0,isGlobal:false,__SKIP_CONNECT__:true,channelOptions:{'grpc.enable_retries':0}});
  await ready('Milvus',async()=>{const fresh=milvus('Milvus');try{status(await fresh.listUsers());status(await fresh.updateUser({username:'root',oldPassword:'Milvus',newPassword:credentials.milvusAdmin}));}finally{await fresh.closeConnection();}});
  const mc=milvus(credentials.milvusAdmin);clients.push(()=>mc.closeConnection());status(await mc.listUsers());
  return await work({milvus:{address,admin:{username:'root',password:credentials.milvusAdmin}},elasticsearch:{node,ca,admin:{username:'elastic',password:credentials.elasticAdmin}},adminMilvus:mc,adminElasticsearch:es,
   metadata});
 }catch(error){primary=error;throw error;}
 finally{
  await Promise.allSettled(clients.map(close=>close()));let cleanupError;
  try{verify(owned(),original);compose(['down','--volumes','--remove-orphans']);assert.equal(owned().length,0);}catch(error){cleanupError=error;}
  // This direct child was generated in this invocation, never caller-supplied.
  assert.equal(dirname(realpathSync(path)),realpathSync(join(root,'runtime')));assert.equal(lstatSync(path).isSymbolicLink(),false);rmSync(path,{recursive:true,force:false});
  const reportPath=resolve('.codex-tmp/corpus-trusted-stack-'+id+'.json');mkdirSync(dirname(reportPath),{recursive:true});writeFileSync(reportPath,JSON.stringify({...metadata,status:primary||cleanupError?'failed':'passed',cleanupVerified:!cleanupError,secretsDestroyed:true},null,2),{mode:0o600,flag:'wx'});
  process.stdout.write(JSON.stringify({corpusAuthenticatedStack:primary||cleanupError?'failed':'passed',reportPath})+'\n');
  if(cleanupError&&!primary)throw cleanupError;
 }
}
