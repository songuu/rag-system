import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
import {createHash,createHmac} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {zipSync,strToU8} from 'fflate';
import {coordinatePdfFixture,scanPdfFixture} from '../rag/citations/fixtures/coordinate-pdf.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {resolveS3Connector,observeS3Prefix,readS3ObservedObject,S3_DOCUMENT_LIMITS}=await import('./s3-connector.ts');
const {prepareS3Document}=await import('./s3-preparation.ts');
const {preparePublicationDocument}=await import('./publication-preparation.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {assertSafeZipArchive}=await import('../security/zip-safety.ts');
const hash=x=>'sha256:'+createHash('sha256').update(x).digest('hex');
const bytes=Buffer.from('\ufeffS3 原文 中文😀 evidence.\r\n'.repeat(40)),pdfType='application/pdf',docxType='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const encode=x=>encodeURIComponent(x).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
const settings=['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'];
async function builtin(work){const saved=Object.fromEntries(settings.map(k=>[k,process.env[k]]));Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});try{return await work();}finally{for(const k of settings){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}}
async function fixture({name='one.txt',body=bytes,size=body.length,etag='"v1"',prefix='kb/',extra=''}={}){
  const config=resolveS3Connector({RAG_S3_BUCKET:'fixture-bucket',RAG_S3_REGION:'us-east-1',RAG_S3_PREFIX:prefix,RAG_S3_EXPECTED_BUCKET_OWNER:'123456789012',RAG_S3_CONNECTOR_ID:'s3-reader',RAG_S3_READER_ID:'v1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',AWS_ACCESS_KEY_ID:'AKIAFIXTUREKEY1234567',AWS_SECRET_ACCESS_KEY:'PRIVATE_SECRET'});
  const key=prefix+name,xml=`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture-bucket</Name><Prefix>${encodeURIComponent(prefix)}</Prefix><Delimiter>%2F</Delimiter><EncodingType>url</EncodingType><MaxKeys>20</MaxKeys><KeyCount>${extra?2:1}</KeyCount><IsTruncated>false</IsTruncated><Contents><Key>${encodeURIComponent(key)}</Key><LastModified>2026-11-22T00:00:00.000Z</LastModified><ETag>${etag}</ETag><Size>${size}</Size></Contents>${extra}</ListBucketResult>`;
  const observation=await observeS3Prefix(config,{fetch:async()=>new Response(xml,{headers:{'content-type':'application/xml'}})});return {config,observation,key,body,etag};
}
const response=(f,headers={})=>new Response(f.body,{headers:{'content-type':'text/plain; charset=utf-8',etag:f.etag,'content-length':String(f.body.length),...headers}});
function verifySignature(url,headers){
  const match=/^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(headers.authorization);assert.ok(match);
  const [date,region,service,last]=match[2].split('/'),digest=x=>createHash('sha256').update(x).digest('hex'),hmac=(k,v)=>createHmac('sha256',k).update(v).digest(),u=new URL(url);
  const canonical=['GET',u.pathname,u.search.slice(1),match[3].split(';').map(k=>k+':'+headers[k].trim().replace(/\s+/g,' ')+'\n').join(''),match[3],headers['x-amz-content-sha256']].join('\n');
  const key=hmac(hmac(hmac(hmac('AWS4PRIVATE_SECRET',date),region),service),last);assert.equal(hmac(key,['AWS4-HMAC-SHA256',headers['x-amz-date'],match[2],digest(canonical)].join('\n')).toString('hex'),match[4]);
}
function docx(extra={}){const parts={'[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>S3 中文 DOCX 原文。</w:t></w:r></w:p></w:body></w:document>',...extra};return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([k,v])=>[k,strToU8(v)]))));}

test('S3 conditional read uses signed exact object path, If-Match and real deterministic T06 without checksum/Range side requests',async()=>builtin(async()=>{
  const f=await fixture({name:"literal%2F + ?#'*.txt"});let calls=0;
  const result=await prepareS3Document(f.config,f.observation,f.key,{fetch:async(url,init)=>{calls++;assert.equal(new URL(url).origin,f.config.source.origin);assert.equal(new URL(url).pathname,'/'+f.key.split('/').map(encode).join('/'));
    assert.equal(init.headers['if-match'],f.etag);assert.equal(init.headers['x-amz-expected-bucket-owner'],'123456789012');assert.equal(init.headers.range,undefined);assert.equal(init.headers['x-amz-checksum-mode'],undefined);assert.equal(init.redirect,'error');verifySignature(url,init.headers);return response(f);}});
  const direct=await preparePublicationDocument(f.body,"literal%2F + ?#'*.txt",{},new AbortController().signal);assert.equal(calls,1);assert.equal(result.receipt.chunkHash,direct.chunkHash);assert.equal(result.receipt.configurationDigest,direct.configurationDigest);
  assert.equal(result.receipt.sourceByteHash,hash(f.body));assert.equal(result.receipt.sourceBytes,f.body.length);assert.equal(result.receipt.etagMatched,true);assert.equal(result.receipt.byteLengthMatched,true);
  assert.notEqual(result.receipt.documentVersion,hash(f.body));for(const chunk of result.prepared.chunks)assert.doesNotThrow(()=>result.prepared.verifySourceChunk(chunk));
  for(const k of ['knowledgeRevisionVerified','queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result.receipt[k],false);assert.equal(result.receipt.permissionMapping,'unverified');assert.equal(f.observation.contentVerification,'not-read');
  assert.ok(!JSON.stringify(result.receipt).includes('S3 原文'));assert.ok(!JSON.stringify(result.receipt).includes('PRIVATE_SECRET'));
}));

test('invalid selection, foreign or corrupt observations, unsupported formats, dot paths and oversized objects never GET',async()=>builtin(async()=>{
  const f=await fixture();let calls=0;const options={fetch:async()=>{calls++;throw new Error('PRIVATE_FETCH');}};
  for(const key of ['kb/','kb/sub/','kb/missing.txt','elsewhere/one.txt','https://evil.example/a.txt'])await assert.rejects(prepareS3Document(f.config,f.observation,key,options));
  const bad=structuredClone(f.observation);bad.entries[0].etag='"bad"';await assert.rejects(prepareS3Document(f.config,bad,f.key,options),e=>e.code==='S3_INVALID_SNAPSHOT');
  const foreign=structuredClone(f.config);foreign.source.readerId='other';await assert.rejects(prepareS3Document(foreign,f.observation,f.key,options),e=>e.code==='S3_INVALID_SNAPSHOT');
  for(const g of [await fixture({name:'one.html'}),await fixture({size:2*1024*1024+1}),await fixture({prefix:'kb/../other/'})])await assert.rejects(prepareS3Document(g.config,g.observation,g.key,options));
  process.env.RAG_DOCUMENT_PARSER='docling';await assert.rejects(prepareS3Document(f.config,f.observation,f.key,options),e=>e.code==='S3_PREPARATION_UNAVAILABLE');assert.equal(calls,0);
}));

test('HTTP errors, partial or redirected responses fail with explicit safe codes and no retries',async()=>builtin(async()=>{
  const f=await fixture();for(const [status,code] of [[206,'S3_UNAVAILABLE'],[301,'S3_UNAVAILABLE'],[304,'S3_UNAVAILABLE'],[401,'S3_UNAUTHORIZED'],[403,'S3_FORBIDDEN'],[404,'S3_DOCUMENT_CHANGED'],[412,'S3_DOCUMENT_CHANGED'],[429,'S3_RATE_LIMITED'],[500,'S3_UNAVAILABLE']]){
    let calls=0,cancelled=false;await assert.rejects(prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>{calls++;return new Response(status===304?null:new ReadableStream({cancel(){cancelled=true;}}),{status});}}),e=>e.code===code&&!e.message.includes('PRIVATE_'));assert.equal(calls,1);assert.equal(cancelled,status!==304);
  }
}));

test('validators, content type, encoding, size, UTF8 and delete/partial metadata are verified before success',async()=>builtin(async()=>{
  const f=await fixture();for(const headers of [{etag:'"changed"'},{etag:''},{'content-length':String(f.body.length+1)},{'content-type':'text/html'},{'content-encoding':'gzip'},{'content-range':'bytes 0-1/2'},{'x-amz-delete-marker':'true'}])
    await assert.rejects(prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>response(f,headers)}));
  const bad=await fixture({body:Buffer.from([0xff])});await assert.rejects(prepareS3Document(bad.config,bad.observation,bad.key,{fetch:async()=>response(bad)}),e=>e.code==='S3_INVALID_RESPONSE');
  let calls=0;const md=await fixture({name:'one.md'});const result=await prepareS3Document(md.config,md.observation,md.key,{fetch:async()=>{calls++;return new Response(md.body,{headers:{etag:md.etag,'content-type':'text/markdown'}});}});assert.equal(calls,1);assert.equal(result.receipt.sourceByteHash,hash(md.body));
}));

test('PDF/DOCX use native T06, scanned PDFs require OCR, and unsafe or corrupt binaries have no text fallback',async()=>builtin(async()=>{
  for(const [name,body,type] of [['one.pdf',coordinatePdfFixture(),pdfType],['one.docx',docx(),docxType]]){
    const f=await fixture({name,body}),result=await prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>response(f,{'content-type':type})}),direct=await preparePublicationDocument(body,name,{},new AbortController().signal);
    assert.equal(result.receipt.chunkHash,direct.chunkHash);assert.equal(result.receipt.sourceByteHash,hash(body));for(const chunk of result.prepared.chunks)assert.doesNotThrow(()=>result.prepared.verifySourceChunk(chunk));
    if(name.endsWith('.pdf'))assert.equal(result.prepared.chunks[0].metadata.pageNumber,1);
  }
  const unsafe=docx({padding:'x'.repeat(1024*1024)});assert.throws(()=>assertSafeZipArchive(unsafe),/ratio|compression|budget/i);
  for(const [name,body,type,code] of [['scan.pdf',scanPdfFixture(20),pdfType,'S3_PREPARATION_OCR_REQUIRED'],['bad.pdf',Buffer.from('PRIVATE_INVALID_PDF'),pdfType,'S3_PREPARATION_FAILED'],['unsafe.docx',unsafe,docxType,'S3_PREPARATION_FAILED'],['wrong.pdf',coordinatePdfFixture(),'text/plain','S3_INVALID_RESPONSE']]){
    const f=await fixture({name,body});await assert.rejects(prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>response(f,{'content-type':type})}),e=>e.code===code&&!e.message.includes('PRIVATE_'));
  }
  process.env.PDF_PARSE_OCR_ENABLED='true';const f=await fixture({name:'one.pdf',body:coordinatePdfFixture()});let calls=0;await assert.rejects(prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>{calls++;return response(f);}}),e=>e.code==='S3_PREPARATION_OCR_UNSUPPORTED');assert.equal(calls,0);
}));

test('source binding reflects ETag changes while unrelated observations preserve per-file raw and T06 identity',async()=>builtin(async()=>{
  const a=await fixture(),b=await fixture({etag:'"v2"'}),c=await fixture({extra:'<CommonPrefixes><Prefix>kb%2Fsub%2F</Prefix></CommonPrefixes>'});
  const run=f=>prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>response(f)}),ra=await run(a),rb=await run(b),rc=await run(c);
  assert.equal(ra.receipt.chunkHash,rb.receipt.chunkHash);assert.notEqual(ra.receipt.sourceBindingDigest,rb.receipt.sourceBindingDigest);
  assert.equal(ra.receipt.sourceBindingDigest,rc.receipt.sourceBindingDigest);assert.notEqual(ra.receipt.observationDigest,rc.receipt.observationDigest);
  const {sourceBindingDigest,...ignored}=ra.receipt;void ignored;assert.equal(sourceBindingDigest,hash(canonicalJson(['s3-document/v1',a.config.source,a.observation.entries[0],hash(a.body)])));
}));

test('read admission owns inputs and late cancelled response bodies are cleaned',async()=>builtin(async()=>{
  const f=await fixture(),options={fetch:async()=>response(f)},pending=prepareS3Document(f.config,f.observation,f.key,options);f.config.secretAccessKey='PRIVATE_CHANGED';f.observation.entries.length=0;options.fetch=async()=>{throw new Error('PRIVATE_FETCH');};assert.equal((await pending).receipt.sourceByteHash,hash(f.body));
  const g=await fixture(),controller=new AbortController();let finish,cancelled=false;
  const late=prepareS3Document(g.config,g.observation,g.key,{signal:controller.signal,fetch:()=>new Promise(resolve=>finish=resolve)});while(!finish)await new Promise(resolve=>setImmediate(resolve));controller.abort('PRIVATE_CANCEL');
  await assert.rejects(late,e=>e.code==='S3_PREPARATION_CANCELLED'&&!e.message.includes('PRIVATE_'));finish(new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:{'content-type':'text/plain',etag:g.etag}}));await new Promise(resolve=>setImmediate(resolve));assert.equal(cancelled,true);
}));

test('recipe drift, pre-cancellation, request/total deadlines and stream budgets fail without a receipt',async(t)=>builtin(async()=>{
  const f=await fixture(),drift=prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>response(f)});process.env.RAG_CHUNK_PROFILE='one';await assert.rejects(drift,e=>e.code==='S3_PREPARATION_SETTINGS_CHANGED');process.env.RAG_CHUNK_PROFILE='general';
  const controller=new AbortController();controller.abort('PRIVATE_ABORT');let calls=0;await assert.rejects(prepareS3Document(f.config,f.observation,f.key,{signal:controller.signal,fetch:async()=>{calls++;return response(f);}}),e=>e.code==='S3_PREPARATION_CANCELLED');assert.equal(calls,0);
  for(const [elapsed,code] of [[9000,'S3_TIMEOUT'],[31000,'S3_PREPARATION_TIMEOUT']]){let now=0;t.mock.method(performance,'now',()=>now);try{await assert.rejects(prepareS3Document(f.config,f.observation,f.key,{fetch:async()=>{now=elapsed;return response(f);}}),e=>e.code===code);}finally{t.mock.restoreAll();}}
  const g=await fixture({size:10000});let count=0,cancelled=false;await assert.rejects(readS3ObservedObject(g.config,g.observation,g.key,{fetch:async()=>new Response(new ReadableStream({pull(c){if(count++<S3_DOCUMENT_LIMITS.chunks+10)c.enqueue(Uint8Array.of(97));},cancel(){cancelled=true;}}),{headers:{etag:g.etag,'content-type':'text/plain'}})}),e=>e.code==='S3_LIMIT');assert.equal(cancelled,true);
}));

test('real loopback GET sends signed If-Match/owner and prepares only the exact received object',async()=>builtin(async()=>{
  const f=await fixture();let calls=0;const server=createServer((req,res)=>{calls++;assert.equal(req.method,'GET');assert.equal(new URL(req.url,'http://local').pathname,'/kb/one.txt');assert.equal(req.headers['if-match'],f.etag);assert.equal(req.headers['x-amz-expected-bucket-owner'],'123456789012');assert.match(req.headers.authorization,/^AWS4-HMAC-SHA256 /);res.writeHead(200,{etag:f.etag,'content-type':'text/plain','content-length':String(f.body.length)});res.end(f.body);});server.listen(0,'127.0.0.1');await once(server,'listening');
  try{const result=await prepareS3Document(f.config,f.observation,f.key,{fetch:(url,init)=>{const u=new URL(url);return fetch('http://127.0.0.1:'+server.address().port+u.pathname+u.search,init);}});assert.equal(calls,1);assert.equal(result.receipt.sourceByteHash,hash(f.body));}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}));
