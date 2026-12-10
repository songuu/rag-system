import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {assertCorpusMilvusRejected,assertCorpusElasticsearchRejected,assertCorpusElasticsearchIsolation,assertCorpusMilvusIsolation}=await import('./corpus-trusted-seal-rbac.ts');

test('authentication rejection requires a proven auth denial and cannot treat clean reads or outages as retirement',async()=>{
 await assertCorpusMilvusRejected({async hasCollection(){throw Object.assign(new Error('denied'),{code:16});}});
 await assert.rejects(assertCorpusMilvusRejected({async hasCollection(){return {status:{error_code:'Success'},value:false};}}));
 await assert.rejects(assertCorpusMilvusRejected({async hasCollection(){throw Object.assign(new Error('unavailable'),{code:14});}}));
 await assertCorpusElasticsearchRejected({security:{async authenticate(){throw {statusCode:401};}}});
 await assert.rejects(assertCorpusElasticsearchRejected({security:{async authenticate(){throw {statusCode:503};}}}));
 await assert.rejects(assertCorpusElasticsearchRejected({security:{async authenticate(){return {username:'retired'};}}}));
});

function baseline(){
 const securitySettings={enabled:'true',http:{ssl:{enabled:'true'}},authc:{realms:{file:{file1:{enabled:'false'}},native:{native1:{order:'0'}}}}};
 return {nodes:{async info(){return {_nodes:{failed:0},nodes:{one:{settings:{xpack:{security:securitySettings}}}}};}},
 security:{async getUser(){return {elastic:{enabled:true,roles:['superuser']}};},async getRoleMapping(){return {};},async queryApiKeys(){return {total:0};},async getServiceAccounts(){return {};},async authenticate(){return {username:'elastic',roles:['superuser']};},async hasPrivileges(){return {index:{target:{write:true,manage:true,create_index:true,delete_index:true,create_doc:true,index:true,delete:true,all:true}},cluster:{manage:true,manage_security:true,manage_api_key:true,manage_index_templates:true,all:true}};}},
 indices:{async simulateIndexTemplate(){return {};}}};}
const binding={reservedName:'target'};

function milvusRolePreflightFixture(results){
 const read=['Query','Search','IndexDetail','GetFlushState','GetLoadState','GetLoadingProgress','HasPartition','ShowPartitions','DescribeCollection','DescribeAlias','GetStatistics','ListAliases'];
 const write=[...read,'Load','Release','Insert','Delete','Upsert','Import','Flush','Compaction','LoadBalance','CreateIndex','DropIndex','CreatePartition','DropPartition'];
 const ok={status:{error_code:'Success',code:0}};let grants=0;
 return {get grants(){return grants;},admin:{
  async listDatabases(){return {...ok,db_names:['default']};},
  async listPrivilegeGroups(){return {...ok,privilege_groups:[{group_name:'CollectionReadOnly',privileges:read.map(name=>({name}))},{group_name:'CollectionReadWrite',privileges:write.map(name=>({name}))}]};},
  async listUsers(){return {...ok,usernames:['root']};},
  async listRoles(){return {...ok,results};},
  async listGrants(){grants++;return {...ok,entities:[['Collection','*','*','IndexDetail'],['Global','*','*','DescribeCollection'],['Global','*','*','ListAliases']]
   .map(([kind,name,database,privilege])=>({object:{name:kind},object_name:name,db_name:database,grantor:{privilege:{name:privilege}}}))};},
 }};
}

test('the exact unique baseline role list scans the public grants',async()=>{
 const f=milvusRolePreflightFixture([{role:{name:'admin'},users:[]},{role:{name:'public'},users:[]}]);
 await assertCorpusMilvusIsolation(f.admin,undefined,'baseline');assert.equal(f.grants,1);
});

test('duplicate admin entries cannot omit the public-role audit',async()=>{
 const f=milvusRolePreflightFixture([{role:{name:'admin'},users:[]},{role:{name:'admin'},users:[]}]);
 await assert.rejects(assertCorpusMilvusIsolation(f.admin,undefined,'baseline'));assert.equal(f.grants,0);
});

test('all role-user relations are checked before any grant request begins',async()=>{
 const f=milvusRolePreflightFixture([{role:{name:'public'},users:[]},{role:{name:'admin'},users:[{name:'unexpected'}]}]);
 await assert.rejects(assertCorpusMilvusIsolation(f.admin,undefined,'baseline'));assert.equal(f.grants,0);
});
test('C42 admits exact mixed-layout backup readers through a separate inventory',async()=>{
 const {buildCorpusElasticsearchBackupReaderRole}=await import('./corpus-backup-credentials.ts');
 const reader={provider:'elasticsearch',backendId:'22222222-2222-4222-8222-222222222222',backendIdentity:'elasticsearch-cluster:fixture',username:'backup_reader',role:'backup_role',resources:Array.from({length:100},(_,i)=>'legacy_index_'+i)};
 const admin=baseline();admin.security.getUser=async()=>({elastic:{enabled:true,roles:['superuser']},backup_reader:{enabled:true,roles:['backup_role']}});
 admin.security.getRole=async()=>({backup_role:buildCorpusElasticsearchBackupReaderRole(reader)});
 admin.security.hasPrivileges=async(input,options)=>({cluster:Object.fromEntries(input.cluster.map(p=>[p,options.headers['es-security-runas-user']==='elastic'])),
  index:Object.fromEntries(input.index.flatMap(g=>g.names.map(name=>[name,Object.fromEntries(g.privileges.map(p=>[p,options.headers['es-security-runas-user']==='elastic']))])))});
 await assertCorpusElasticsearchIsolation(admin,binding,undefined,'baseline','elastic',[],[reader]);
 await assert.rejects(assertCorpusElasticsearchIsolation(admin,binding,undefined,'baseline','elastic',[{...reader,resources:['rag_corpus_00000000000040008000000000000001']}],[reader]));
});
test('whole Elasticsearch oracle rejects API-key bypass, missing node authority and an extra enabled writer',async()=>{
 await assertCorpusElasticsearchIsolation(baseline(),binding,undefined,'baseline','elastic');
 const key=baseline();key.security.queryApiKeys=async()=>({total:1});await assert.rejects(assertCorpusElasticsearchIsolation(key,binding,undefined,'baseline','elastic'));
 const missing=baseline();missing.nodes.info=async()=>({nodes:{}});await assert.rejects(assertCorpusElasticsearchIsolation(missing,binding,undefined,'baseline','elastic'));
 const hidden=baseline();hidden.security.getUser=async()=>({elastic:{enabled:true,roles:['superuser']},hidden:{enabled:true,roles:['superuser']}});await assert.rejects(assertCorpusElasticsearchIsolation(hidden,binding,undefined,'fenced','elastic'));
 const realm=baseline();const info=await realm.nodes.info();info.nodes.one.settings.xpack.security.authc.realms.file.file1.enabled='true';realm.nodes.info=async()=>info;await assert.rejects(assertCorpusElasticsearchIsolation(realm,binding,undefined,'baseline','elastic'));
});

test('C42 accepts only the configured long-lived ES readers and proves no writes on all retained resources',async()=>{
 const reader={provider:'elasticsearch',backendId:'00000000-0000-4000-8000-000000000091',backendIdentity:'elasticsearch-cluster:fixture',username:'rag_reader',role:'rag_query_role',resources:['rag_corpus_00000000000040008000000000000001']};
 const b=baseline();b.security.getUser=async()=>({elastic:{enabled:true,roles:['superuser']},rag_reader:{enabled:true,roles:['rag_query_role']}});
 b.security.getRole=async()=>({rag_query_role:{cluster:['monitor'],indices:[{names:reader.resources,privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[],metadata:{profile:'corpus-query-reader/v1'}}});
 b.security.hasPrivileges=async(req,opts)=>({index:Object.fromEntries(req.index[0].names.map(n=>[n,Object.fromEntries(req.index[0].privileges.map(p=>[p,opts.headers['es-security-runas-user']==='elastic']))])),cluster:Object.fromEntries(req.cluster.map(p=>[p,opts.headers['es-security-runas-user']==='elastic']))});
 await assertCorpusElasticsearchIsolation(b,binding,undefined,'baseline','elastic',[reader]);
 await assert.rejects(assertCorpusElasticsearchIsolation(b,binding,undefined,'baseline','elastic'));
 b.security.getRole=async()=>({rag_query_role:{cluster:['monitor'],indices:[{names:['*'],privileges:['read','view_index_metadata'],allow_restricted_indices:false}],applications:[],run_as:[]}});
 await assert.rejects(assertCorpusElasticsearchIsolation(b,binding,undefined,'baseline','elastic',[reader]));
});

test('C42 Milvus inventory keeps permanent readers across phases and rejects extra database/write grants',async()=>{
 const {assertCorpusMilvusIsolation}=await import('./corpus-trusted-seal-rbac.ts');
 const reader={provider:'milvus',backendId:'00000000-0000-4000-8000-000000000091',backendIdentity:'milvus:fixture',username:'rag_reader',role:'rag_query_role',resources:['rag_corpus_00000000000040008000000000000001']};
 const read=['Query','Search','IndexDetail','GetFlushState','GetLoadState','GetLoadingProgress','HasPartition','ShowPartitions','DescribeCollection','DescribeAlias','GetStatistics','ListAliases'];
 const write=[...read,'Load','Release','Insert','Delete','Upsert','Import','Flush','Compaction','LoadBalance','CreateIndex','DropIndex','CreatePartition','DropPartition'];
 let extra=false;const ok={status:{error_code:'Success',code:0}},admin={async listDatabases(){return{...ok,db_names:['default']};},async listPrivilegeGroups(){return{...ok,privilege_groups:[{group_name:'CollectionReadOnly',privileges:read.map(name=>({name}))},{group_name:'CollectionReadWrite',privileges:write.map(name=>({name}))}]};},async listUsers(){return{...ok,usernames:['root','rag_reader']};},async listRoles(){return{...ok,results:[{role:{name:'admin'},users:[]},{role:{name:'public'},users:[]},{role:{name:reader.role},users:[{name:reader.username}]}]};},async listGrants(req){assert.equal(req.db_name,'*');const names=req.roleName==='public'?[['Collection','*','*','IndexDetail'],['Global','*','*','DescribeCollection'],['Global','*','*','ListAliases']]:[...['GetLoadState','Query','Search'].map(p=>['Collection',reader.resources[0],'default',p]),...(extra?[['Global',reader.resources[0],'other','Query']]:[])];return{...ok,entities:names.map(([kind,n,db,p])=>({object:{name:kind},object_name:n,db_name:db,grantor:{privilege:{name:p}}}))};}};
 for(const phase of ['baseline','active','fenced','retired'])await assertCorpusMilvusIsolation(admin,undefined,phase,[reader]);
 await assert.rejects(assertCorpusMilvusIsolation(admin,undefined,'baseline'));
 extra=true;await assert.rejects(assertCorpusMilvusIsolation(admin,undefined,'retired',[reader]));
});

test('C42 permits exactly one default-database IndexDetail metadata wildcard only for declared backup readers',async()=>{
 const {assertCorpusMilvusIsolation}=await import('./corpus-trusted-seal-rbac.ts');
 const reader={provider:'milvus',backendId:'00000000-0000-4000-8000-000000000091',backendIdentity:'milvus:fixture',username:'backup_reader',role:'backup_role',resources:['rag_corpus_00000000000040008000000000000001']};
 const read=['Query','Search','IndexDetail','GetFlushState','GetLoadState','GetLoadingProgress','HasPartition','ShowPartitions','DescribeCollection','DescribeAlias','GetStatistics','ListAliases'];
 const write=[...read,'Load','Release','Insert','Delete','Upsert','Import','Flush','Compaction','LoadBalance','CreateIndex','DropIndex','CreatePartition','DropPartition'];
 let metadata=[['Collection','*','default','IndexDetail']];const ok={status:{error_code:'Success',code:0}},admin={
  async listDatabases(){return{...ok,db_names:['default']};},async listPrivilegeGroups(){return{...ok,privilege_groups:[{group_name:'CollectionReadOnly',privileges:read.map(name=>({name}))},{group_name:'CollectionReadWrite',privileges:write.map(name=>({name}))}]};},
  async listUsers(){return{...ok,usernames:['root',reader.username]};},async listRoles(){return{...ok,results:[{role:{name:'admin'},users:[]},{role:{name:'public'},users:[]},{role:{name:reader.role},users:[{name:reader.username}]}]};},
  async listGrants(req){const names=req.roleName==='public'?[['Collection','*','*','IndexDetail'],['Global','*','*','DescribeCollection'],['Global','*','*','ListAliases']]:[...['GetLoadState','Query','Search'].map(p=>['Collection',reader.resources[0],'default',p]),...metadata];
   return {...ok,entities:names.map(([kind,n,db,p])=>({object:{name:kind},object_name:n,db_name:db,grantor:{privilege:{name:p}}}))};},
 };
 for(const phase of ['baseline','active','fenced','retired'])await assertCorpusMilvusIsolation(admin,undefined,phase,[],[reader]);
 await assert.rejects(assertCorpusMilvusIsolation(admin,undefined,'baseline',[reader]));
 const exact=['Collection','*','default','IndexDetail'];
 for(const altered of [[],[['Collection','*','other','IndexDetail']],[['Collection','*','*','IndexDetail']],[['Collection','literal','default','IndexDetail']],[['Global','*','default','IndexDetail']],[['Global','*','default','ShowCollections']],[['Global','*','default','Query']],[['Collection','*','default','Query']],[['Global','*','default','Insert']],[exact,exact],
  [exact,['Collection','*','other','IndexDetail']],[exact,['Collection','*','default','Query']],[exact,['Collection',reader.resources[0],'default','Insert']],[exact,['Global','*','default','ListDatabases']],[exact,['Global','*','default','ShowCollections']]]){
  metadata=altered;await assert.rejects(assertCorpusMilvusIsolation(admin,undefined,'baseline',[],[reader]));
 }
 metadata=[];await assertCorpusMilvusIsolation(admin,undefined,'baseline',[reader]);
});
