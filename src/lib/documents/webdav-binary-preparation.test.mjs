import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {zipSync,strToU8} from 'fflate';
import {coordinatePdfFixture,scanPdfFixture} from '../rag/citations/fixtures/coordinate-pdf.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {resolveWebDavConnector,observeWebDavCollection}=await import('./webdav-connector.ts');
const {prepareWebDavDocument,prepareWebDavBatch}=await import('./webdav-preparation.ts');
const {preparePublicationDocument}=await import('./publication-preparation.ts');
const {assertSafeZipArchive}=await import('../security/zip-safety.ts');
const pdfType='application/pdf',docxType='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const keys=['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
async function builtin(work){const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});try{return await work();}finally{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}}
function docxFixture(extra={}){
  const parts={
    '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>真实WebDAV Word正文。</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>资料</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>7</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',...extra};
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name,value])=>[name,strToU8(value)]))));
}
async function fixture(files){
  const config=resolveWebDavConnector({RAG_WEBDAV_ORIGIN:'https://dav.example.test',RAG_WEBDAV_COLLECTION_PATH:'/kb/',RAG_WEBDAV_CONNECTOR_ID:'reader',RAG_WEBDAV_READER_ID:'v1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'PRIVATE_TOKEN'});
  const root='<d:response><d:href>/kb/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
  const rows=files.map(f=>`<d:response><d:href>/kb/${f.name}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"binary-v1"</d:getetag><d:getcontentlength>${f.bytes.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('');
  const xml=`<d:multistatus xmlns:d="DAV:">${root}${rows}</d:multistatus>`,observation=await observeWebDavCollection(config,{fetch:async()=>new Response(xml,{status:207,headers:{'content-type':'application/xml'}})}),calls=[];
  const fetcher=async(url,init)=>{const path=new URL(url).pathname,f=files.find(f=>'/kb/'+f.name===path);assert.ok(f);calls.push(path);assert.equal(init.headers['If-Match'],'"binary-v1"');assert.equal(init.redirect,'error');return new Response(f.bytes,{headers:{'content-type':f.type,etag:'"binary-v1"','content-length':String(f.bytes.length)}});};
  return {config,observation,calls,fetcher};
}

test('real PDF/DOCX conditional reads preserve original bytes and match direct T06 preparation hashes and offsets',async()=>builtin(async()=>{
  const files=[{name:'coordinate.pdf',type:pdfType,bytes:coordinatePdfFixture()},{name:'word.docx',type:docxType,bytes:docxFixture()}],f=await fixture(files),saved=globalThis.fetch;
  globalThis.fetch=async()=>{throw new Error('UNEXPECTED_PROVIDER_IO');};
  try{for(const file of files){const result=await prepareWebDavDocument(f.config,f.observation,'/kb/'+file.name,{fetch:f.fetcher}),direct=await preparePublicationDocument(file.bytes,file.name,{},new AbortController().signal);
    assert.equal(result.receipt.sourceByteHash,hash(file.bytes));assert.equal(result.receipt.chunkHash,direct.chunkHash);assert.equal(result.receipt.configurationDigest,direct.configurationDigest);
    assert.equal(result.receipt.documentVersion,direct.documentVersion);assert.equal(result.receipt.sourceBytes,file.bytes.length);assert.equal(result.receipt.queueDispatched,false);
    for(const chunk of result.prepared.chunks)assert.doesNotThrow(()=>result.prepared.verifySourceChunk(chunk));
    if(file.name.endsWith('.pdf')){assert.equal(result.receipt.documentVersion,hash(file.bytes));assert.equal(result.receipt.ocrState,'not-needed');assert.ok(result.prepared.chunks.every(c=>c.metadata.pageNumber===1));}
    else{assert.match(result.prepared.document.content,/真实WebDAV Word正文/);assert.match(result.prepared.document.content,/资料/);assert.notEqual(result.receipt.documentVersion,hash(file.bytes));}
    assert.ok(!JSON.stringify(result.receipt).includes('真实WebDAV Word正文'));assert.ok(!JSON.stringify(result.receipt).includes('PRIVATE_TOKEN'));
  }}finally{globalThis.fetch=saved;}
}));

test('mixed text/PDF/DOCX batches retain true per-file digests and no partial success when a later scan requires OCR',async()=>builtin(async()=>{
  const files=[{name:'a.txt',type:'text/plain',bytes:Buffer.from('Text evidence.')},{name:'b.pdf',type:pdfType,bytes:coordinatePdfFixture()},{name:'c.docx',type:docxType,bytes:docxFixture()}],f=await fixture(files);
  const result=await prepareWebDavBatch(f.config,f.observation,{fetch:f.fetcher});assert.equal(result.fileCount,3);assert.equal(result.sourceBytes,files.reduce((sum,x)=>sum+x.bytes.length,0));
  for(const file of files){const direct=await preparePublicationDocument(file.bytes,file.name,{},new AbortController().signal);assert.equal(result.files.find(x=>x.filename===file.name).chunkHash,direct.chunkHash);}
  assert.ok(new Set(result.files.map(x=>x.configurationDigest)).size>1);assert.ok(!('configurationDigest' in result));
  const bad=await fixture([files[0],{name:'z-scan.pdf',type:pdfType,bytes:scanPdfFixture(20)}]);
  await assert.rejects(prepareWebDavBatch(bad.config,bad.observation,{fetch:bad.fetcher}),e=>e.code==='WEBDAV_PREPARATION_OCR_REQUIRED');assert.equal(bad.calls.length,2);
}));

test('PDF OCR execution requests are refused before GET while source scans explicitly require OCR',async()=>builtin(async()=>{
  const file={name:'scan.pdf',type:pdfType,bytes:scanPdfFixture(20)},f=await fixture([file]);
  await assert.rejects(prepareWebDavDocument(f.config,f.observation,'/kb/scan.pdf',{fetch:f.fetcher}),e=>e.code==='WEBDAV_PREPARATION_OCR_REQUIRED');
  process.env.PDF_PARSE_OCR_ENABLED='true';f.calls.length=0;
  await assert.rejects(prepareWebDavDocument(f.config,f.observation,'/kb/scan.pdf',{fetch:f.fetcher}),e=>e.code==='WEBDAV_PREPARATION_OCR_UNSUPPORTED');assert.equal(f.calls.length,0);
  const mixed=await fixture([{name:'a.txt',type:'text/plain',bytes:Buffer.from('Earlier text must not be fetched.')},file]);
  await assert.rejects(prepareWebDavBatch(mixed.config,mixed.observation,{fetch:mixed.fetcher}),e=>e.code==='WEBDAV_PREPARATION_OCR_UNSUPPORTED');assert.equal(mixed.calls.length,0);
}));

test('binary MIME mismatches, corrupt documents and unsafe DOCX archives fail without plaintext fallback',async()=>builtin(async()=>{
  const unsafe=docxFixture({'PRIVATE_PADDING':'x'.repeat(1024*1024)});
  assert.throws(()=>assertSafeZipArchive(unsafe),/ratio|compression|budget/i);
  for(const file of [{name:'bad.pdf',type:'text/plain',bytes:coordinatePdfFixture(),code:'WEBDAV_INVALID_RESPONSE'},{name:'bad.docx',type:pdfType,bytes:docxFixture(),code:'WEBDAV_INVALID_RESPONSE'},
    {name:'broken.pdf',type:pdfType,bytes:Buffer.from('PRIVATE_INVALID_PDF'),code:'WEBDAV_PREPARATION_FAILED'},{name:'unsafe.docx',type:docxType,bytes:unsafe,code:'WEBDAV_PREPARATION_FAILED'}]){
    const f=await fixture([file]);await assert.rejects(prepareWebDavDocument(f.config,f.observation,'/kb/'+file.name,{fetch:f.fetcher}),e=>e.code===file.code&&!e.message.includes('PRIVATE_'));assert.equal(f.calls.length,1);
  }
}));

test('real loopback GET transports PDF binary bytes with exact validator and content type',async()=>builtin(async()=>{
  const file={name:'coordinate.pdf',type:pdfType,bytes:coordinatePdfFixture()},f=await fixture([file]);let calls=0;
  const server=createServer((req,res)=>{calls++;assert.equal(req.method,'GET');assert.equal(req.url,'/kb/coordinate.pdf');assert.equal(req.headers['if-match'],'"binary-v1"');assert.equal(req.headers.accept,pdfType);
    res.writeHead(200,{'content-type':pdfType,etag:'"binary-v1"','content-length':String(file.bytes.length)});res.end(file.bytes);
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{const result=await prepareWebDavDocument(f.config,f.observation,'/kb/coordinate.pdf',{fetch:(url,init)=>fetch('http://127.0.0.1:'+server.address().port+new URL(url).pathname,init)});
    assert.equal(result.receipt.sourceByteHash,hash(file.bytes));assert.equal(calls,1);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}));
