import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-candidate-filter-protocol.ts');
const f=await import('./test-fixtures/corpus-candidate-filter-protocol-fixture.mjs');
const {publicationMetadataFilterDigest}=await import('./publication-metadata-filter.ts');
const {corpusBuildShardId}=await import('./corpus-build-protocol.ts');
const parse=x=>p.parseCorpusCandidateFilterDocuments(x.snapshot,x.view,x.pinId);
const bad=(work,code='INVALID')=>assert.throws(work,e=>e.code===code&&e.name==='CorpusCandidateFilterProtocolError'&&!Object.hasOwn(e,'cause'));
const rehash=x=>{for(const d of x.snapshot.documents)d.projectionDigest=f.projectionDigest(x.view,x.pinId,d);x.snapshot.receiptDigest=f.receiptDigest(x.snapshot);return x;};

test('complete prepared metadata projection preserves PG text and independent framing',()=>{
 const x=f.filterFixture();const snapshot=parse(x);assert.deepEqual(snapshot,x.snapshot);assert.ok(Object.isFrozen(snapshot.documents[0]));
 assert.equal(p.computeCorpusCandidateFilterProjectionDigest(x.view.viewDigest,x.pinId,snapshot.documents[0]),f.projectionDigest(x.view,x.pinId,snapshot.documents[0]));
 assert.equal(p.computeCorpusCandidateFilterDocumentsDigest(snapshot),f.receiptDigest(snapshot));
 const mask=p.createCorpusCandidateFilterMaskData(snapshot,x.view,[]);assert.equal(mask.maskDigest,f.maskDigest(mask));
 assert.equal(p.computeCorpusCandidateFilterMaskDigest(mask),f.maskDigest(mask));assert.deepEqual(mask.documentIds,['canonical-filter-doc']);assert.equal(mask.pages,null);
 assert.equal(mask.predicateDigest,publicationMetadataFilterDigest([],JSON.parse(x.view.recipeJson).metadataFields));
});
test('projection rejects partial, reordered, duplicate, tombstoned and foreign view or pin data',()=>{
 for(const mutate of [x=>x.snapshot.documents.pop(),x=>x.snapshot.documentCount++,x=>x.snapshot.rootId=f.id(50),x=>x.snapshot.pinId=f.id(51),x=>x.snapshot.viewDigest=f.sha('c'),x=>x.snapshot.visibilityEpoch='3',x=>x.snapshot.documents[0].documentGeneration='01',x=>x.snapshot.documents[0].shardId=(x.snapshot.documents[0].shardId+1)%8,x=>x.snapshot.documents[0].sourceJson='{}',x=>x.snapshot.documents[0].projectionDigest=f.sha('d'),x=>x.snapshot.receiptDigest=f.sha('e'),x=>x.snapshot.extra='raw_source']){
  const x=f.filterFixture();mutate(x);bad(()=>parse(x));
 }
 const x=f.filterFixture({documents:[{documentId:'Z-last'},{documentId:'A-first'}]});x.snapshot.documents.reverse();rehash(x);bad(()=>parse(x));
 const duplicate=f.filterFixture({documents:[{documentId:'same'},{documentId:'same'}]});bad(()=>parse(duplicate));
 const retired=f.filterFixture();retired.view.tombstones=['canonical-filter-doc'];bad(()=>parse(retired));
});
test('canonical source is closed, schema-bound, timestamp-valid and never exposes raw bytes',()=>{
 for(const source of [{originalName:'x',sourceKind:'pdf',documentMetadata:{undeclared:'x'}},{originalName:' x',sourceKind:'pdf',documentMetadata:{}},{originalName:'x',sourceKind:'pdf',documentMetadata:{department:7}},{originalName:'x',sourceKind:'pdf',documentMetadata:{},sourceBytes:'private'}]){
  const x=f.filterFixture({documents:[{documentId:'d',sourceJson:JSON.stringify(source)}]});bad(()=>parse(x));
 }
 const x=f.filterFixture();x.snapshot.documents[0].sourceCreatedAt='2026-02-30T00:00:00Z';rehash(x);bad(()=>parse(x));
});
test('date representations, explicit null and missing use the existing canonical matcher',()=>{
 const metadataFields=[{name:'released',type:'date',required:false},{name:'department',type:'string',required:false}];
 const x=f.filterFixture({metadataFields,documents:[{documentId:'equivalent',metadata:{released:'2026-11-11T13:00:00+08:00',department:null}},{documentId:'missing',metadata:{}},{documentId:'other',metadata:{released:'2026-11-12T05:00:00Z',department:'sales'}}]});
 const request=[{field:'released',operator:'eq',value:'2026-11-11T05:00:00.000Z'},{field:'department',operator:'eq',value:null}];
 assert.deepEqual(p.createCorpusCandidateFilterMaskData(parse(x),x.view,request).documentIds,['equivalent']);
 assert.deepEqual(p.createCorpusCandidateFilterMaskData(parse(x),x.view,[{field:'department',operator:'in',value:[null,'sales']}]).documentIds,['equivalent','other']);
});
test('defaults and requested predicates are ANDed and upload time uses physical millisecond ISO',()=>{
 const x=f.filterFixture({defaultFilter:[{field:'department',operator:'eq',value:'research'}],documents:[{documentId:'a',metadata:{department:'research'}},{documentId:'b',metadata:{department:'sales'}}]});
 const mask=p.createCorpusCandidateFilterMaskData(parse(x),x.view,[{field:'uploaded_at',operator:'eq',value:'2026-11-11T13:00:00.123+08:00'}]);assert.deepEqual(mask.documentIds,['a']);
 assert.deepEqual(p.createCorpusCandidateFilterMaskData(parse(x),x.view,[{field:'department',operator:'eq',value:'sales'}]).documentIds,[]);
 bad(()=>p.createCorpusCandidateFilterMaskData(parse(x),x.view,[{field:'unknown',operator:'eq',value:'x'}]));
});
test('page predicates are separate integer intersections and missing page never matches null',()=>{
 const x=f.filterFixture();const snapshot=parse(x);
 for(const [filters,want] of [ [[{field:'page_number',operator:'eq',value:null}],[]], [[{field:'page_number',operator:'in',value:[null,1.5,2,3]},{field:'page_number',operator:'in',value:[2,4]}],[2]], [[{field:'page_number',operator:'eq',value:2},{field:'page_number',operator:'eq',value:3}],[]] ]){
  const mask=p.createCorpusCandidateFilterMaskData(snapshot,x.view,filters);assert.deepEqual(mask.pages,want);assert.deepEqual(mask.documentIds,['canonical-filter-doc']);
 }
});
test('compiler retains exact base fences and adds only bound positive IDs and page terms',()=>{
 const x=f.filterFixture({documents:[{documentId:'quote"\\恶意',metadata:{department:'research'}}],tombstones:['withdrawn']});
 const mask=p.createCorpusCandidateFilterMaskData(parse(x),x.view,[{field:'page_number',operator:'eq',value:2}]);const compiled=p.compileCorpusCandidateMetadataFilterData(x.baseFilters,mask);
 assert.equal(compiled.length,x.baseFilters.length);
 for(let i=0;i<compiled.length;i++){const c=compiled[i],b=x.baseFilters[i];assert.equal(c.resourceId,b.resourceId);assert.equal(c.resourceName,b.resourceName);assert.equal(c.physicalGeneration,b.physicalGeneration);
  const ids=mask.documentIds.filter(id=>corpusBuildShardId(id)===b.shardId);assert.equal(c.skip,ids.length===0);
  if(c.skip)continue;
  if(c.provider==='milvus'){assert.ok(c.milvus.expression.startsWith(b.milvus.expression+' && '));assert.equal(c.milvus.expression.includes(mask.documentIds[0]),false);assert.deepEqual(c.milvus.parameters.allowedDocumentIds,ids);assert.deepEqual(c.milvus.parameters.allowedPages,[2]);assert.equal(c.milvus.parameters.tombstone0,'withdrawn');}
  else{assert.deepEqual(c.elasticsearch.query.bool.filter[0],b.elasticsearch.query);assert.deepEqual(c.elasticsearch.query.bool.filter[1],{terms:{document_id:ids}});assert.deepEqual(c.elasticsearch.query.bool.filter[2],{terms:{page:[2]}});}
 }
 assert.deepEqual(x.baseFilters,f.filterFixture({documents:[{documentId:'quote"\\恶意',metadata:{department:'research'}}],tombstones:['withdrawn']}).baseFilters);
});
test('empty document mask and empty page intersection compile skip plus fail-closed backend predicates',()=>{
 const x=f.filterFixture();for(const filters of [[{field:'department',operator:'eq',value:'none'}],[{field:'page_number',operator:'eq',value:null}]]){
  const mask=p.createCorpusCandidateFilterMaskData(parse(x),x.view,filters);for(const c of p.compileCorpusCandidateMetadataFilterData(x.baseFilters,mask)){assert.equal(c.skip,true);if(c.provider==='milvus')assert.deepEqual(c.milvus,{expression:'id == {noCandidates}',parameters:{noCandidates:''}});else assert.deepEqual(c.elasticsearch.query,{match_none:{}});}
 }
 const empty=f.filterFixture({documents:[]});assert.equal(parse(empty).documentCount,0);assert.deepEqual(p.createCorpusCandidateFilterMaskData(parse(empty),empty.view,[]).documentIds,[]);
});
test('all protocol entry points reject hooks, hidden fields, symbols, sparse arrays and proxies without execution',()=>{
 const x=f.filterFixture();let hooks=0;const getter={...x.snapshot};Object.defineProperty(getter,'viewDigest',{enumerable:true,get(){hooks++;return x.view.viewDigest;}});bad(()=>p.parseCorpusCandidateFilterDocuments(getter,x.view,x.pinId));
 const proxy=new Proxy(x.snapshot,{ownKeys(){hooks++;throw Error('raw');},get(){hooks++;throw Error('raw');}});bad(()=>p.parseCorpusCandidateFilterDocuments(proxy,x.view,x.pinId));
 const proto=Object.create(new Proxy({},{get(){hooks++;throw Error('raw');}}));bad(()=>p.parseCorpusCandidateFilterDocuments(proto,x.view,x.pinId));
 for(const mutate of [v=>Object.defineProperty(v,'secret',{value:'x'}),v=>v[Symbol('x')]='private',v=>v.toJSON=()=>{hooks++;throw Error('raw');}]){const v=structuredClone(x.snapshot);mutate(v);bad(()=>p.parseCorpusCandidateFilterDocuments(v,x.view,x.pinId));}
 const sparse=structuredClone(x.snapshot);delete sparse.documents[0];bad(()=>p.parseCorpusCandidateFilterDocuments(sparse,x.view,x.pinId));
 const request=[];Object.defineProperty(request,'0',{get(){hooks++;return {};},enumerable:true});bad(()=>p.createCorpusCandidateFilterMaskData(parse(x),x.view,request));
 const pinGetter=structuredClone(x.snapshot);Object.defineProperty(pinGetter,'pinId',{enumerable:true,get(){hooks++;return x.pinId;}});bad(()=>p.createCorpusCandidateFilterMaskData(pinGetter,x.view,[]));
 const mask=p.createCorpusCandidateFilterMaskData(parse(x),x.view,[]);bad(()=>p.compileCorpusCandidateMetadataFilterData(new Proxy(x.baseFilters,{get(){hooks++;throw Error('private');}}),mask));assert.equal(hooks,0);
});
test('complete snapshot accepts 1000 documents and uses UTF8 C order rather than UTF16 sort',()=>{
 const documents=Array.from({length:998},(_,i)=>({documentId:'doc-'+String(i).padStart(4,'0')}));documents.push({documentId:'\u{10000}'},{documentId:'\ue000'});
 const x=f.filterFixture({documents});assert.equal(parse(x).documents.length,1000);assert.deepEqual(parse(x).documents.slice(-2).map(d=>d.documentId),['\ue000','\u{10000}']);
 const mask=p.createCorpusCandidateFilterMaskData(parse(x),x.view,[]);assert.equal(mask.documentIds.length,1000);
});
test('raw count, source, snapshot, request and whole compiled package budgets reject rather than truncate',()=>{
 const x=f.filterFixture();const many=structuredClone(x.snapshot);many.documents=Array(1001).fill(many.documents[0]);bad(()=>p.parseCorpusCandidateFilterDocuments(many,x.view,x.pinId),'CAPACITY');
 const source=f.filterFixture({documents:[{documentId:'x',sourceJson:' '.repeat(16385)}]});bad(()=>parse(source),'CAPACITY');
 const huge=f.filterFixture({documents:Array.from({length:1000},(_,i)=>({documentId:'document-'+String(i).padStart(4,'0'),sourceJson:' '.repeat(16300)+JSON.stringify({originalName:'x',sourceKind:'pdf',documentMetadata:{}})}))});bad(()=>parse(huge),'CAPACITY');
 bad(()=>p.createCorpusCandidateFilterMaskData(parse(x),x.view,Array(1001).fill({field:'filename',operator:'eq',value:'x'})),'CAPACITY');
 const mask=structuredClone(p.createCorpusCandidateFilterMaskData(parse(x),x.view,[]));mask.documentIds=Array.from({length:1000},(_,i)=>'doc-'+String(i).padStart(4,'0')+'-'+'x'.repeat(244));mask.maskDigest=f.maskDigest(mask);bad(()=>p.compileCorpusCandidateMetadataFilterData(f.filterFixture({documents:mask.documentIds.map(documentId=>({documentId}))}).baseFilters,mask),'CAPACITY');
});
