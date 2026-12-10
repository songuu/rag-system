import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {registerHooks} from 'node:module';
import {Client} from '@elastic/elasticsearch';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const serviceModule=await import('./corpus-trusted-seal-service.ts');
const {corpusTrustedSealResponseLimits}={...serviceModule.default,...serviceModule};
const pg={host:'127.0.0.1',port:5432,database:'test',user:'operator',password:'private-password'};
const config={enabled:true,operatorPostgres:pg,coordinatorPostgres:{...pg,user:'coordinator'},milvus:{address:'127.0.0.1:19530',admin:{username:'root',password:'changed-password'},backend:{backendId:'11111111-1111-4111-8111-111111111111',backendIdentity:'fixture'}},elasticsearch:{node:'https://127.0.0.1:9200',ca:'CA',admin:{username:'elastic',password:'changed-password'},backend:{backendId:'22222222-2222-4222-8222-222222222222',backendIdentity:'elasticsearch-cluster:fixture'}}};
const resources=Array.from({length:4096},(_,i)=>'a'+i.toString().padStart(4,'0')+'x'.repeat(250));
function reader(provider){return {provider,...config[provider].backend,username:'backup_reader',role:'backup_role',resources};}
test('large expected backup inventories expand only the matching native admin response',()=>{
 const ordinary=corpusTrustedSealResponseLimits(config);assert.equal(ordinary.actor,1048576);assert.equal(ordinary.milvusAdmin,1048576);assert.equal(ordinary.elasticsearchAdmin,1048576);
 for(const provider of ['milvus','elasticsearch']){
  const limits=corpusTrustedSealResponseLimits({...config,expectedBackupReaders:[reader(provider)]});
  assert.equal(limits.actor,1048576);assert.equal(limits[provider+'Admin'],16*1024*1024);
  assert.equal(limits[(provider==='milvus'?'elasticsearch':'milvus')+'Admin'],1048576);
 }
 assert.throws(()=>corpusTrustedSealResponseLimits({...config,expectedBackupReaders:[{...reader('elasticsearch'),resources:['*']}]}));
});
test('official ES transport can audit a legal 4096-resource role while the historical cap stays bounded',async t=>{
 const body=JSON.stringify({backup_role:{cluster:[],indices:[{names:resources,privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[],metadata:{}}});
 assert.ok(Buffer.byteLength(body)>1048576);
 const server=createServer((_request,response)=>{response.writeHead(200,{'content-type':'application/json','x-elastic-product':'Elasticsearch','content-length':Buffer.byteLength(body)});response.end(body);});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const node='http://127.0.0.1:'+server.address().port;
 t.after(()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
 const limits=corpusTrustedSealResponseLimits({...config,expectedBackupReaders:[reader('elasticsearch')]}),ordinary=corpusTrustedSealResponseLimits(config);
 const backup=new Client({node,maxRetries:0,requestTimeout:3000,maxResponseSize:limits.elasticsearchAdmin}),legacy=new Client({node,maxRetries:0,requestTimeout:3000,maxResponseSize:ordinary.elasticsearchAdmin});
 try{assert.equal((await backup.security.getRole()).backup_role.indices[0].names.length,4096);await assert.rejects(legacy.security.getRole(),{name:'RequestAbortedError'});}
 finally{await Promise.allSettled([backup.close(),legacy.close()]);}
});
