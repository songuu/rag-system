import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
import {createHash,createHmac} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {resolveS3Connector,observeS3Prefix,planS3Sync,S3_LIMITS}=await import('./s3-connector.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const env=()=>({RAG_S3_BUCKET:'fixture-bucket',RAG_S3_REGION:'us-east-1',RAG_S3_PREFIX:'kb/',RAG_S3_EXPECTED_BUCKET_OWNER:'123456789012',RAG_S3_CONNECTOR_ID:'s3-reader',RAG_S3_READER_ID:'v1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',AWS_ACCESS_KEY_ID:'AKIAFIXTUREKEY1234567',AWS_SECRET_ACCESS_KEY:'PRIVATE_SECRET',AWS_SESSION_TOKEN:'PRIVATE_SESSION'});
const object=(key='kb/a.txt',etag='"v1"',size=42)=>({key,etag,size});
const escape=x=>String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
function xml({files=[object()],prefixes=['kb/sub/'],token,echo,more=false,name='fixture-bucket',prefix='kb%2F',delimiter='%2F',count=files.length+prefixes.length,max=20}={}){
  return '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'+
    `<Name>${name}</Name><Prefix>${prefix}</Prefix><Delimiter>${delimiter}</Delimiter><EncodingType>url</EncodingType><MaxKeys>${max}</MaxKeys><KeyCount>${count}</KeyCount><IsTruncated>${more}</IsTruncated>`+
    files.map(x=>`<Contents><Key>${escape(encodeURIComponent(x.key))}</Key><LastModified>2026-11-22T00:00:00.000Z</LastModified><ETag>${escape(x.etag)}</ETag><Size>${x.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('')+
    prefixes.map(x=>`<CommonPrefixes><Prefix>${escape(encodeURIComponent(x))}</Prefix></CommonPrefixes>`).join('')+
    (token===undefined?'':`<NextContinuationToken>${escape(token)}</NextContinuationToken>`)+(echo===undefined?'':`<ContinuationToken>${escape(echo)}</ContinuationToken>` )+'</ListBucketResult>';
}
const response=body=>new Response(body,{headers:{'content-type':'application/xml'}});
const hash=x=>'sha256:'+createHash('sha256').update(canonicalJson(x)).digest('hex');
function verifyWireSignature(url,headers){
  const auth=/^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(headers.authorization);assert.ok(auth);
  const [date,region,service,terminal]=auth[2].split('/');assert.equal(auth[1],env().AWS_ACCESS_KEY_ID);assert.equal(service,'s3');assert.equal(terminal,'aws4_request');
  const u=new URL(url),signed=auth[3].split(';'),digest=x=>createHash('sha256').update(x).digest('hex');
  assert.equal(headers.host,u.host);assert.equal(headers['x-amz-content-sha256'],digest(''));
  const canonical=['GET',u.pathname,u.search.slice(1),signed.map(name=>name+':'+headers[name].trim().replace(/\s+/g,' ')+'\n').join(''),auth[3],headers['x-amz-content-sha256']].join('\n');
  const hmac=(key,value)=>createHmac('sha256',key).update(value).digest();
  const signingKey=hmac(hmac(hmac(hmac('AWS4'+env().AWS_SECRET_ACCESS_KEY,date),region),service),terminal);
  assert.equal(hmac(signingKey,['AWS4-HMAC-SHA256',headers['x-amz-date'],auth[2],digest(canonical)].join('\n')).toString('hex'),auth[4]);
}

test('S3 configuration is explicit and binds fixed regional bucket/prefix/owner/reader without exposing credentials',()=>{
  const a=resolveS3Connector(env());assert.equal(a.source.origin,'https://fixture-bucket.s3.us-east-1.amazonaws.com');assert.equal(a.source.prefix,'kb/');assert.match(a.source.principalDigest,/^sha256:[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(a.source).includes('PRIVATE_'));assert.ok(!JSON.stringify(a.source).includes(env().AWS_ACCESS_KEY_ID));
  for(const change of [{RAG_S3_BUCKET:'https://evil.example'},{RAG_S3_BUCKET:'dotted.bucket'},{RAG_S3_BUCKET:'bucket--zone--x-s3'},{RAG_S3_REGION:'cn-north-1'},{RAG_S3_PREFIX:'kb'},{RAG_S3_EXPECTED_BUCKET_OWNER:'123'},{AWS_ACCESS_KEY_ID:undefined},{AWS_SECRET_ACCESS_KEY:'bad\nsecret'}])
    assert.throws(()=>resolveS3Connector({...env(),...change}),e=>e.code==='S3_INVALID_CONFIG'&&!e.message.includes('secret'));
});

test('real SDK signs only fixed ListObjectsV2 requests and yields two equal metadata observations',async()=>{
  const config=resolveS3Connector(env());let calls=0;
  const result=await observeS3Prefix(config,{fetch:async(url,init)=>{calls++;const u=new URL(url);assert.equal(u.origin,config.source.origin);assert.equal(u.pathname,'/');
    assert.equal(u.searchParams.get('list-type'),'2');assert.equal(u.searchParams.get('prefix'),'kb/');assert.equal(u.searchParams.get('delimiter'),'/');assert.equal(u.searchParams.get('max-keys'),'20');assert.equal(u.searchParams.get('encoding-type'),'url');assert.equal(init.method,'GET');assert.equal(init.redirect,'error');
    assert.match(init.headers.authorization,/^AWS4-HMAC-SHA256 Credential=AKIAFIXTUREKEY1234567\//);assert.equal(init.headers['x-amz-expected-bucket-owner'],'123456789012');assert.equal(init.headers['x-amz-security-token'],'PRIVATE_SESSION');
    return response(xml());}});
  assert.equal(calls,2);assert.deepEqual(result.entries.map(x=>[x.key,x.kind]),[['kb/a.txt','object'],['kb/sub/','prefix']]);assert.equal(result.prefixMarker,null);
  assert.equal(result.contentVerification,'not-read');assert.equal(result.permissionMapping,'unverified');for(const k of ['queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[k],false);
  const {digest,...base}=result;assert.equal(digest,hash(base));assert.ok(!JSON.stringify(result).includes('PRIVATE_'));
});

test('pagination uses opaque tokens only and URL-encoded keys are decoded once as opaque S3 keys',async()=>{
  const config=resolveS3Connector(env()),seen=[];
  const result=await observeS3Prefix(config,{fetch:async(url,init)=>{verifyWireSignature(url,init.headers);const token=new URL(url).searchParams.get('continuation-token');seen.push(token);
    return response(token===null?xml({files:[object('kb/字 + %.txt')],prefixes:[],more:true,token:'opaque+/=%?'}):xml({files:[object('kb/literal%2F.txt')],prefixes:[],echo:'opaque+/=%?'}));}});
  assert.deepEqual(seen,[null,'opaque+/=%?',null,'opaque+/=%?']);assert.deepEqual(result.entries.map(x=>x.key),['kb/literal%2F.txt','kb/字 + %.txt']);
});

test('prefix marker is explicit and changes or disappearing entries never grant deletion or checksum facts',async()=>{
  const config=resolveS3Connector(env());const old=await observeS3Prefix(config,{fetch:async()=>response(xml({files:[object('kb/', '"marker"',0),object('kb/a.txt'),object('kb/gone.txt')]}))});
  const current=await observeS3Prefix(config,{fetch:async()=>response(xml({files:[object('kb/a.txt','"v2"'),object('kb/new.txt')]}))});
  assert.equal(old.prefixMarker.key,'kb/');assert.equal(old.entries.length,3);const plan=planS3Sync(current,old);
  assert.deepEqual(plan.added.map(x=>x.key),['kb/new.txt']);assert.deepEqual(plan.changed.map(x=>x.after.key),['kb/a.txt']);assert.deepEqual(plan.unchangedMetadata,['kb/sub/']);
  assert.deepEqual(plan.noLongerVisible,[{key:'kb/gone.txt',reason:'not-visible-in-current-observation'}]);assert.equal(plan.prefixMarkerChanged,true);assert.equal(planS3Sync(old,old).prefixMarkerChanged,false);assert.equal(plan.dispatchAllowed,false);assert.equal(plan.checkpointAdvanced,false);assert.equal(plan.contentVerification,'not-read');
});

test('source drift and corrupted metadata snapshots fail closed',async()=>{
  const config=resolveS3Connector(env()),snapshot=await observeS3Prefix(config,{fetch:async()=>response(xml())});
  const bad=structuredClone(snapshot);bad.entries[0].size++;assert.throws(()=>planS3Sync(bad),e=>e.code==='S3_INVALID_SNAPSHOT');
  const foreign=await observeS3Prefix(resolveS3Connector({...env(),RAG_S3_READER_ID:'v2'}),{fetch:async()=>response(xml())});assert.throws(()=>planS3Sync(snapshot,foreign),e=>e.code==='S3_INVALID_SNAPSHOT');
  let calls=0;await assert.rejects(observeS3Prefix({...config,accessKeyId:'AKIAOTHERKEY123456789'},{fetch:async()=>{calls++;return response(xml());}}),e=>e.code==='S3_INVALID_CONFIG');assert.equal(calls,0);
});

test('wrong framing, escaped scope, duplicate keys, invalid metadata and pagination contradictions are rejected',async()=>{
  for(const options of [{name:'other-bucket'},{prefix:'elsewhere%2F'},{delimiter:'-'},{count:9},{max:1000},{files:[object('elsewhere/a.txt')]},{files:[object('kb/nested/a.txt')]},{files:[object(),object()]},{files:[object('kb/a.txt','W/"weak"')]},{files:[object('kb/a.txt','"v1"',-1)]},{prefixes:['kb/deep/sub/']},{more:true},{more:false,token:'unexpected'},{more:true,token:'loop',files:[],prefixes:[]}])
    await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>response(xml(options))}),e=>e.code==='S3_INVALID_RESPONSE');
  await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>response(xml({more:true,token:'loop'}))}),e=>e.code==='S3_INVALID_RESPONSE');
});

test('two-pass drift and HTTP failures never yield a partial observation or follow redirects/retry',async()=>{
  let calls=0;await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>response(xml({files:[object('kb/a.txt',++calls===1?'"a"':'"b"')]}))}),e=>e.code==='S3_OBSERVATION_CHANGED');
  for(const [status,code] of [[301,'S3_UNAVAILABLE'],[401,'S3_UNAUTHORIZED'],[403,'S3_FORBIDDEN'],[404,'S3_UNAVAILABLE'],[429,'S3_RATE_LIMITED'],[500,'S3_UNAVAILABLE']]){
    let requests=0,cancelled=false;await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>{requests++;return new Response(new ReadableStream({cancel(){cancelled=true;}}),{status,headers:{location:'https://evil.example'}});}}),e=>e.code===code&&!e.message.includes('evil'));
    assert.equal(requests,1);assert.equal(cancelled,true);
  }
});

test('XML, UTF8, compression and byte/fragment budgets reject before SDK parsing and clean the body',async()=>{
  for(const body of ['<!DOCTYPE ListBucketResult [<!ENTITY x SYSTEM "file:///PRIVATE">]>'+xml(),xml().replace('<Name>','<?PRIVATE x?><Name>'),'<broken>',Buffer.from([0xff])])
    await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>response(body)}),e=>e.code==='S3_INVALID_RESPONSE'&&!e.message.includes('PRIVATE'));
  for(const headers of [{'content-type':'text/html'},{'content-type':'application/xml','content-encoding':'gzip'},{'content-type':'application/xml','content-length':String(S3_LIMITS.responseBytes+1)}]){
    let cancelled=false;await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers})}),e=>['S3_INVALID_RESPONSE','S3_LIMIT'].includes(e.code));assert.equal(cancelled,true);
  }
  let fragments=0,cancelled=false;await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>response(new ReadableStream({pull(c){if(fragments++<S3_LIMITS.chunks+10)c.enqueue(Uint8Array.of(32));},cancel(){cancelled=true;}}))}),e=>e.code==='S3_LIMIT');assert.equal(cancelled,true);
});

test('observation owns credentials, source and transport before await and late aborted bodies are cancelled',async()=>{
  const config=resolveS3Connector(env()),options={fetch:async()=>response(xml())};const pending=observeS3Prefix(config,options);config.secretAccessKey='PRIVATE_MUTATED';config.source.bucket='other';options.fetch=async()=>{throw new Error('PRIVATE_FETCH');};
  assert.equal((await pending).source.bucket,'fixture-bucket');
  const controller=new AbortController();let finish,cancelled=false;
  const late=observeS3Prefix(resolveS3Connector(env()),{signal:controller.signal,fetch:()=>new Promise(resolve=>finish=resolve)});
  while(!finish)await new Promise(resolve=>setImmediate(resolve));controller.abort('PRIVATE_CANCEL');await assert.rejects(late,e=>e.code==='S3_CANCELLED'&&!e.message.includes('PRIVATE_'));
  finish(response(new ReadableStream({cancel(){cancelled=true;}})));await new Promise(resolve=>setImmediate(resolve));assert.equal(cancelled,true);
});

test('monotonic deadlines, item and page budgets reject complete-looking results',async(t)=>{
  let now=0;t.mock.method(performance,'now',()=>now);
  try{await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>{now=S3_LIMITS.totalTimeoutMs+1;return response(xml());}}),e=>e.code==='S3_TIMEOUT');}finally{t.mock.restoreAll();}
  let calls=0;await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>{const n=calls++;return response(xml({files:Array.from({length:20},(_,i)=>object('kb/'+(n*20+i)+'.txt')),prefixes:[],more:true,token:'next-'+n,echo:n?'next-'+(n-1):undefined}));}}),e=>e.code==='S3_LIMIT');assert.ok(calls<=11);
  calls=0;await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>{const n=calls++;return response(xml({files:[object('kb/'+n+'.txt')],prefixes:[],more:true,token:'next-'+n,echo:n?'next-'+(n-1):undefined}));}}),e=>e.code==='S3_LIMIT');assert.equal(calls,S3_LIMITS.maxPages);
});

test('real loopback HTTP sees signed ListObjectsV2 only, including owner header and fixed pagination inputs',async()=>{
  let calls=0;const server=createServer((req,res)=>{calls++;assert.equal(req.method,'GET');assert.match(req.headers.authorization,/^AWS4-HMAC-SHA256 /);assert.equal(req.headers['x-amz-expected-bucket-owner'],'123456789012');assert.equal(new URL(req.url,'http://test').searchParams.get('prefix'),'kb/');res.writeHead(200,{'content-type':'application/xml'});res.end(xml());});server.listen(0,'127.0.0.1');await once(server,'listening');
  try{const snapshot=await observeS3Prefix(resolveS3Connector(env()),{fetch:(url,init)=>{const u=new URL(url);return fetch('http://127.0.0.1:'+server.address().port+u.pathname+u.search,init);}});assert.equal(snapshot.entries.length,2);assert.equal(calls,2);}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('wire queries preserve the SDK RFC3986 encoding for spaces, plus signs and reserved prefix characters',async()=>{
  const prefix="kb space+%()!~'*/",config=resolveS3Connector({...env(),RAG_S3_PREFIX:prefix});
  const result=await observeS3Prefix(config,{fetch:async(url,init)=>{const u=new URL(url);assert.ok(!u.search.includes('+'));assert.match(u.search,/kb%20space%2B%25%28%29%21~%27%2A%2F/);verifyWireSignature(url,init.headers);
    return response(xml({prefix:encodeURIComponent(prefix),files:[object(prefix+'a.txt')],prefixes:[]}));}});assert.equal(result.entries[0].key,prefix+'a.txt');
});

test('framing scalars cannot hide nested XML or accept unknown response fields',async()=>{
  for(const body of [xml().replace('<Name>fixture-bucket</Name>','<Name><X/>fixture-bucket</Name>'),xml().replace('</ListBucketResult>','<Unexpected>hidden</Unexpected></ListBucketResult>'),
    xml().replace('<Size>42</Size>','<Size>42</Size><Size>42</Size>'),xml().replace('<Contents>','<Contents PRIVATE="hidden">')])
    await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>response(body)}),e=>e.code==='S3_INVALID_RESPONSE'&&!e.message.includes('PRIVATE'));
});

test('real response-byte and total-byte limits are enforced and pre-cancelled calls never fetch',async()=>{
  const controller=new AbortController();controller.abort('PRIVATE_ABORT');let calls=0;
  await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{signal:controller.signal,fetch:async()=>{calls++;return response(xml());}}),e=>e.code==='S3_CANCELLED');assert.equal(calls,0);
  await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async()=>response(Buffer.alloc(S3_LIMITS.responseBytes+1,32))}),e=>e.code==='S3_LIMIT');
  const padding='<!--'+'x'.repeat(480*1024)+'-->';calls=0;
  await assert.rejects(observeS3Prefix(resolveS3Connector(env()),{fetch:async(url)=>{const token=new URL(url).searchParams.get('continuation-token'),n=token===null?0:Number(token);calls++;
    const body=xml({files:Array.from({length:20},(_,i)=>object('kb/'+(n*20+i)+'.txt')),prefixes:[],more:n<9,token:n<9?String(n+1):undefined,echo:token??undefined}).replace('</ListBucketResult>',padding+'</ListBucketResult>');
    assert.ok(Buffer.byteLength(body)<S3_LIMITS.responseBytes);return response(body);
  }}),e=>e.code==='S3_LIMIT');assert.ok(calls>10&&calls<20);
});
