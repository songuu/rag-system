import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({ resolve(s,c,next) {
  if(s==='./publication-embedding'&&c.parentURL?.endsWith('/ingestion-worker.ts'))return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`export async function resolvePublicationEmbedding(){return {config:{model:'rag-publication-'+'a'.repeat(64)+':latest',revision:'sha256:'+'b'.repeat(64),dimension:2,indexSchema:'milvus-publication/v1'},async embedDocuments(texts){globalThis.metadataEmbeddings=(globalThis.metadataEmbeddings??0)+1;return texts.map(()=>[1,0]);}};}`)};
  try { return next(s,c); } catch(e) {
  if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;
} } });
const { parseDocumentMetadata } = await import('./document-metadata.ts');
const fields = [{name:'department',type:'string',required:true},{name:'priority',type:'number',required:false},
  {name:'approved',type:'boolean',required:false},{name:'effective_date',type:'date',required:false}];
test('document values use declared types and preserve false, zero and explicit optional null',()=>{
  const value={department:'engineering',priority:0,approved:false,effective_date:'2026-11-10'};
  const copy=parseDocumentMetadata(value,fields);assert.deepEqual(copy,value);assert.notEqual(copy,value);
  assert.deepEqual(parseDocumentMetadata({department:'x',priority:null},fields),{department:'x',priority:null});
  for(const value of [{},{department:null},{department:' '},{department:'x',priority:'1'},
    {department:'x',approved:'false'},{department:'x',effective_date:'2026-02-31'},
    {department:'x',unknown:'value'},{department:'x',tenant_id:'other'},{department:'x',role:'owner'}]){
    assert.throws(()=>parseDocumentMetadata(value,fields),e=>e.code==='DOCUMENT_METADATA_INVALID'&&e.status===422);
  }
});
test('preview values bind the hash and actual Worker persists a sealed document namespace',async()=>{
  const {preparePublicationDocument}=await import('./publication-preparation.ts');
  const {previewUploadedPublication}=await import('./publication-upload.ts');
  const {prepareIngestionPublication}=await import('./ingestion-worker.ts');
  const {createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint}=await import('../knowledge/config-schema.ts');
  const {resolvePublicationPreparationSettings}=await import('./preparation-settings.ts');
  const config=createDefaultKnowledgeBaseConfig();config.metadata.fields=fields;config.ingestion.parserRevision=resolvePublicationPreparationSettings().builtinRevision;
  config.embedding={...config.embedding,model:'rag-publication-'+'a'.repeat(64)+':latest',revision:'sha256:'+'b'.repeat(64),dimension:2};
  const knowledge={source:'active',scope:{tenantId:'test',corpusId:'test'},revision:'1',headVersion:'1',config,
    configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};
  const values={department:'engineering',priority:0,approved:false},bytes=Buffer.from('Source evidence text.');
  const input={requestId:'7c4c948a-c77d-4bb1-a702-27949fc7bf99',filename:'source.txt',contentType:'text/plain',contentBase64:bytes.toString('base64'),documentMetadata:values};
  const preview=await previewUploadedPublication(input,new AbortController().signal,30000,knowledge);
  const changed=await preparePublicationDocument(bytes,'source.txt',{},new AbortController().signal,config,{...values,department:'finance'});
  const same=await preparePublicationDocument(bytes,'source.txt',{},new AbortController().signal,config,{approved:false,priority:0,department:'engineering'});
  assert.deepEqual(preview.documentMetadata,values);assert.equal(preview.chunkHash,same.chunkHash);assert.notEqual(preview.chunkHash,changed.chunkHash);
  const changedSchema=structuredClone(config);changedSchema.metadata.fields[0].required=false;
  const schemaPreview=await preparePublicationDocument(bytes,'source.txt',{},new AbortController().signal,changedSchema,values);
  assert.notEqual(schemaPreview.chunkHash,preview.chunkHash);
  const job={...knowledge.scope,documentId:'upload:'+input.requestId,filename:input.filename,contentType:input.contentType,
    knowledge,documentMetadata:values,expectedChunkHash:preview.chunkHash};
  globalThis.metadataEmbeddings=0;
  const asset=await prepareIngestionPublication(job,bytes,new AbortController().signal,async()=>{});
  assert.deepEqual(JSON.parse(asset.manifestJson).source.documentMetadata,values);assert.equal(globalThis.metadataEmbeddings,1);
  assert.equal(JSON.parse(asset.manifestJson).tenantId,'test');assert.equal(asset.chunksJson.includes('documentMetadata'),false);
  globalThis.metadataEmbeddings=0;
  await assert.rejects(prepareIngestionPublication({...job,documentMetadata:{...values,department:'finance'}},bytes,new AbortController().signal,async()=>{}),e=>e.code==='PUBLICATION_PREVIEW_CHANGED');
  assert.equal(globalThis.metadataEmbeddings,0);
  await assert.rejects(preparePublicationDocument(bytes,'not-supported.exe',{},new AbortController().signal,config),e=>e.code==='DOCUMENT_METADATA_INVALID');
});
test('generic envelopes reject identity names, accessors, proxies, nested objects and oversized payloads',()=>{
  for(const value of [{role:'owner'},{filename:'forged'},{tenant_id:'other'},{priority:{}},{priority:Infinity},
    new Proxy({},{}),Object.defineProperty({},'department',{enumerable:true,get(){throw new Error('must not execute');}}),
    Object.fromEntries(Array.from({length:32},(_,i)=>['field_'+i,'汉'.repeat(512)]))]){
    assert.throws(()=>parseDocumentMetadata(value),e=>e.code==='DOCUMENT_METADATA_INVALID');
  }
  assert.deepEqual(parseDocumentMetadata(undefined,[]),{});
});
