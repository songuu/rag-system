import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {parsePublicationMetadataFilter,matchesPublicationMetadataFilter,resolvePublicationMetadataFilter}=await import('./publication-metadata-filter.ts');
const {parseDocumentSearchRequest}=await import('./document-search-contract.ts');
const {validateAskInput}=await import('../security/request-validation.ts');
const document={originalName:'报销.pdf',sourceKind:'pdf',createdAt:'2026-11-10T08:00:00.000Z'};
const chunk={page:2};
test('custom filters require the frozen schema and compare protected manifest values without coercion',()=>{
  const fields=[{name:'department',type:'string',required:true},{name:'approved',type:'boolean',required:false},{name:'effective_date',type:'date',required:false}];
  const filters=[{field:'department',operator:'eq',value:'engineering'},{field:'approved',operator:'eq',value:false},
    {field:'effective_date',operator:'eq',value:'2026-11-10T16:00:00+08:00'}];
  const source={...document,documentMetadata:{department:'engineering',approved:false,effective_date:'2026-11-10T08:00:00Z'}};
  assert.throws(()=>parsePublicationMetadataFilter(filters));
  const parsed=parsePublicationMetadataFilter(filters,fields);assert.equal(matchesPublicationMetadataFilter(source,chunk,parsed,fields),true);
  assert.equal(matchesPublicationMetadataFilter(document,chunk,parsed,fields),false);
  assert.throws(()=>parsePublicationMetadataFilter([{field:'approved',operator:'eq',value:'false'}],fields));
  assert.throws(()=>resolvePublicationMetadataFilter([], [{field:'unknown',operator:'eq',value:'x'}], fields));
  assert.equal(resolvePublicationMetadataFilter([filters[0]],[],fields).length,1);
  const nullDate=[{field:'effective_date',operator:'eq',value:null}];
  assert.equal(matchesPublicationMetadataFilter({...source,documentMetadata:{effective_date:null}},chunk,nullDate,fields),true);
  assert.equal(matchesPublicationMetadataFilter({...source,documentMetadata:{}},chunk,nullDate,fields),false);
});

test('builtin metadata is typed and all clauses intersect without coercion or scope access',()=>{
  const filters=parsePublicationMetadataFilter([
    {field:'filename',operator:'eq',value:'报销.pdf'},{field:'file_type',operator:'in',value:['pdf','docx']},
    {field:'page_number',operator:'eq',value:2},{field:'uploaded_at',operator:'eq',value:'2026-11-10T16:00:00+08:00'},
  ]);
  assert.equal(matchesPublicationMetadataFilter(document,chunk,filters),true);
  assert.equal(matchesPublicationMetadataFilter(document,{page:1},filters),false);
  assert.equal(matchesPublicationMetadataFilter({...document,createdAt:undefined},chunk,filters),false);
  assert.equal(matchesPublicationMetadataFilter(document,{},[{field:'page_number',operator:'eq',value:null}]),false);
  assert.equal(matchesPublicationMetadataFilter(document,chunk,[]),true);
  for(const value of [
    [{field:'tenant_id',operator:'eq',value:'other'}],[{field:'department',operator:'eq',value:'财务'}],
    [{field:'page_number',operator:'eq',value:'2'}],[{field:'filename',operator:'regex',value:'.*'}],
    [{field:'uploaded_at',operator:'eq',value:'2026-02-30'}],[{field:'filename',operator:'eq',value:'x',scope:'forged'}],
    Array(33).fill({field:'filename',operator:'eq',value:'a'}),
  ])assert.throws(()=>parsePublicationMetadataFilter(value),error=>error.status===422);
});

test('Ask and search accept the same bounded filter contract and legacy Ask rejects it explicitly',()=>{
  const metadataFilter=[{field:'page_number',operator:'in',value:[1,2]}];
  assert.deepEqual(parseDocumentSearchRequest({query:'question',metadataFilter}).metadataFilter,metadataFilter);
  assert.deepEqual(validateAskInput({question:'question',metadataFilter},{RAG_UNIFIED_PUBLICATION_MODE:'active'}).metadataFilter,metadataFilter);
  assert.throws(()=>validateAskInput({question:'question',metadataFilter},{}),error=>error.status===422);
  assert.throws(()=>parseDocumentSearchRequest({query:'question',metadataFilter:[{field:'corpus_id',operator:'eq',value:'forged'}]}));
});

test('default filters cannot be cleared and their clauses count toward the same effective budget',()=>{
  const defaults=[{field:'filename',operator:'eq',value:'a.pdf'}];
  assert.deepEqual(resolvePublicationMetadataFilter(defaults,[]),defaults);
  assert.deepEqual(resolvePublicationMetadataFilter(defaults,[{field:'page_number',operator:'eq',value:2}]),[...defaults,{field:'page_number',operator:'eq',value:2}]);
  assert.throws(()=>resolvePublicationMetadataFilter(Array(32).fill(defaults[0]),defaults),error=>error.status===422);
});
