import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {loadMetadataSettings,saveMetadataSettings,activateMetadataSettings,metadataActivationBlocker,metadataFiltersToDraft,metadataFiltersFromDraft,ConfigMutationUnknownError}=await import('./metadata-settings-client.ts');
const {parseMetadataSchema}=await import('../../lib/documents/metadata-form-contract.ts');
const hash='sha256:'+'a'.repeat(64),fields=[{name:'approved',type:'boolean',required:false},{name:'label',type:'string',required:false}];
const schema=parseMetadataSchema({success:true,enabled:true,scope:{tenantId:'tenant',corpusId:'corpus'},knowledgeConfig:{source:'active',revision:'1',configDigest:hash,indexFingerprint:hash},fields,defaultFilterCount:0});
const config=()=>({schemaVersion:1,ingestion:{parser:'builtin',chunking:{mode:'general',sizeChars:500}},metadata:{fields,filter:[]},answer:{model:'keep-model',contextTokenBudget:4000}});
const revision=(n='1',configuration=config())=>({revision:n,configuration,configDigest:hash,indexFingerprint:hash});
const state=(changes={})=>({version:'1',active:revision(),draft:null,indexChange:'unchanged',...changes});
const load=(payload=state())=>loadMetadataSettings(schema,async()=>Response.json(payload));
test('authorized scope is frozen and metadata-only save preserves all other configuration',async()=>{
  const session=await load();let sent;
  const nextConfig=config();nextConfig.metadata.filter=[{field:'approved',operator:'eq',value:false}];
  const next=await saveMetadataSettings(session,fields,nextConfig.metadata.filter,async(url,opts)=>{
    sent={url,...opts};return Response.json(state({version:'2',draft:revision('2',nextConfig)}));
  });
  assert.equal(sent.url,'/rag-api/knowledge-bases/corpus/config/draft');
  assert.equal(new Headers(sent.headers).get('x-rag-workspace-id'),'tenant');
  const body=JSON.parse(sent.body);assert.equal(body.expectedVersion,'1');assert.deepEqual(body.configuration.ingestion,config().ingestion);
  assert.deepEqual(body.configuration.answer,config().answer);assert.deepEqual(body.configuration.metadata.filter,nextConfig.metadata.filter);
  assert.equal(next.state.version,'2');assert.ok(Object.isFrozen(next.state.draft.configuration));
});
test('all typed filters including null and empty string round trip without loss',()=>{
  const filters=[{field:'label',operator:'in',value:['',null,'null','研发']},{field:'approved',operator:'eq',value:false}];
  assert.deepEqual(metadataFiltersFromDraft(fields,metadataFiltersToDraft(filters)),filters);
  assert.throws(()=>metadataFiltersFromDraft(fields,[{field:'approved',operator:'eq',values:[{kind:'value',text:'0'}]}]));
});
test('activation only submits a saved metadata-only draft, and rebuilding cannot be bypassed',async()=>{
  const changed=config();changed.metadata.filter=[{field:'approved',operator:'eq',value:true}];
  const session=await load(state({version:'2',draft:revision('2',changed)}));assert.equal(metadataActivationBlocker(session),'');
  let sent;
  const result=await activateMetadataSettings(session,async(_url,opts)=>{sent=JSON.parse(opts.body);return Response.json(state({version:'3',active:revision('2',changed),draft:revision('2',changed)}));});
  assert.deepEqual(sent,{expectedVersion:'2',draftRevision:'2'});assert.equal(result.state.active.revision,'2');
  const other=config();other.answer.model='different';
  const changedFields=config();changedFields.metadata.fields=[...fields,{name:'region',type:'string',required:false}];
  for(const input of [state({version:'2',draft:revision('2',other)}),state({version:'2',indexChange:'rebuild-required',draft:revision('2',changed)}),state({version:'2',draft:revision('2',changedFields)}),state({active:null,draft:revision()})]){
    const blocked=await load(input);assert.ok(metadataActivationBlocker(blocked));
    await assert.rejects(activateMetadataSettings(blocked,async()=>assert.fail('blocked')));
  }
});

test('save snapshots mutable fields before await and cannot use an unissued scope session',async()=>{
  const session=await load(),selected=structuredClone(fields),filter=[{field:'approved',operator:'eq',value:false}];let finish,sent;
  const expected=config();expected.metadata.filter=structuredClone(filter);
  const pending=saveMetadataSettings(session,selected,filter,async(_url,options)=>{sent=JSON.parse(options.body);return new Promise(resolve=>{finish=resolve;});});
  selected[0].type='string';filter[0].value=true;
  finish(Response.json(state({version:'2',draft:revision('2',expected)})));await pending;
  assert.equal(sent.configuration.metadata.fields[0].type,'boolean');assert.equal(sent.configuration.metadata.filter[0].value,false);
  await assert.rejects(saveMetadataSettings({state:session.state},fields,[],async()=>assert.fail('forged session')));
});

test('metadata save keeps unrelated changes already present in a draft and still refuses local activation',async()=>{
  const existing=config();existing.answer.model='other-draft-model';const session=await load(state({version:'2',draft:revision('2',existing)}));
  const nextConfig=structuredClone(existing);nextConfig.metadata.filter=[{field:'approved',operator:'eq',value:false}];
  const saved=await saveMetadataSettings(session,fields,nextConfig.metadata.filter,async(_url,options)=>{
    assert.equal(JSON.parse(options.body).configuration.answer.model,'other-draft-model');
    return Response.json(state({version:'3',draft:revision('3',nextConfig)}));
  });assert.match(metadataActivationBlocker(saved),/其他设置变更/);
});
test('HTTP conflicts are definite but lost writes and malformed successful responses remain unknown',async()=>{
  const session=await load();
  await assert.rejects(saveMetadataSettings(session,fields,[],async()=>Response.json({error:{code:'KNOWLEDGE_CONFIG_CONFLICT'}},{status:409})),e=>e.code==='KNOWLEDGE_CONFIG_CONFLICT'&&!(e instanceof ConfigMutationUnknownError));
  for(const send of [async()=>{throw new Error('network');},async()=>Response.json({error:{}},{status:503}),async()=>Response.json(state())]){
    await assert.rejects(saveMetadataSettings(session,fields,[],send),e=>e instanceof ConfigMutationUnknownError&&e.expectedVersion==='1'&&e.operation==='save');
  }
  assert.equal(await loadMetadataSettings(schema,async()=>new Response(null,{status:403})),null);
});
