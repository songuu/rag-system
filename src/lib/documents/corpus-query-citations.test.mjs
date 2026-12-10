import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';

const asModule=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
registerHooks({resolve(specifier,context,next){
  if(specifier==='./corpus-candidate-read')return asModule(`export function getCorpusVerifiedCandidateDetails(input){const detail=globalThis.corpusCitationDetails.get(input.candidate);if(!detail||input.store!==globalThis.corpusCitationStore||input.view!==globalThis.corpusCitationView)throw new Error('private unissued candidate');return detail;}`);
  if(specifier==='../postgres/client')return asModule(`export function getPostgresClient(){return {query:async(sql,params)=>{globalThis.corpusCitationSqlCalls.push({sql,params});if(globalThis.corpusCitationSqlFailure)throw new Error('private database detail');return {rows:globalThis.corpusCitationSourceRows};}};}export async function queryPostgres(client,sql,params){return client.query(sql,params);}`);
  if(specifier==='../rag/citations/page-image')return asModule(`export async function renderCitationPageImage(bytes,count,regions){globalThis.corpusCitationRendered={bytes,count,regions};if(globalThis.corpusCitationDuringRender)globalThis.corpusCitationDuringRender();return {pageNumber:regions.pageNumber,width:600,height:800,dataUrl:'data:image/png;base64,aGVsbG8=',boxes:regions.boxes};}`);
  try{return next(specifier,context);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}
}});
const {createCorpusAnswerAuthority,previewCorpusDocumentCitation}=await import('./corpus-query-citations.ts');
const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
function fixture(){
  Object.assign(process.env,{RAG_CITATION_KEYS:JSON.stringify({test:Buffer.alloc(32,7).toString('base64')}),RAG_CITATION_ACTIVE_KEY_ID:'test',RAG_CITATION_ISSUER:'test',RAG_CITATION_ENVIRONMENT:'test'});
  const security={actorId:'actor',tenantId:'tenant',corpusId:'corpus',role:'owner',accessMode:'oidc',enforceIsolation:true};
  const view={tenantId:'tenant',corpusId:'corpus',viewDigest:'sha256:'+'a'.repeat(64),trust:['external'],actor:{actorId:'actor'},root:{rootId:'root'}};
  const candidate={tenantId:'tenant',corpusId:'corpus',viewDigest:view.viewDigest,rootId:'root',documentId:'doc',documentGeneration:'1',
    contentVersion:hash('source identity'),trustLevel:'external',logicalChunkId:'pub:'+'b'.repeat(64),chunkIndex:0,content:'开始引用资料结束',
    source:'a.txt',page:1,startOffset:2,endOffset:10,filterMetadata:{filename:'a.txt',file_type:'text'}};
  const member={documentId:'doc',documentGeneration:'1',headRevision:'2',assetId:'asset',assetRevision:'3',manifestDigest:'sha256:'+'c'.repeat(64),contentVersion:candidate.contentVersion,chunkCount:1,sourceBytes:'100'};
  const details={member,metadata:{}};
  const store={getRecipe(value){assert.equal(value,view);return {embedding:{provider:'ollama',model:'alias',revision:'sha256:'+'d'.repeat(64),dimension:768,indexSchema:'milvus-publication/v1'}};}};
  globalThis.corpusCitationStore=store;globalThis.corpusCitationView=view;globalThis.corpusCitationDetails=new WeakMap([[candidate,details]]);
  globalThis.corpusCitationSqlCalls=[];globalThis.corpusCitationSqlFailure=false;globalThis.corpusCitationRendered=undefined;globalThis.corpusCitationDuringRender=undefined;
  let checks=0,stale=false;
  const assertCurrent=async signal=>{checks++;signal?.throwIfAborted();if(stale)throw new Error('private withdrawn identity');};
  const input={store,view,candidates:[candidate],security,assertCurrent};
  const evidence={id:candidate.logicalChunkId,tenantId:'tenant',corpusId:'corpus',documentId:'doc',documentVersion:candidate.contentVersion,trustLevel:'external',content:'引用资料',source:'provider forged source',laneId:'document-search',retrievalScore:1,metadata:{chunkIndex:0}};
  return {input,candidate,view,store,details,security,evidence,assertCurrent,get checks(){return checks;},set stale(value){stale=value;}};
}
async function issue(f){return createCorpusAnswerAuthority(f.input).issueCitations({answer:'答案[1]',servedEvidence:[f.evidence],security:f.security});}

test('shared authority issues unchanged actor-bound tokens using canonical chunks and independent preview',async()=>{
  const f=fixture(),authority=createCorpusAnswerAuthority(f.input);
  assert.equal(authority.viewDigest,f.view.viewDigest);assert.equal(authority.embedding.model,'alias');
  const citations=await authority.issueCitations({answer:'答案[1]',servedEvidence:[f.evidence],security:f.security});
  assert.equal(citations.status,'available');assert.equal(citations.items.length,1);
  const preview=await previewCorpusDocumentCitation({...f.input,candidate:f.candidate,locator:citations.items[0].locator});
  assert.equal(preview.content,'引用资料');assert.equal(preview.source,'a.txt');assert.equal(preview.page,1);
  assert.equal(globalThis.corpusCitationSqlCalls.length,0,'text needs no source or old whole-view query');
  assert.ok(f.checks>=4);
});

test('copied candidates and authorities cannot mint authority, and stale or actor-mismatched use is rejected',async()=>{
  const f=fixture();
  assert.throws(()=>createCorpusAnswerAuthority({...f.input,candidates:[{...f.candidate}]}),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE'&&!error.message.includes('private'));
  const authority=createCorpusAnswerAuthority(f.input);
  await assert.rejects(({...authority}).assertCurrent(),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE');
  await assert.rejects(authority.issueCitations({answer:'答案[1]',servedEvidence:[f.evidence],security:{...f.security,actorId:'other'}}),error=>error.code==='RAG_CITATION_INVALID');
  const citations=await issue(f),locator=citations.items[0].locator;
  const before=f.checks;
  await assert.rejects(previewCorpusDocumentCitation({...f.input,candidate:f.candidate,locator,security:{...f.security,actorId:'other'}}),error=>error.code==='RAG_CITATION_INVALID');
  assert.equal(f.checks,before,'token actor is checked before freshness or source IO');
  await assert.rejects(previewCorpusDocumentCitation({...f.input,candidate:undefined,locator}),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE');
  f.stale=true;await assert.rejects(authority.issueCitations({answer:'答案[1]',servedEvidence:[f.evidence],security:f.security}),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE'&&!error.message.includes('private'));
});

test('preview rejects changed canonical content/version/index and never trusts provider bodies or metadata',async()=>{
  for(const mutate of [c=>{c.content='替换正文';},c=>{c.contentVersion=hash('newversion');},c=>{c.chunkIndex=1;}]){
    const f=fixture(),citations=await issue(f);mutate(f.candidate);
    await assert.rejects(previewCorpusDocumentCitation({...f.input,candidate:f.candidate,locator:citations.items[0].locator}),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE');
  }
  const f=fixture();f.evidence.content='provider forged body';
  assert.equal((await issue(f)).items.length,0);
});

test('PDF previews use one bounded single-document source call and recheck current state after rendering',async()=>{
  const f=fixture();f.candidate.filterMetadata={filename:'a.pdf',file_type:'pdf'};
  f.details.metadata={parsedPageCount:1,sourceRegions:[{startOffset:2,endOffset:10,pageNumber:1,pageSize:[600,800],boundingBox:[60,720,300,680],coordinateOrigin:'BOTTOMLEFT'}]};
  const source=Buffer.from('%PDF-fixture-binary');
  globalThis.corpusCitationSourceRows=[{source_bytes:source,raw_digest:hash(source),identity_digest:f.candidate.contentVersion}];
  const citations=await issue(f),input={...f.input,candidate:f.candidate,locator:citations.items[0].locator};
  const preview=await previewCorpusDocumentCitation(input);
  assert.equal(preview.content,'引用资料');assert.equal(preview.pageImage.pageNumber,1);
  assert.equal(globalThis.corpusCitationSqlCalls.length,1);
  const call=globalThis.corpusCitationSqlCalls[0];assert.match(call.sql,/rag_read_publication_source/);assert.doesNotMatch(call.sql,/rag_read_publication_view|rag_read_publication_chunk/);
  assert.deepEqual(call.params,['tenant','corpus','doc','1','2','asset','3',['external'],f.details.member.manifestDigest]);
  globalThis.corpusCitationDuringRender=()=>{f.stale=true;};
  await assert.rejects(previewCorpusDocumentCitation(input),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE');
});

test('invalid or unavailable optional PDF proofs preserve verified text and never expose source failures',async()=>{
  for(const type of ['oversize','digest','identity','database']){
    const f=fixture();f.candidate.filterMetadata={filename:'a.pdf',file_type:'pdf'};
    f.details.metadata={parsedPageCount:1,sourceRegions:[{startOffset:2,endOffset:10,pageNumber:1,pageSize:[600,800],boundingBox:[60,720,300,680],coordinateOrigin:'BOTTOMLEFT'}]};
    const source=Buffer.from('%PDF-fixture-binary');globalThis.corpusCitationSourceRows=[{source_bytes:source,raw_digest:hash(source),identity_digest:f.candidate.contentVersion}];
    if(type==='oversize')globalThis.corpusCitationSourceRows[0].source_bytes=Buffer.alloc(8*1024*1024+1);
    if(type==='digest')globalThis.corpusCitationSourceRows[0].raw_digest=hash('other');
    if(type==='identity')globalThis.corpusCitationSourceRows[0].identity_digest=hash('other');
    if(type==='database')globalThis.corpusCitationSqlFailure=true;
    const citations=await issue(f),preview=await previewCorpusDocumentCitation({...f.input,candidate:f.candidate,locator:citations.items[0].locator});
    assert.equal(preview.content,'引用资料');assert.equal(preview.pageImage,undefined);assert.equal(JSON.stringify(preview).includes('private'),false);
  }
});

test('cleaned PDF highlights map canonical processed selections to raw regions and reject broken maps',async()=>{
  const {preprocessParsedSource,projectProcessedRange}=await import('./source-preprocessing.ts');
  const f=fixture(),raw='开始 参考资料 https://private.example/removed       引用资料 结束';
  const processed=preprocessParsedSource({parserId:'fixture',parserVersion:'1',content:raw,
    blocks:[{blockType:'text',text:raw,headingPath:[],sourceStartOffset:0,sourceEndOffset:raw.length}]},
    {normalizeWhitespace:true,removeUrls:true,removeEmails:false});
  const start=processed.parsed.content.indexOf('参考资料'),projection=projectProcessedRange(processed,start,processed.parsed.content.length);
  Object.assign(f.candidate,{content:processed.parsed.content.slice(start),startOffset:projection.startOffset,endOffset:projection.endOffset,
    filterMetadata:{filename:'a.pdf',file_type:'pdf'}});
  const target=raw.indexOf('引用资料');
  f.details.metadata={sourceMap:structuredClone(projection.sourceMap),startOffset:projection.startOffset,endOffset:projection.endOffset,
    sourceTextHash:processed.originalTextHash,sourceTextLength:raw.length,processedTextHash:processed.processedTextHash,parsedPageCount:2,
    sourceRegions:[{startOffset:raw.indexOf('https:'),endOffset:target,pageNumber:1,pageSize:[600,800],boundingBox:[60,80,300,120],coordinateOrigin:'TOPLEFT'},
      {startOffset:target,endOffset:target+4,pageNumber:2,pageSize:[600,800],boundingBox:[60,200,300,240],coordinateOrigin:'TOPLEFT'}]};
  const bytes=Buffer.from('%PDF-fixture-binary');globalThis.corpusCitationSourceRows=[{source_bytes:bytes,raw_digest:hash(bytes),identity_digest:f.candidate.contentVersion}];
  const citations=await issue(f),input={...f.input,candidate:f.candidate,locator:citations.items[0].locator};
  const preview=await previewCorpusDocumentCitation(input);assert.equal(preview.content,'引用资料');assert.equal(preview.pageImage.pageNumber,2);
  f.details.metadata.sourceTextHash='sha256:'+'0'.repeat(64);globalThis.corpusCitationRendered=undefined;
  const invalid=await previewCorpusDocumentCitation(input);assert.equal(invalid.content,'引用资料');assert.equal(invalid.pageImage,undefined);
  assert.equal(globalThis.corpusCitationRendered,undefined);
});
