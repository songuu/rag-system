import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const c=await import('./corpus-query-credentials.ts');
const id='00000000-0000-4000-8000-000000000091';
const resource='rag_corpus_00000000000040008000000000000001';
const base={provider:'milvus',backendId:id,backendIdentity:'milvus-dedicated:fixture',username:'rag_reader',role:'rag_read_role',passwordRef:'env:RAG_CORPUS_QUERY_TEST_PASSWORD',resources:[resource],endpoint:{address:'127.0.0.1:19530',tls:false,caRef:null}};
const manifest=profiles=>({profile:'corpus-query-credentials/v1',profiles});
const inventory=()=>c.corpusQueryExpectedReaders(c.parseCorpusQueryCredentialManifest(manifest([base])));

test('Milvus query usernames obey the deployed 32-character identifier limit',()=>{
 for(const username of ['q'.repeat(33),'rag-reader'])assert.throws(()=>c.parseCorpusQueryCredentialManifest(manifest([{...base,username}])));
 assert.equal(c.parseCorpusQueryCredentialManifest(manifest([{...base,username:'q'.repeat(32)}])).profiles[0].username.length,32);
});
test('bounded credential manifest contains references only and exact profiles produce deployment role specs',()=>{
 const parsed=c.parseCorpusQueryCredentialManifest(manifest([base]));assert.equal(parsed.profiles[0].passwordRef,base.passwordRef);assert.ok(Object.isFrozen(parsed.profiles[0].resources));
 const readers=c.corpusQueryExpectedReaders(parsed);assert.equal(readers.length,1);assert.doesNotMatch(JSON.stringify(readers),/password|env:|endpoint/);assert.deepEqual(c.buildCorpusMilvusQueryReaderGrants(readers[0]).map(x=>x.privilege),['GetLoadState','Query','Search']);
 assert.equal(c.corpusQueryExpectedReadersDigest([]),null);assert.equal(c.corpusQueryExpectedReadersDigest(readers),c.corpusQueryExpectedReadersDigest([...readers].reverse()));
 const es={...base,provider:'elasticsearch',backendIdentity:'elasticsearch-cluster:fixture',endpoint:{node:'https://localhost:9200/',caRef:'env:RAG_CORPUS_QUERY_CA'}};
 const role=c.buildCorpusElasticsearchQueryReaderRole(c.corpusQueryExpectedReaders(c.parseCorpusQueryCredentialManifest(manifest([es])))[0]);assert.deepEqual(role.cluster,['monitor']);assert.deepEqual(role.indices,[{names:[resource],privileges:['read','view_index_metadata'],allow_restricted_indices:false}]);
});
test('reader config refuses admin/fallback/secrets/wildcards and unsafe endpoint/CA paths',()=>{
 for(const patch of [{username:'root'},{role:'admin'},{password:'secret'},{token:'secret'},{resources:['*']},{passwordRef:'env:ADMIN_PASSWORD'},{endpoint:{address:'backend:19530',tls:false,caRef:null}},{endpoint:{address:'localhost:19530',tls:true,caRef:'C:/secret'}}])assert.throws(()=>c.parseCorpusQueryCredentialManifest(manifest([{...base,...patch}])));
 assert.throws(()=>c.parseCorpusQueryCredentialManifest(manifest(Array(33).fill(base))));assert.throws(()=>c.parseCorpusQueryCredentialManifest(manifest([base,{...base,username:'other'}])));
 const p=Object.defineProperty({...base},'username',{get(){throw new Error('accessor');}});assert.throws(()=>c.parseCorpusQueryCredentialManifest(manifest([p])));
 assert.throws(()=>c.parseCorpusQueryCredentialManifest(new Proxy(manifest([base]),{get(){throw new Error('proxy');}})));
});
const success={status:{error_code:'Success',code:0}};
function grants(names){return {...success,entities:names.map(([object,object_name,db_name,privilege])=>({object:{name:object},object_name,db_name,grantor:{privilege:{name:privilege}}}))};}
const pub=[['Collection','*','*','IndexDetail'],['Global','*','*','DescribeCollection'],['Global','*','*','ListAliases']];
function own(){return {...success,results:[{user:{name:'rag_reader'},roles:[{name:'rag_read_role'}]}]};}
function ownGrants(){return {'rag_read_role':grants(['GetLoadState','Query','Search'].map(p=>['Collection',resource,'default',p])),public:grants(pub)};}
test('Milvus self-role and complete grant validation rejects additional writers, databases and mutated public baseline',()=>{
 const reader=inventory()[0];c.assertCorpusMilvusQueryReaderPrivileges(reader,own(),ownGrants());
 const extra=own();extra.results[0].roles.push({name:'admin'});assert.throws(()=>c.assertCorpusMilvusQueryReaderPrivileges(reader,extra,ownGrants()));
 const elevated=ownGrants();elevated.rag_read_role.entities.push(grants([['Global','*','default','Insert']]).entities[0]);assert.throws(()=>c.assertCorpusMilvusQueryReaderPrivileges(reader,own(),elevated));
 const other=ownGrants();other.rag_read_role.entities[0].db_name='other';assert.throws(()=>c.assertCorpusMilvusQueryReaderPrivileges(reader,own(),other));
 const mutated=ownGrants();mutated.public.entities.push(grants([['Global','*','*','CollectionReadOnly']]).entities[0]);assert.throws(()=>c.assertCorpusMilvusQueryReaderPrivileges(reader,own(),mutated));
});
function esIdentity(){return {username:'rag_reader',roles:['rag_read_role'],authentication_type:'realm'};}
function esPrivileges(){return {cluster:['monitor'],global:[],indices:[{names:[resource],privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[]};}
test('ES own effective privileges reject hidden global/run-as/remote/DLS/FLS and write scopes',()=>{
 const reader={...inventory()[0],provider:'elasticsearch',backendIdentity:'elasticsearch-cluster:fixture'};c.assertCorpusElasticsearchQueryReaderPrivileges(reader,esIdentity(),esPrivileges());
 for(const patch of [{cluster:['all']},{global:[{data_source:{manage:['*']}}]},{run_as:['*']},{remote_indices:[{names:['*']}]},{future_privilege:['unknown']},{indices:[{...esPrivileges().indices[0],query:{match_all:{}}}]},{indices:[{...esPrivileges().indices[0],field_security:{grant:['id']}}]},{indices:[{...esPrivileges().indices[0],privileges:['read','write']}]}])assert.throws(()=>c.assertCorpusElasticsearchQueryReaderPrivileges(reader,esIdentity(),{...esPrivileges(),...patch}));
 assert.throws(()=>c.assertCorpusElasticsearchQueryReaderPrivileges(reader,{...esIdentity(),authentication_type:'api_key'},esPrivileges()));
 assert.throws(()=>c.assertCorpusElasticsearchQueryReaderPrivileges(reader,{...esIdentity(),roles:['rag_read_role','superuser']},esPrivileges()));
});

test('retained and current roots may overlap resources without an ambiguous identical grant set',()=>{
 const other='rag_corpus_00000000000040008000000000000002';
 const parsed=c.parseCorpusQueryCredentialManifest(manifest([base,{...base,username:'rotated_reader',role:'rotated_role',resources:[resource,other]}]));
 assert.equal(parsed.profiles.length,2);
 assert.throws(()=>c.parseCorpusQueryCredentialManifest(manifest([base,{...base,username:'rotated_reader',role:'rotated_role',resources:[resource]}])));
});

test('Milvus direct query grants cannot be substituted with group-shaped Global objects',()=>{const r=inventory()[0],g=ownGrants();for(const e of g.rag_read_role.entities)e.object.name='Global';assert.throws(()=>c.assertCorpusMilvusQueryReaderPrivileges(r,own(),g));});
