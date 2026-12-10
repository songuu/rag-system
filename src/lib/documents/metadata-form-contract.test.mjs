import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {parseMetadataSchema,metadataRequestHeaders,parseDocumentMetadataValues,metadataDraftValues,metadataDraftFilters}=await import('./metadata-form-contract.ts');
const fields=[{name:'department',type:'string',required:true},{name:'approved',type:'boolean',required:false},{name:'priority',type:'number',required:false},{name:'effective_date',type:'date',required:false}];
const schema=()=>parseMetadataSchema({success:true,enabled:true,scope:{tenantId:'test',corpusId:'test'},knowledgeConfig:{source:'active',revision:'3',configDigest:'sha256:'+'a'.repeat(64),indexFingerprint:'sha256:'+'b'.repeat(64)},fields,defaultFilterCount:1});
test('typed metadata drafts preserve false/zero/null and reject missing or malformed values',()=>{
  assert.deepEqual(metadataDraftValues(fields,{department:{mode:'value',text:'工程'},approved:{mode:'value',text:'false'},priority:{mode:'value',text:'0'},effective_date:{mode:'null',text:''}}),{department:'工程',approved:false,priority:0,effective_date:null});
  for(const draft of [{},{department:{mode:'null',text:''}},{department:{mode:'value',text:' '}}])assert.throws(()=>metadataDraftValues(fields,draft));
  for(const value of [{department:'x',priority:'1'},{department:'x',effective_date:'2026-02-31'},{department:'x',tenant_id:'other'}])assert.throws(()=>parseDocumentMetadataValues(value,fields));
});
test('schema projection is immutable and headers bind its original scope and revision',()=>{
  const selected=schema();assert.ok(selected.enabled);assert.ok(Object.isFrozen(selected.fields[0]));
  assert.equal(metadataRequestHeaders(selected)['x-rag-knowledge-config-revision'],'3');
  assert.equal(metadataRequestHeaders(selected)['x-rag-corpus-id'],'test');
  for(const bad of [{...selected,fields:[{name:'role',type:'string',required:false}]},{...selected,knowledgeConfig:{...selected.knowledgeConfig,revision:null}}])assert.throws(()=>parseMetadataSchema({success:true,...bad}));
});
test('filter drafts append typed AND conditions, bound lists and retain server defaults',()=>{
  assert.deepEqual(metadataDraftFilters(schema(),[{field:'approved',operator:'eq',text:'false'},{field:'priority',operator:'in',text:'0\n2'},{field:'effective_date',operator:'null',text:''}]),[{field:'approved',operator:'eq',value:false},{field:'priority',operator:'in',value:[0,2]},{field:'effective_date',operator:'eq',value:null}]);
  assert.throws(()=>metadataDraftFilters(schema(),[{field:'priority',operator:'eq',text:''}]));
  assert.throws(()=>metadataDraftFilters(schema(),Array.from({length:32},()=>({field:'approved',operator:'eq',text:'true'}))));
  assert.throws(()=>metadataDraftFilters(schema(),[{field:'role',operator:'eq',text:'owner'}]));
  assert.throws(()=>metadataDraftFilters(schema(),[{field:'priority',operator:'in',text:Array(65).fill('1').join('\n')}]));
});
