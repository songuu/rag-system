import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire, registerHooks } from 'node:module';
import { zipSync, strToU8 } from 'fflate';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const {preparePublicationDocument}=await import('./publication-preparation.ts');
const {createDefaultKnowledgeBaseConfig}=await import('../knowledge/config-schema.ts');
const {resolvePublicationPreparationSettings}=await import('./preparation-settings.ts');
const hash=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
function recipe(){
  const config=createDefaultKnowledgeBaseConfig(),settings=resolvePublicationPreparationSettings();
  config.ingestion.parserRevision=settings.builtinRevision;config.ingestion.pdfProvider=settings.pdfProvider;
  config.embedding.model='rag-publication-'+'a'.repeat(64)+':latest';config.embedding.revision=hash('fixture');return config;
}
const signal=()=>new AbortController().signal;
test('default TXT preparation retains its existing IDs and source/hash contract',async()=>{
  const source='基线段落。\n\n'+'source alignment evidence '.repeat(40);
  const prepared=await preparePublicationDocument(Buffer.from(source),'baseline.txt',{},signal());
  assert.equal(prepared.documentVersion,'sha256:1c2269c54135b6e0ddfb24873b61b9e372f2ffcc1b5d4a520360ebdb8f38143f');
  assert.equal(prepared.chunkHash,'sha256:da9d9791ed7728c65f7c74dfa2e22e1c4effea67d9d59c02cba27b3fc9f0b7e1');
  assert.deepEqual(prepared.chunks.map(c=>c.id),['chunk-3390627f4754963588181e07737be2331f6a89ab992a959ac6b90093931f7865','chunk-20b9c9a8b4bea234cdb24c6c184616186136e181f476d0163f846df81a4a126b','chunk-c8ca1fe363026e7f16d12cf7afdc23161f5da218eedbb41c81f8e67b21c5fcf4','chunk-24f343652fa691af723aae8088fd501467ddd298a6660f01ed9ee5739080df63']);
  for(const chunk of prepared.chunks)assert.equal(prepared.document.content.slice(chunk.metadata.startOffset,chunk.metadata.endOffset),chunk.content);
});
test('cleaned content and metadata use numeric projections while retaining the original identity',async()=>{
  const config=recipe();config.ingestion.preprocessing={normalizeWhitespace:true,removeUrls:true,removeEmails:true};
  const bytes=Buffer.from('联系   user@example.test，查看 https://example.test/private。\r\n'+'中文😀 evidence '.repeat(90));
  const first=await preparePublicationDocument(bytes,'clean.txt',{title:'资料 user@example.test'},signal(),config);
  const second=await preparePublicationDocument(bytes,'clean.txt',{title:'资料 user@example.test'},signal(),config);
  assert.equal(first.chunkHash,second.chunkHash);assert.equal(first.documentVersion,hash(first.document.content));
  assert.match(first.identityBytes.toString(),/user@example\.test/);
  assert.doesNotMatch(JSON.stringify(first.chunks),/user@example\.test|https:\/\/example\.test/);
  for(const chunk of first.chunks){assert.ok(chunk.metadata.sourceMap);assert.doesNotThrow(()=>first.verifySourceChunk(chunk));}
  const corrupt=structuredClone(first.chunks[0]);corrupt.content+='forged';assert.throws(()=>first.verifySourceChunk(corrupt));
  assert.equal(first.sourceTextHash,hash(first.document.content));assert.equal(first.ocrState,'not-applicable');
});
test('custom separators execute, affect the recipe and remain exact source slices',async()=>{
  const config=recipe();config.ingestion.chunking.sizeChars=100;config.ingestion.chunking.overlapChars=0;
  config.ingestion.chunking.separators=['END',''];const bytes=Buffer.from(('a'.repeat(70)+'END'+'b'.repeat(20)).repeat(4));
  const changed=await preparePublicationDocument(bytes,'separator.txt',{},signal(),config);
  const standard=structuredClone(config);standard.ingestion.chunking.separators=[''];
  const other=await preparePublicationDocument(bytes,'separator.txt',{},signal(),standard);
  assert.notEqual(changed.configurationDigest,other.configurationDigest);assert.notDeepEqual(changed.chunks.map(c=>c.content),other.chunks.map(c=>c.content));
  for(const chunk of changed.chunks)assert.doesNotThrow(()=>changed.verifySourceChunk(chunk));
});
test('parent-child persists parent context with independently aligned child embedding text',async()=>{
  const config=recipe();config.ingestion.chunking.mode='parent-child';config.ingestion.chunking.sizeChars=300;config.ingestion.chunking.overlapChars=30;
  config.ingestion.chunking.parentChild={childSizeChars:80,childOverlapChars:10};
  config.ingestion.preprocessing.removeEmails=true;
  const result=await preparePublicationDocument(Buffer.from(('一段 user@example.test evidence 中文。\n').repeat(40)),'parent.txt',{},signal(),config);
  assert.ok(result.chunks.length>2);assert.ok(new Set(result.chunks.map(c=>c.metadata.parentId)).size<result.chunks.length);
  for(const chunk of result.chunks){assert.ok(chunk.embeddingContent);assert.ok(chunk.content.includes(chunk.embeddingContent));
    assert.ok(chunk.metadata.childStartOffset>=chunk.metadata.startOffset);assert.ok(chunk.metadata.childEndOffset<=chunk.metadata.endOffset);
    assert.doesNotThrow(()=>result.verifySourceChunk(chunk));}
  assert.doesNotMatch(JSON.stringify(result.chunks),/user@example\.test/);
});
test('preprocessing that removes all usable text is an explicit permanent failure',async()=>{
  const config=recipe();config.ingestion.preprocessing.removeUrls=true;
  await assert.rejects(preparePublicationDocument(Buffer.from('https://example.test/private'),'empty.txt',{},signal(),config),e=>e.code==='SOURCE_PREPROCESSING_EMPTY'&&e.status===422);
});


test('representative real formats retain heading, table and PDF page provenance through the shared engine',async()=>{
  const XLSX=createRequire(import.meta.url)('xlsx');
  const {coordinatePdfFixture,scanPdfFixture}=await import('../rag/citations/fixtures/coordinate-pdf.mjs');
  const {previewUploadedPublication}=await import('./publication-upload.ts');
  const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['项目','金额'],['甲',10]]),'收入');
  const docxFiles={
    '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>真实Word正文。</w:t></w:r></w:p></w:body></w:document>'};
  const cases=[
    ['a.pdf',coordinatePdfFixture(),'page'],['a.docx',Buffer.from(zipSync(Object.fromEntries(Object.entries(docxFiles).map(([k,v])=>[k,strToU8(v)])))),'heading'],
    ['a.xlsx',Buffer.from(XLSX.write(workbook,{bookType:'xlsx',type:'buffer'})),'table-row'],['a.csv',Buffer.from('name,value\nfirst,7\n'),'table-row'],
    ['a.md',Buffer.from('# Main\n\n正文。\n\n## Child\n\n第二段。'),'heading']];
  for(const [filename,bytes,mode] of cases){
    const config=recipe();config.ingestion.chunking.mode=mode;
    const knowledge={source:'active',scope:{tenantId:'test',corpusId:'test'},revision:'1',headVersion:'1',config,configDigest:hash('config'),indexFingerprint:hash('index')};
    const prepared=await preparePublicationDocument(bytes,filename,{},signal(),config);
    const preview=await previewUploadedPublication({requestId:'cc0227bc-0488-4b70-b84f-ef917c7e8ded',filename,contentType:'application/octet-stream',contentBase64:bytes.toString('base64')},signal(),30000,knowledge);
    assert.equal(preview.chunkHash,prepared.chunkHash);assert.deepEqual(preview.chunks.map(c=>c.content),prepared.chunks.map(c=>c.content));
    for(const chunk of prepared.chunks)assert.doesNotThrow(()=>prepared.verifySourceChunk(chunk));
    if(filename.endsWith('.pdf')){assert.ok(prepared.chunks.every(c=>c.metadata.pageNumber===1));assert.equal(preview.ocrState,'not-needed');assert.equal(prepared.identityBytes.equals(bytes),true);}
    if(mode==='table-row')assert.ok(prepared.chunks.some(c=>c.embeddingContent&&c.metadata.headingPath.includes('收入')||c.embeddingContent&&filename.endsWith('.csv')));
    if(filename.endsWith('.md'))assert.ok(prepared.chunks.some(c=>c.metadata.headingPath.join('/')==='Main/Child'));
  }
  await assert.rejects(preparePublicationDocument(scanPdfFixture(20),'scan.pdf',{},signal()),e=>e.code==='DOCUMENT_OCR_REQUIRED'&&e.ocrState==='required'&&e.status===422);
});


test('embedding capacity preflight applies canonical per-chunk limits before provider IO',async()=>{
  const plain=await preparePublicationDocument(Buffer.from('evidence'),'plain.txt',{},signal());
  assert.throws(()=>plain.assertEmbeddingCapacity(65536),e=>e.code==='DOCUMENT_BUDGET_EXCEEDED');
  const config=recipe();config.ingestion.chunking.sizeChars=4000;config.ingestion.chunking.overlapChars=0;config.ingestion.preprocessing.normalizeWhitespace=true;
  const mapped=await preparePublicationDocument(Buffer.from('e   '.repeat(800)),'mapped.txt',{},signal(),config);
  assert.doesNotThrow(()=>mapped.assertEmbeddingCapacity(1));
  assert.throws(()=>mapped.assertEmbeddingCapacity(20000),e=>e.code==='DOCUMENT_BUDGET_EXCEEDED');
});
