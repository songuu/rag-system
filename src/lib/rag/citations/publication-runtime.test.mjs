import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
const modules={
  '../../postgres/client':`export function getPostgresClient(){return {};}`,
  '../../documents/publication-reader-capability':`export async function assertPublicationReaderPostgresCapability(){}`,
  '../../documents/publication-view':`export async function readPublicationView(){if(globalThis.publishedCitationViewGate)await globalThis.publishedCitationViewGate;return {documents:globalThis.publishedCitationRevoked?[]:[globalThis.publishedCitationDocument]};} export async function assertPublicationViewCurrent(){if(globalThis.publishedCitationRevoked)throw new Error('view changed');} export async function readPublicationChunk(){globalThis.publishedCitationSourceReads++;return {content:globalThis.publishedCitationChunkContent??globalThis.publishedCitationText.slice(2,6),metadata:globalThis.publishedCitationMetadata??{}};} export async function readPublicationSource(){globalThis.publishedCitationOriginalReads++;return {bytes:Buffer.from('%PDF-fixture-binary'),identityBytes:Buffer.from('BINARY-NOT-TEXT')};}`,
  './page-image':`export async function renderCitationPageImage(_bytes,_count,regions){globalThis.publishedCitationRenderedRegions=regions;if(globalThis.publishedCitationRenderGate)await globalThis.publishedCitationRenderGate();return {pageNumber:regions.pageNumber,width:600,height:800,dataUrl:'data:image/png;base64,aGVsbG8=',boxes:regions.boxes};}`,
  '../../documents/corpus-query-runtime':`export async function previewCorpusCitation(input){globalThis.publishedCorpusPreviewCalls??=[];globalThis.publishedCorpusPreviewCalls.push(input);return {success:true,source:'shared.pdf',content:'shared canonical text',contentTruncated:false,relations:[]};}`,
};
registerHooks({resolve(s,c,n){if(modules[s])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(modules[s])};try{return n(s,c);}catch(e){if(e?.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {issuePublishedAnswerCitations,previewPublishedCitation}=await import('./publication-runtime.ts');
const {preprocessParsedSource,projectProcessedRange}=await import('../../documents/source-preprocessing.ts');
const hash=text=>createHash('sha256').update(text).digest('hex');
const security={tenantId:'tenant',corpusId:'corpus',actorId:'actor',role:'viewer',accessMode:'single-tenant-token',enforceIsolation:true};
const evidence={id:'chunk',tenantId:'tenant',corpusId:'corpus',documentId:'doc',documentVersion:'v1',trustLevel:'external',content:'引用资料',source:'source.txt',laneId:'document-search',retrievalScore:1,metadata:{chunkIndex:0}};
function setup(){Object.assign(process.env,{RAG_CITATION_KEYS:JSON.stringify({test:Buffer.alloc(32,7).toString('base64')}),RAG_CITATION_ACTIVE_KEY_ID:'test',RAG_CITATION_ISSUER:'test',RAG_CITATION_ENVIRONMENT:'test'});globalThis.publishedCitationViewGate=undefined;globalThis.publishedCitationRenderGate=undefined;globalThis.publishedCitationMetadata=undefined;globalThis.publishedCitationChunkContent=undefined;globalThis.publishedCitationRenderedRegions=undefined;globalThis.publishedCitationOriginalReads=0;globalThis.publishedCitationRevoked=false;globalThis.publishedCitationSourceReads=0;globalThis.publishedCitationText='开始引用资料结束';globalThis.publishedCitationDocument={documentId:'doc',contentVersion:'v1',generation:'1',revision:'2',assetRevision:'5',originalName:'source.txt',sourceChunks:[{id:'chunk',chunkIndex:0,startOffset:2,endOffset:6,page:1,contentDigest:'sha256:'+hash('引用资料')}]};}
test('published citations reconstruct a signed source slice and preview it',async()=>{setup();const issued=await issuePublishedAnswerCitations({answer:'答案[1]',servedEvidence:[evidence],security});assert.equal(issued.status,'available');assert.equal(issued.items.length,1);const preview=await previewPublishedCitation({locator:issued.items[0].locator,security});assert.equal(preview.content,'引用资料');assert.equal(preview.source,'source.txt');assert.equal(preview.page,1);});
test('private corpus preview validates token actor first and enters the shared point lookup bridge only for OIDC owner',async()=>{
  setup();const issued=await issuePublishedAnswerCitations({answer:'答案[1]',servedEvidence:[evidence],security});
  const previous=process.env.RAG_CORPUS_QUERY_MODE;process.env.RAG_CORPUS_QUERY_MODE='private-canary';
  const owner={...security,role:'owner',accessMode:'oidc'};globalThis.publishedCorpusPreviewCalls=[];
  try{
    const preview=await previewPublishedCitation({locator:issued.items[0].locator,security:owner});
    assert.equal(preview.content,'shared canonical text');assert.equal(globalThis.publishedCorpusPreviewCalls.length,1);
    assert.equal(globalThis.publishedCorpusPreviewCalls[0].security,owner);
    await assert.rejects(previewPublishedCitation({locator:issued.items[0].locator,security:{...owner,actorId:'other'}}),error=>error.code==='RAG_CITATION_INVALID');
    await assert.rejects(previewPublishedCitation({locator:issued.items[0].locator,security}),error=>error.code==='RAG_CITATION_SOURCE_UNAVAILABLE');
    assert.equal(globalThis.publishedCorpusPreviewCalls.length,1);
  }finally{if(previous===undefined)delete process.env.RAG_CORPUS_QUERY_MODE;else process.env.RAG_CORPUS_QUERY_MODE=previous;}
});
test('revocation, actor mismatch and source tampering never expose source content',async()=>{setup();const issued=await issuePublishedAnswerCitations({answer:'答案[1]',servedEvidence:[evidence],security});const locator=issued.items[0].locator;globalThis.publishedCitationSourceReads=0;await assert.rejects(previewPublishedCitation({locator,security:{...security,actorId:'other'}}),e=>e.code==='RAG_CITATION_INVALID');assert.equal(globalThis.publishedCitationSourceReads,0);globalThis.publishedCitationRevoked=true;await assert.rejects(previewPublishedCitation({locator,security}),e=>e.code==='RAG_CITATION_SOURCE_UNAVAILABLE');assert.equal(globalThis.publishedCitationSourceReads,0);globalThis.publishedCitationRevoked=false;globalThis.publishedCitationText='开始错误资料结束';await assert.rejects(previewPublishedCitation({locator,security}),e=>e.code==='RAG_CITATION_SOURCE_UNAVAILABLE');});
test('multiple citations to the same immutable chunk read it only once',async()=>{setup();const issued=await issuePublishedAnswerCitations({answer:'答案[1][2]',servedEvidence:[evidence,evidence],security});assert.equal(issued.items.length,2);assert.equal(globalThis.publishedCitationSourceReads,1);});
test('cancellation during a hanging view read returns before it settles and never reads sources late',async()=>{setup();let release;globalThis.publishedCitationViewGate=new Promise(resolve=>{release=resolve;});const controller=new AbortController();const pending=issuePublishedAnswerCitations({answer:'答案[1]',servedEvidence:[evidence],security,signal:controller.signal});await new Promise(resolve=>setImmediate(resolve));controller.abort();await assert.rejects(pending);release();await new Promise(resolve=>setImmediate(resolve));assert.equal(globalThis.publishedCitationSourceReads,0);});

test('PDF previews read verified parsed chunks, project page geometry and recheck revocation after rendering',async()=>{
  setup();globalThis.publishedCitationDocument.contentType='application/pdf';globalThis.publishedCitationDocument.byteSize=100;
  globalThis.publishedCitationMetadata={parsedPageCount:1,sourceRegions:[{startOffset:2,endOffset:6,pageNumber:1,pageSize:[600,800],boundingBox:[60,720,300,680],coordinateOrigin:'BOTTOMLEFT'}]};
  const issued=await issuePublishedAnswerCitations({answer:'答案[1]',servedEvidence:[evidence],security});
  const locator=issued.items[0].locator;
  const preview=await previewPublishedCitation({locator,security});
  assert.equal(preview.content,'引用资料');assert.equal(preview.pageImage.pageNumber,1);
  assert.equal(JSON.stringify(preview).includes('BINARY-NOT-TEXT'),false);
  globalThis.publishedCitationRenderGate=async()=>{throw new Error('native renderer unavailable');};
  assert.equal((await previewPublishedCitation({locator,security})).pageImage,undefined);
  globalThis.publishedCitationRenderGate=async()=>{globalThis.publishedCitationRevoked=true;};
  await assert.rejects(previewPublishedCitation({locator,security}));
});

function setupProcessedPdf(){
  setup();
  const raw='开始 参考资料 https://internal.example/a-long-source-path       引用资料 结束';
  const processed=preprocessParsedSource({parserId:'fixture',parserVersion:'1',content:raw,
    blocks:[{blockType:'text',text:raw,headingPath:[],sourceStartOffset:0,sourceEndOffset:raw.length}]},
  {normalizeWhitespace:true,removeUrls:true,removeEmails:false});
  const processedStart=processed.parsed.content.indexOf('参考资料');
  const projection=projectProcessedRange(processed,processedStart,processed.parsed.content.length);
  const content=processed.parsed.content.slice(processedStart);
  globalThis.publishedCitationChunkContent=content;
  Object.assign(globalThis.publishedCitationDocument,{contentType:'application/pdf',byteSize:100,
    sourceChunks:[{id:'chunk',chunkIndex:0,startOffset:projection.startOffset,endOffset:projection.endOffset,
      page:1,contentDigest:'sha256:'+hash(content)}]});
  const target=raw.indexOf('引用资料');
  globalThis.publishedCitationMetadata={startOffset:projection.startOffset,endOffset:projection.endOffset,
    sourceTextHash:processed.originalTextHash,sourceTextLength:raw.length,processedTextHash:processed.processedTextHash,
    sourceMap:structuredClone(projection.sourceMap),parsedPageCount:2,sourceRegions:[
      {startOffset:raw.indexOf('https:'),endOffset:target,pageNumber:1,pageSize:[600,800],
        boundingBox:[60,80,300,120],coordinateOrigin:'TOPLEFT'},
      {startOffset:target,endOffset:target+4,pageNumber:2,pageSize:[600,800],
        boundingBox:[60,200,300,240],coordinateOrigin:'TOPLEFT'},
    ]};
  return {raw,content};
}

test('cleaned PDF selections map chunk-local offsets to raw page regions',async()=>{
  setupProcessedPdf();
  const issued=await issuePublishedAnswerCitations({answer:'答案[1]',servedEvidence:[evidence],security});
  const preview=await previewPublishedCitation({locator:issued.items[0].locator,security});
  assert.equal(preview.content,'引用资料');
  assert.deepEqual(preview.pageImage,{pageNumber:2,width:600,height:800,dataUrl:'data:image/png;base64,aGVsbG8=',
    boxes:[{left:0.1,top:0.25,width:0.4,height:0.05}]});
  assert.equal(globalThis.publishedCitationOriginalReads,1);
});

test('unbound or malformed PDF source maps preserve text without rendering a guessed highlight',async t=>{
  const invalid={
    'missing map':metadata=>{metadata.sourceMap=undefined;},
    'null map':metadata=>{metadata.sourceMap=null;},
    'chunk content length':metadata=>{metadata.sourceMap.processedEndOffset--;metadata.sourceMap.spans.at(-1).outputEnd--;metadata.sourceMap.spans.at(-1).sourceEnd--;metadata.sourceMap.sourceEndOffset--;},
    'manifest start':(_metadata,doc)=>{doc.sourceChunks[0].startOffset++;},
    'manifest end':(_metadata,doc)=>{doc.sourceChunks[0].endOffset--;},
    'metadata start':metadata=>{metadata.startOffset++;},
    'metadata end':metadata=>{metadata.endOffset--;},
    'raw hash':metadata=>{metadata.sourceTextHash='sha256:'+'0'.repeat(64);},
    'missing raw hash':metadata=>{delete metadata.sourceTextHash;},
    'processed hash':metadata=>{metadata.processedTextHash='sha256:'+'0'.repeat(64);},
    'raw length':metadata=>{metadata.sourceTextLength++;},
    'map raw bounds':metadata=>{metadata.sourceMap.spans.at(-1).sourceEnd=metadata.sourceMap.originalTextLength+1;},
    'region raw bounds':metadata=>{metadata.sourceRegions.at(-1).endOffset=metadata.sourceTextLength+1;},
    'recipe digest':metadata=>{metadata.sourceMap.recipeDigest='sha256:'+'0'.repeat(64);},
    'throwing map field':metadata=>{Object.defineProperty(metadata.sourceMap,'spans',{enumerable:true,get(){throw new Error('private source mapping failure');}});},
  };
  for(const [name,tamper] of Object.entries(invalid))await t.test(name,async()=>{
    setupProcessedPdf();tamper(globalThis.publishedCitationMetadata,globalThis.publishedCitationDocument);
    const issued=await issuePublishedAnswerCitations({answer:'答案[1]',servedEvidence:[evidence],security});
    const preview=await previewPublishedCitation({locator:issued.items[0].locator,security});
    assert.equal(preview.content,'引用资料');
    assert.equal(preview.pageImage,undefined);
    assert.equal(globalThis.publishedCitationRenderedRegions,undefined);
    assert.equal(globalThis.publishedCitationOriginalReads,0);
    assert.equal(JSON.stringify(preview).includes('private source mapping failure'),false);
  });
});
