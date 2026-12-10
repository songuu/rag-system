import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const b=await import('./corpus-backup-credentials.ts'),q=await import('./corpus-query-credentials.ts');
const backendId='00000000-0000-4000-8000-000000000091';
const source={provider:'milvus',backendId,backendIdentity:'milvus-dedicated:fixture',username:'backup_reader',role:'backup_reader_role',
 resources:Array.from({length:100},(_,i)=>'rag_publication_'+i.toString(16).padStart(32,'0'))};
const profile={...source,passwordRef:'env:RAG_CORPUS_BACKUP_PASSWORD',endpoint:{address:'127.0.0.1:19530',tls:false,caRef:null}};
const manifest=profiles=>({profile:'corpus-backup-credentials/v1',profiles});
function milvusEvidence(reader,inventory=true){
 const success={error_code:'Success'},entries=(role,items)=>({status:success,entities:items.map(([object,object_name,db_name,privilege])=>({role:{name:role},object:{name:object},object_name,db_name,grantor:{privilege:{name:privilege}}}))});
 return {description:{...success,results:[{user:{name:reader.username},roles:[{name:reader.role},{name:'public'}]}]},
  grants:{[reader.role]:entries(reader.role,[...reader.resources.flatMap(name=>['GetLoadState','Query','Search'].map(p=>['Collection',name,'default',p])),...(inventory?[['Collection','*','default','IndexDetail']]:[])]),
   public:entries('public',[['Collection','*','*','IndexDetail'],['Global','*','*','DescribeCollection'],['Global','*','*','ListAliases']])}};
}
test('backup supports exact mixed-layout grants without enlarging the query profile',()=>{
 const parsed=b.parseCorpusBackupCredentialManifest(manifest([profile]));assert.equal(parsed.profiles[0].resources.length,100);
 const grants=b.buildCorpusMilvusBackupReaderGrants(source);assert.equal(grants.length,301);
 assert.deepEqual(grants.filter(g=>g.privilege==='IndexDetail'),[{role:source.role,privilege:'IndexDetail',db_name:'default',collection_name:'*'}]);
 assert.equal(grants.some(g=>g.privilege==='ShowCollections'),false);
 assert.equal(grants.filter(g=>g.privilege!=='IndexDetail').every(g=>g.collection_name!=='*'),true);
 assert.throws(()=>q.buildCorpusMilvusQueryReaderGrants(source));assert.equal(q.CORPUS_QUERY_CREDENTIAL_LIMITS.resources,16);
 assert.equal(b.corpusBackupExpectedReadersDigest([]),null);
 const shared={...source,resources:['rag_corpus_00000000000040008000000000000001']};
 assert.notEqual(b.corpusBackupExpectedReadersDigest([shared]),q.corpusQueryExpectedReadersDigest([shared]));
 assert.ok(Object.isFrozen(parsed.profiles[0].resources));assert.doesNotMatch(JSON.stringify(b.corpusBackupExpectedReaders(parsed)),/password|endpoint|env:/);
});

test('backup inventory authority changes only the nonempty purpose digest domain',async()=>{
 const {corpusBuildFrameHash}=await import('./corpus-build-protocol.ts'),readers=b.normalizeCorpusBackupExpectedReaders([source]);
 const frames=readers.flatMap(r=>[r.provider,r.backendId,r.backendIdentity,r.username,r.role,String(r.resources.length),...r.resources]);
 assert.equal(b.corpusBackupExpectedReadersDigest(readers),corpusBuildFrameHash(['corpus-backup/readers/v2','1',...frames]));
 assert.notEqual(b.corpusBackupExpectedReadersDigest(readers),corpusBuildFrameHash(['corpus-backup/readers/v1','1',...frames]));
 assert.equal(b.corpusBackupExpectedReadersDigest([]),null);assert.equal(b.parseCorpusBackupCredentialManifest(manifest([profile])).profile,'corpus-backup-credentials/v1');
});
test('source credentials forbid fallback, wildcards, raw secrets, remote plaintext and malformed data',()=>{
 for(const patch of [{username:'root'},{role:'admin'},{resources:['*']},{resources:['a,b']},{password:'private'},
  {passwordRef:'env:ADMIN_PASSWORD'},{endpoint:{address:'remote.example:19530',tls:false,caRef:null}}])assert.throws(()=>b.parseCorpusBackupCredentialManifest(manifest([{...profile,...patch}])));
 let touched=false;const input=Object.defineProperty({...profile},'resources',{get(){touched=true;return source.resources;},enumerable:true});
 assert.throws(()=>b.parseCorpusBackupCredentialManifest(manifest([input])));assert.equal(touched,false);
 assert.throws(()=>b.parseCorpusBackupCredentialManifest(new Proxy(manifest([profile]),{})));
 assert.throws(()=>b.parseCorpusBackupCredentialManifest(manifest([{...profile,resources:Array.from({length:4097},(_,i)=>'r'+i)}])));
});
test('backup Milvus effective grants remain exact even above query response limits',()=>{
 const reader={...source,resources:Array.from({length:4096},(_,i)=>'r'+i)},{description,grants}=milvusEvidence(reader);
 assert.equal(grants[reader.role].entities.length,12289);assert.ok(Buffer.byteLength(JSON.stringify(grants))<16*1024*1024);
 assert.doesNotThrow(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,description,grants));
 grants[reader.role].entities.push({role:{name:reader.role},object:{name:'Collection'},object_name:'other',db_name:'default',grantor:{privilege:{name:'Query'}}});
 assert.throws(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,description,grants));
});

test('backup inventory exact grants do not widen query or public authority and retain the 16MiB response budget',async()=>{
 const reader={...source,resources:['rag_corpus_00000000000040008000000000000001']},evidence=milvusEvidence(reader);
 const p=await import('./corpus-reader-privileges.ts');
 assert.doesNotThrow(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,evidence.description,evidence.grants));
 assert.throws(()=>q.assertCorpusMilvusQueryReaderPrivileges(reader,evidence.description,evidence.grants));
 assert.throws(()=>p.assertCorpusMilvusReadOnlyPrincipal(reader,evidence.description,evidence.grants));
 const old=milvusEvidence(reader,false);assert.doesNotThrow(()=>q.assertCorpusMilvusQueryReaderPrivileges(reader,old.description,old.grants));assert.throws(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,old.description,old.grants));
 for(const patch of [{db_name:'other'},{db_name:'*'},{object_name:'literal'},{object:{name:'Global'}},{grantor:{privilege:{name:'ShowCollections'}}},{grantor:{privilege:{name:'Query'}}},{grantor:{privilege:{name:'Insert'}}}]){
  const altered=structuredClone(evidence.grants),last=altered[reader.role].entities.at(-1);Object.assign(last,patch);assert.throws(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,evidence.description,altered));
 }
 const duplicate=structuredClone(evidence.grants);duplicate[reader.role].entities.push(structuredClone(duplicate[reader.role].entities.at(-1)));assert.throws(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,evidence.description,duplicate));
 for(const [object,object_name,db_name,privilege]of [['Collection','*','other','IndexDetail'],['Collection','*','default','Query'],['Collection',reader.resources[0],'default','Insert'],['Global','*','default','ListDatabases'],['Global','*','default','ShowCollections']]){
  const extra=structuredClone(evidence.grants);extra[reader.role].entities.push({role:{name:reader.role},object:{name:object},object_name,db_name,grantor:{privilege:{name:privilege}}});assert.throws(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,evidence.description,extra));
 }
 const publicGrant=structuredClone(evidence.grants);publicGrant.public.entities.push({...structuredClone(publicGrant[reader.role].entities.at(-1)),role:{name:'public'}});assert.throws(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,evidence.description,publicGrant));
 const huge=structuredClone(evidence.grants);huge[reader.role].opaque='x'.repeat(16*1024*1024);assert.throws(()=>b.assertCorpusMilvusBackupReaderPrivileges(reader,evidence.description,huge));
});
test('backup ES privileges deny extra/DLS/FLS/remote rights and accept only the exact resource set',()=>{
 const reader={...source,provider:'elasticsearch',backendIdentity:'elasticsearch-cluster:fixture'},
  identity={username:source.username,roles:[source.role],authentication_type:'realm'},
  privileges={cluster:['monitor'],global:[],indices:[{names:source.resources,privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[]};
 b.assertCorpusElasticsearchBackupReaderPrivileges(reader,identity,privileges);
 for(const patch of [{cluster:['all']},{remote_indices:[{}]},{indices:[{...privileges.indices[0],query:{match_all:{}}}]}])assert.throws(()=>b.assertCorpusElasticsearchBackupReaderPrivileges(reader,identity,{...privileges,...patch}));
});
