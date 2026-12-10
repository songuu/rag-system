import {createHash} from 'node:crypto';
import {ListObjectsV2Command,GetObjectCommand,type ListObjectsV2CommandOutput} from '@aws-sdk/client-s3';
import {Readable} from 'node:stream';
import {SaxesParser} from 'saxes';
import {canonicalJson} from '../rag/eval/canonical-json';
import {createS3ReadClient} from './s3-read-client';
export {parseObservation as captureS3Observation};

export const S3_LIMITS=Object.freeze({pageSize:20,maxItems:200,maxPages:20,responseBytes:512*1024,totalBytes:8*1024*1024,
  chunks:4096,xmlNodes:4000,xmlDepth:8,requestTimeoutMs:8000,totalTimeoutMs:30000});
type Code='S3_INVALID_CONFIG'|'S3_INVALID_RESPONSE'|'S3_INVALID_SNAPSHOT'|'S3_UNAVAILABLE'|'S3_UNAUTHORIZED'|'S3_FORBIDDEN'
  |'S3_RATE_LIMITED'|'S3_LIMIT'|'S3_TIMEOUT'|'S3_CANCELLED'|'S3_OBSERVATION_CHANGED'|'S3_DOCUMENT_CHANGED'|'S3_DOCUMENT_UNSUPPORTED';
export class S3ConnectorError extends Error{
  readonly code:Code;
  constructor(code:Code){super('S3 observation failed: '+code);this.name='S3ConnectorError';this.code=code;}
}
function fail(code:Code):never{throw new S3ConnectorError(code);}
const hash=(value:unknown)=>'sha256:'+createHash('sha256').update(canonicalJson(value)).digest('hex');
interface Source{origin:string;bucket:string;region:string;prefix:string;expectedBucketOwner:string;connectorId:string;readerId:string;
  principalDigest:string;scope:{tenantId:string;corpusId:string}}
export interface S3ConnectorConfig{source:Source;accessKeyId:string;secretAccessKey:string;sessionToken?:string}
type ObjectEntry={kind:'object';key:string;etag:string;size:number;lastModified:string};
type Entry=ObjectEntry|{kind:'prefix';key:string};
export interface S3Observation{schemaVersion:'s3-observation/v1';source:Source;scopeMode:'direct-children';consistency:'two-equal-property-observations';
  entries:Entry[];prefixMarker:ObjectEntry|null;contentVerification:'not-read';permissionMapping:'unverified';
  queueDispatched:false;checkpointAdvanced:false;productionCapable:false;digest:string}
function object(value:unknown,code:Code):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))fail(code);return value as Record<string,unknown>;}
function text(value:unknown,max:number,code:Code):string{
  if(typeof value!=='string'||!value.trim()||Buffer.byteLength(value)>max||/[\u0000-\u001f\u007f]/.test(value))fail(code);
  try{encodeURIComponent(value);}catch{return fail(code);}return value;
}
function parseSource(input:unknown):Source{
  const code='S3_INVALID_CONFIG',raw=object(input,code),scope=object(raw.scope,code);
  const bucket=text(raw.bucket,63,code),region=text(raw.region,32,code),prefix=text(raw.prefix,256,code);
  if(!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)||bucket.endsWith('--x-s3')||bucket.endsWith('--ol-s3')
    ||!/^(?:us|eu|ap|ca|sa|me|af|il|mx)-(?:central|east|west|north|south|northeast|northwest|southeast|southwest)-[1-9]$/.test(region)||!prefix.endsWith('/'))fail(code);
  const origin='https://'+bucket+'.s3.'+region+'.amazonaws.com';if(raw.origin!==undefined&&raw.origin!==origin)fail(code);
  const expectedBucketOwner=text(raw.expectedBucketOwner,12,code),principalDigest=text(raw.principalDigest,71,code);
  if(!/^[0-9]{12}$/.test(expectedBucketOwner)||!/^sha256:[a-f0-9]{64}$/.test(principalDigest))fail(code);
  return {origin,bucket,region,prefix,expectedBucketOwner,connectorId:text(raw.connectorId,128,code),readerId:text(raw.readerId,128,code),principalDigest,
    scope:{tenantId:text(scope.tenantId,128,code),corpusId:text(scope.corpusId,128,code)}};
}
function credentials(accessKeyId:unknown,secretAccessKey:unknown,sessionToken:unknown){
  const code='S3_INVALID_CONFIG',key=text(accessKeyId,128,code),secret=text(secretAccessKey,256,code);
  if(!/^[A-Za-z0-9]{16,128}$/.test(key))fail(code);
  return {accessKeyId:key,secretAccessKey:secret,...(sessionToken===undefined?{}:{sessionToken:text(sessionToken,4096,code)})};
}
export function resolveS3Connector(env:Record<string,string|undefined>):S3ConnectorConfig{
  const values=credentials(env.AWS_ACCESS_KEY_ID,env.AWS_SECRET_ACCESS_KEY,env.AWS_SESSION_TOKEN);
  return {...values,source:parseSource({bucket:env.RAG_S3_BUCKET,region:env.RAG_S3_REGION,prefix:env.RAG_S3_PREFIX,expectedBucketOwner:env.RAG_S3_EXPECTED_BUCKET_OWNER,
    connectorId:env.RAG_S3_CONNECTOR_ID,readerId:env.RAG_S3_READER_ID,principalDigest:hash(['s3-principal/v1',values.accessKeyId]),scope:{tenantId:env.RAG_TENANT_ID,corpusId:env.RAG_CORPUS_ID}})};
}
function ownedConfig(input:S3ConnectorConfig){
  try{const raw=object(input,'S3_INVALID_CONFIG'),source=parseSource(raw.source),values=credentials(raw.accessKeyId,raw.secretAccessKey,raw.sessionToken);
    if(source.principalDigest!==hash(['s3-principal/v1',values.accessKeyId]))fail('S3_INVALID_CONFIG');return {source,...values};
  }catch{return fail('S3_INVALID_CONFIG');}
}
function key(value:unknown,source:Source,kind:'object'|'prefix'){
  const result=text(value,512,'S3_INVALID_RESPONSE');if(!result.startsWith(source.prefix))fail('S3_INVALID_RESPONSE');
  let child=result.slice(source.prefix.length);
  if(kind==='prefix'){if(!child.endsWith('/'))fail('S3_INVALID_RESPONSE');child=child.slice(0,-1);}
  if(child.includes('/')||kind==='prefix'&&!child||kind==='object'&&result!==source.prefix&&!child)fail('S3_INVALID_RESPONSE');return result;
}
function entry(input:unknown,source:Source):Entry{
  const raw=object(input,'S3_INVALID_RESPONSE');
  if(raw.kind==='prefix')return {kind:'prefix',key:key(raw.key,source,'prefix')};
  if(raw.kind!=='object')fail('S3_INVALID_RESPONSE');
  const etag=text(raw.etag,258,'S3_INVALID_RESPONSE'),lastModified=text(raw.lastModified,24,'S3_INVALID_RESPONSE');
  if(!/^"[\x21\x23-\x7e]{0,256}"$/.test(etag)||!Number.isSafeInteger(raw.size)||Number(raw.size)<0
    ||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(lastModified))fail('S3_INVALID_RESPONSE');
  try{if(new Date(lastModified).toISOString()!==lastModified)fail('S3_INVALID_RESPONSE');}catch{return fail('S3_INVALID_RESPONSE');}
  const result={kind:'object' as const,key:key(raw.key,source,'object'),etag,size:Number(raw.size),lastModified};
  if(result.key===source.prefix&&result.size!==0)fail('S3_INVALID_RESPONSE');return result;
}
function observation(source:Source,entries:Entry[],prefixMarker:ObjectEntry|null):S3Observation{
  const sorted=[...entries].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
  const base={schemaVersion:'s3-observation/v1' as const,source,scopeMode:'direct-children' as const,consistency:'two-equal-property-observations' as const,
    entries:sorted,prefixMarker,contentVerification:'not-read' as const,permissionMapping:'unverified' as const,queueDispatched:false as const,checkpointAdvanced:false as const,productionCapable:false as const};
  return {...base,digest:hash(base)};
}
function parseObservation(input:unknown):S3Observation{
  try{
    const raw=object(input,'S3_INVALID_SNAPSHOT'),source=parseSource(raw.source);
    if(raw.schemaVersion!=='s3-observation/v1'||raw.scopeMode!=='direct-children'||raw.consistency!=='two-equal-property-observations'
      ||raw.contentVerification!=='not-read'||raw.permissionMapping!=='unverified'||raw.queueDispatched!==false||raw.checkpointAdvanced!==false||raw.productionCapable!==false
      ||!Array.isArray(raw.entries)||raw.entries.length>S3_LIMITS.maxItems)fail('S3_INVALID_SNAPSHOT');
    const seen=new Set<string>(),entries=raw.entries.map(value=>{const item=entry(value,source);if(item.key===source.prefix||seen.has(item.key))fail('S3_INVALID_SNAPSHOT');seen.add(item.key);return item;});
    const marker=raw.prefixMarker===null?null:entry(raw.prefixMarker,source);if(marker&&(marker.kind!=='object'||marker.key!==source.prefix))fail('S3_INVALID_SNAPSHOT');
    const result=observation(source,entries,marker as ObjectEntry|null);if(raw.digest!==result.digest)fail('S3_INVALID_SNAPSHOT');return result;
  }catch{return fail('S3_INVALID_SNAPSHOT');}
}
function decode(value:unknown){try{return decodeURIComponent(text(value,2048,'S3_INVALID_RESPONSE'));}catch{return fail('S3_INVALID_RESPONSE');}}
function page(output:ListObjectsV2CommandOutput,source:Source,token:string|undefined){
  if(output.Name!==source.bucket||output.EncodingType!=='url'||decode(output.Prefix)!==source.prefix||decode(output.Delimiter)!=='/'
    ||output.MaxKeys!==S3_LIMITS.pageSize||typeof output.IsTruncated!=='boolean'||output.ContinuationToken!==token||output.StartAfter!==undefined)fail('S3_INVALID_RESPONSE');
  const contents=output.Contents??[],prefixes=output.CommonPrefixes??[];
  if(!Array.isArray(contents)||!Array.isArray(prefixes)||output.KeyCount!==contents.length+prefixes.length||output.KeyCount>S3_LIMITS.pageSize)fail('S3_INVALID_RESPONSE');
  const entries:Entry[]=contents.map(item=>{
    if(!(item.LastModified instanceof Date)||!Number.isFinite(item.LastModified.getTime()))fail('S3_INVALID_RESPONSE');
    return entry({kind:'object',key:decode(item.Key),etag:item.ETag,size:item.Size,lastModified:item.LastModified.toISOString()},source);
  });
  entries.push(...prefixes.map(item=>entry({kind:'prefix',key:decode(item.Prefix)},source)));
  if(output.IsTruncated){if(!entries.length)fail('S3_INVALID_RESPONSE');return {entries,next:text(output.NextContinuationToken,2048,'S3_INVALID_RESPONSE')};}
  if(output.NextContinuationToken!==undefined)fail('S3_INVALID_RESPONSE');return {entries,next:undefined};
}
function validateXml(xml:string){
  if(/<!DOCTYPE/i.test(xml))fail('S3_INVALID_RESPONSE');
  const rootFields=['Name','Prefix','Delimiter','EncodingType','MaxKeys','KeyCount','IsTruncated','ContinuationToken','NextContinuationToken','StartAfter'];
  const objectFields=['Key','LastModified','ETag','Size','StorageClass','ChecksumAlgorithm','ChecksumType'];
  const stack:Array<{name:string;seen:Map<string,number>;bytes:number}>=[];
  const parser=new SaxesParser({xmlns:true});let nodes=0,root=false;
  parser.on('error',()=>fail('S3_INVALID_RESPONSE'));parser.on('doctype',()=>fail('S3_INVALID_RESPONSE'));parser.on('processinginstruction',()=>fail('S3_INVALID_RESPONSE'));
  parser.on('xmldecl',decl=>{if(decl.version!=='1.0'||decl.encoding&&decl.encoding.toLowerCase()!=='utf-8')fail('S3_INVALID_RESPONSE');});
  parser.on('opentag',tag=>{if(stack.length>=S3_LIMITS.xmlDepth||++nodes>S3_LIMITS.xmlNodes)fail('S3_LIMIT');
    if(tag.uri!=='http://s3.amazonaws.com/doc/2006-03-01/'||Object.keys(tag.attributes).length>8
      ||Object.values(tag.attributes).some(attribute=>attribute.uri!=='http://www.w3.org/2000/xmlns/'))fail('S3_INVALID_RESPONSE');
    const parent=stack[stack.length-1];
    if(!parent){if(root||tag.local!=='ListBucketResult')fail('S3_INVALID_RESPONSE');root=true;}
    else{
      const allowed=parent.name==='ListBucketResult'?[...rootFields,'Contents','CommonPrefixes']:parent.name==='Contents'?objectFields:parent.name==='CommonPrefixes'?['Prefix']:[];
      if(!allowed.includes(tag.local))fail('S3_INVALID_RESPONSE');
      const count=(parent.seen.get(tag.local)??0)+1;parent.seen.set(tag.local,count);
      if(count>1&&!(parent.name==='ListBucketResult'&&['Contents','CommonPrefixes'].includes(tag.local))&&!(parent.name==='Contents'&&tag.local==='ChecksumAlgorithm'))fail('S3_INVALID_RESPONSE');
    }stack.push({name:tag.local,seen:new Map(),bytes:0});
  });
  const content=(value:string)=>{const node=stack[stack.length-1];if(!node){if(value.trim())fail('S3_INVALID_RESPONSE');return;}
    node.bytes+=Buffer.byteLength(value);if(node.bytes>8192)fail('S3_LIMIT');
    if(['ListBucketResult','Contents','CommonPrefixes'].includes(node.name)&&value.trim())fail('S3_INVALID_RESPONSE');};parser.on('text',content);parser.on('cdata',content);
  parser.on('closetag',()=>{const node=stack.pop();if(!node)fail('S3_INVALID_RESPONSE');
    const required=node.name==='ListBucketResult'?['Name','Prefix','Delimiter','EncodingType','MaxKeys','KeyCount','IsTruncated']:node.name==='Contents'?['Key','ETag','Size','LastModified']:node.name==='CommonPrefixes'?['Prefix']:[];
    if(required.some(name=>!node.seen.has(name)))fail('S3_INVALID_RESPONSE');});
  parser.write(xml).close();if(!root||stack.length)fail('S3_INVALID_RESPONSE');
}
function abortable<T>(work:Promise<T>,signal:AbortSignal):Promise<T>{
  return new Promise((resolve,reject)=>{const abort=()=>reject(new S3ConnectorError('S3_CANCELLED'));signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();work.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));});
}
interface SignedRequest{protocol:string;hostname:string;port?:number;path:string;method:string;headers:Record<string,string>;query?:Record<string,string|string[]|null>}

/** ListObjectsV2 only; no default credential chain, endpoint overrides, object reads or region redirects. */
export async function observeS3Prefix(input:S3ConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={}):Promise<S3Observation>{
  const config=ownedConfig(input),source=config.source,caller=options.signal,providerFetch=options.fetch??fetch;
  const expires=performance.now()+S3_LIMITS.totalTimeoutMs,timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),S3_LIMITS.totalTimeoutMs);
  const signal=AbortSignal.any([timeout.signal,...(caller?[caller]:[])]);let totalBytes=0;
  const check=()=>{if(caller?.aborted)fail('S3_CANCELLED');if(signal.aborted||performance.now()>=expires)fail('S3_TIMEOUT');};
  async function readPage(token:string|undefined){
    const deadline=performance.now()+S3_LIMITS.requestTimeoutMs,requestTimeout=new AbortController(),requestTimer=setTimeout(()=>requestTimeout.abort(),S3_LIMITS.requestTimeoutMs);
    const readSignal=AbortSignal.any([signal,requestTimeout.signal]);
    const readCheck=()=>{check();if(readSignal.aborted||performance.now()>=deadline)fail('S3_TIMEOUT');};
    let response:Response|undefined,reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    const cancel=()=>{try{if(reader&&response?.body?.locked)void reader.cancel().catch(()=>{});else void response?.body?.cancel().catch(()=>{});}catch{/* Transport failures must not escape as provider-owned errors. */}};
    readSignal.addEventListener('abort',cancel,{once:true});
    const handler={handle:async(request:SignedRequest)=>{
      try{
        readCheck();const query=request.query??{},expected:Record<string,string>={'list-type':'2',prefix:source.prefix,delimiter:'/','max-keys':String(S3_LIMITS.pageSize),'encoding-type':'url',...(token===undefined?{}:{'continuation-token':token})};
        if(request.method!=='GET'||request.protocol!=='https:'||request.hostname!==new URL(source.origin).hostname||request.port&&request.port!==443||request.path!=='/'
          ||Object.keys(query).some(k=>!(k in expected)&&!(k==='x-id'&&query[k]==='ListObjectsV2'))||Object.keys(expected).some(k=>query[k]!==expected[k])
          ||request.headers['x-amz-expected-bucket-owner']!==source.expectedBucketOwner)fail('S3_INVALID_RESPONSE');
        // Match Smithy's wire encoding: form encoding would change signed spaces to '+'.
        const encode=(value:string)=>encodeURIComponent(value).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
        const url=new URL(source.origin+'/');url.search=Object.keys(query).sort().map(name=>{
          const value=query[name];if(typeof value!=='string')fail('S3_INVALID_RESPONSE');return encode(name)+'='+encode(value);
        }).join('&');
        try{response=await providerFetch(url,{method:'GET',headers:request.headers,redirect:'error',cache:'no-store',signal:readSignal});}catch{readCheck();return fail('S3_UNAVAILABLE');}
        readCheck();if(response.status!==200)fail(response.status===401?'S3_UNAUTHORIZED':response.status===403?'S3_FORBIDDEN':response.status===429?'S3_RATE_LIMITED':'S3_UNAVAILABLE');
        if(!/^(?:application|text)\/xml(?:\s*;\s*charset="?utf-8"?)?$/i.test(response.headers.get('content-type')??'')||!['','identity'].includes(response.headers.get('content-encoding')??'')||!response.body)fail('S3_INVALID_RESPONSE');
        const declared=response.headers.get('content-length');if(declared!==null&&(!/^[0-9]+$/.test(declared)||Number(declared)>S3_LIMITS.responseBytes))fail('S3_LIMIT');
        reader=response.body.getReader();let size=0,drained=false;const chunks:Uint8Array[]=[];
        try{for(;;){const part=await reader.read();readCheck();if(part.done){drained=true;break;}
          size+=part.value.byteLength;totalBytes+=part.value.byteLength;
          if(size>S3_LIMITS.responseBytes||totalBytes>S3_LIMITS.totalBytes||chunks.length>=S3_LIMITS.chunks)fail('S3_LIMIT');chunks.push(part.value);
        }}finally{if(!drained)cancel();try{reader.releaseLock();}catch{/* An uncooperative read may still be pending. */}}
        if(declared!==null&&size!==Number(declared))fail('S3_INVALID_RESPONSE');
        const bytes=Buffer.concat(chunks);validateXml(new TextDecoder('utf-8',{fatal:true}).decode(bytes));readCheck();
        return {response:{statusCode:200,headers:Object.fromEntries(response.headers),body:bytes}};
      }catch(error){cancel();throw error;}
    },destroy(){/* Every fetch body is consumed or explicitly cancelled above. */}};
    const client=createS3ReadClient(config,handler);
    try{
      readCheck();const output=await abortable(client.send(new ListObjectsV2Command({Bucket:source.bucket,Prefix:source.prefix,Delimiter:'/',MaxKeys:S3_LIMITS.pageSize,EncodingType:'url',
        ExpectedBucketOwner:source.expectedBucketOwner,...(token===undefined?{}:{ContinuationToken:token})}),{abortSignal:readSignal}),readSignal);
      readCheck();return page(output,source,token);
    }catch(error){readCheck();cancel();if(error instanceof S3ConnectorError)throw error;return fail('S3_INVALID_RESPONSE');}
    finally{clearTimeout(requestTimer);readSignal.removeEventListener('abort',cancel);client.destroy();}
  }
  async function scan(){
    const entries:Entry[]=[],seen=new Set<string>(),tokens=new Set<string>();let marker:ObjectEntry|null=null,token:string|undefined;
    for(let index=0;index<S3_LIMITS.maxPages;index++){
      check();const result=await readPage(token);check();
      for(const item of result.entries){if(seen.has(item.key))fail('S3_INVALID_RESPONSE');seen.add(item.key);
        if(item.kind==='object'&&item.key===source.prefix)marker=item;else entries.push(item);
        if(entries.length>S3_LIMITS.maxItems)fail('S3_LIMIT');}
      if(result.next===undefined)return observation(source,entries,marker);
      if(tokens.has(result.next))fail('S3_INVALID_RESPONSE');tokens.add(result.next);token=result.next;
    }return fail('S3_LIMIT');
  }
  try{check();const first=await scan(),second=await scan();check();if(first.digest!==second.digest)fail('S3_OBSERVATION_CHANGED');return first;}
  catch(error){check();if(error instanceof S3ConnectorError)throw error;return fail('S3_INVALID_RESPONSE');}
  finally{clearTimeout(timer);}
}

export const S3_DOCUMENT_LIMITS=Object.freeze({bytes:2*1024*1024,chunks:4096,timeoutMs:8000});
const binaryTypes=Object.freeze({pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
/** Internal execution snapshot includes credentials; never serialize it. */
export function captureS3ObjectSelection(input:S3ConnectorConfig,observationInput:unknown,keyInput:unknown){
  const selected=captureS3ObjectSelections(input,observationInput,[keyInput]);
  return {config:selected.config,observation:selected.observation,...selected.objects[0]};
}
/** Own and validate the complete object selection before any asynchronous work. Includes credentials. */
export function captureS3ObjectSelections(input:S3ConnectorConfig,observationInput:unknown,keyInputs:readonly unknown[]){
  if(!Array.isArray(keyInputs)||keyInputs.length>S3_LIMITS.maxItems)fail('S3_INVALID_RESPONSE');
  const config=ownedConfig(input),observed=parseObservation(observationInput);
  if(canonicalJson(config.source)!==canonicalJson(observed.source))fail('S3_INVALID_SNAPSHOT');
  const entries=new Map(observed.entries.map(item=>[item.key,item])),seen=new Set<string>();
  const objects=keyInputs.map(value=>{
    const id=key(value,config.source,'object'),selected=entries.get(id);
    if(!selected||selected.kind!=='object'||seen.has(id)||id.split('/').some(part=>part==='.'||part==='..'))fail('S3_INVALID_RESPONSE');seen.add(id);
    const entry=Object.freeze({...selected}),filename=id.slice(config.source.prefix.length);
    const format:'text'|'pdf'|'docx'|undefined=/\.(?:txt|md|markdown)$/i.test(filename)?'text':/\.pdf$/i.test(filename)?'pdf':/\.docx$/i.test(filename)?'docx':undefined;
    if(!format)fail('S3_DOCUMENT_UNSUPPORTED');if(entry.size>S3_DOCUMENT_LIMITS.bytes)fail('S3_LIMIT');
    return Object.freeze({entry,filename,format});
  });return {config,observation:observed,objects:Object.freeze(objects)};
}

/** One complete conditional GetObject of an observed direct child, never a range or version fallback. */
export async function readS3ObservedObject(input:S3ConnectorConfig,observationInput:unknown,keyInput:unknown,options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  const caller=options.signal;if(caller?.aborted)fail('S3_CANCELLED');
  const selected=captureS3ObjectSelection(input,observationInput,keyInput),{source}=selected.config,entry=selected.entry;
  const providerFetch=options.fetch??fetch,timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),S3_DOCUMENT_LIMITS.timeoutMs);
  const signal=AbortSignal.any([timeout.signal,...(caller?[caller]:[])]),expires=performance.now()+S3_DOCUMENT_LIMITS.timeoutMs;
  let response:Response|undefined,reader:ReadableStreamDefaultReader<Uint8Array>|undefined,bytes:Buffer|undefined,sdkBody:Readable|undefined;
  const check=()=>{if(caller?.aborted)fail('S3_CANCELLED');if(signal.aborted||performance.now()>=expires)fail('S3_TIMEOUT');};
  const cancel=()=>{try{if(reader&&response?.body?.locked)void reader.cancel().catch(()=>{});else void response?.body?.cancel().catch(()=>{});}catch{/* Never await noncooperative cancellation or expose provider errors. */}};
  signal.addEventListener('abort',cancel,{once:true});
  const encode=(value:string)=>encodeURIComponent(value).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
  const expectedPath='/'+entry.key.split('/').map(encode).join('/');
  const handler={handle:async(request:SignedRequest)=>{try{
    check();const query=request.query??{};
    if(request.protocol!=='https:'||request.hostname!==new URL(source.origin).hostname||request.port&&request.port!==443||request.method!=='GET'||request.path!==expectedPath
      ||Object.keys(query).some(name=>name!=='x-id'||query[name]!=='GetObject')||request.headers['if-match']!==entry.etag
      ||request.headers['x-amz-expected-bucket-owner']!==source.expectedBucketOwner||request.headers.host!==new URL(source.origin).host
      ||['range','if-none-match','if-modified-since','if-unmodified-since','x-amz-request-payer','x-amz-checksum-mode'].some(name=>request.headers[name]!==undefined))fail('S3_INVALID_RESPONSE');
    const url=new URL(source.origin+expectedPath);url.search=Object.keys(query).sort().map(name=>encode(name)+'='+encode(String(query[name]))).join('&');
    try{response=await providerFetch(url,{method:'GET',headers:request.headers,redirect:'error',cache:'no-store',signal});}catch{check();return fail('S3_UNAVAILABLE');}
    check();if(response.status!==200)fail(response.status===404||response.status===412?'S3_DOCUMENT_CHANGED':response.status===401?'S3_UNAUTHORIZED':response.status===403?'S3_FORBIDDEN':response.status===429?'S3_RATE_LIMITED':'S3_UNAVAILABLE');
    if(response.headers.get('etag')!==entry.etag||response.headers.get('x-amz-delete-marker')==='true')fail('S3_DOCUMENT_CHANGED');
    const type=response.headers.get('content-type')??'',supported=selected.format==='text'?/^text\/(?:plain|markdown)(?:\s*;\s*charset="?utf-8"?)?$/i.test(type):type.trim().toLowerCase()===binaryTypes[selected.format];
    if(!supported||!['','identity'].includes(response.headers.get('content-encoding')??'')||response.headers.has('content-range')||!response.body)fail('S3_INVALID_RESPONSE');
    const length=response.headers.get('content-length');if(length!==null){if(!/^[0-9]+$/.test(length))fail('S3_INVALID_RESPONSE');if(Number(length)!==entry.size)fail('S3_DOCUMENT_CHANGED');}
    reader=response.body.getReader();let size=0,drained=false;const chunks:Uint8Array[]=[];
    try{for(;;){const part=await reader.read();check();if(part.done){drained=true;break;}size+=part.value.byteLength;
      if(size>S3_DOCUMENT_LIMITS.bytes||chunks.length>=S3_DOCUMENT_LIMITS.chunks)fail('S3_LIMIT');if(size>entry.size)fail('S3_DOCUMENT_CHANGED');chunks.push(part.value);
    }}finally{if(!drained)cancel();try{reader.releaseLock();}catch{/* An aborted read may still be pending. */}}
    if(size!==entry.size)fail('S3_DOCUMENT_CHANGED');bytes=Buffer.concat(chunks);if(selected.format==='text')new TextDecoder('utf-8',{fatal:true}).decode(bytes);check();
    // GetObject's SDK deserializer expects a stream. It receives only our already bounded bytes.
    sdkBody=Readable.from([bytes]);return {response:{statusCode:200,headers:Object.fromEntries(response.headers),body:sdkBody}};
  }catch(error){cancel();throw error;}},destroy(){/* Fetch bodies and the bounded SDK stream are cleaned explicitly. */}};
  const client=createS3ReadClient(selected.config,handler),command=new GetObjectCommand({Bucket:source.bucket,Key:entry.key,IfMatch:entry.etag,ExpectedBucketOwner:source.expectedBucketOwner});
  command.middlewareStack.add(next=>async args=>{(args.request as SignedRequest).headers['accept-encoding']='identity';return next(args);},{step:'build',name:'boundedS3IdentityEncoding'});
  try{
    check();const output=await abortable(client.send(command,{abortSignal:signal}),signal);check();
    if(!bytes||output.ETag!==entry.etag||output.ContentLength!==undefined&&output.ContentLength!==bytes.length)fail('S3_INVALID_RESPONSE');
    const sourceByteHash='sha256:'+createHash('sha256').update(bytes).digest('hex');check();
    return {bytes,filename:selected.filename,entry,sourceDigest:hash(source),observationDigest:selected.observation.digest,sourceByteHash,
      sourceBindingDigest:hash(['s3-document/v1',source,entry,sourceByteHash])};
  }catch(error){
    const cancelled=caller?.aborted,timedOut=signal.aborted||performance.now()>=expires;timeout.abort();cancel();
    if(cancelled)fail('S3_CANCELLED');if(timedOut)fail('S3_TIMEOUT');if(error instanceof S3ConnectorError)throw error;return fail('S3_INVALID_RESPONSE');
  }finally{clearTimeout(timer);signal.removeEventListener('abort',cancel);sdkBody?.destroy();client.destroy();}
}

export function planS3Sync(currentInput:unknown,previousInput?:unknown){
  const current=parseObservation(currentInput),previous=previousInput===undefined?undefined:parseObservation(previousInput);
  if(previous&&hash(previous.source)!==hash(current.source))fail('S3_INVALID_SNAPSHOT');
  const prior=new Map(previous?.entries.map(item=>[item.key,item])??[]),added:Entry[]=[],changed:Array<{before:Entry;after:Entry}>=[],unchangedMetadata:string[]=[];
  for(const item of current.entries){const before=prior.get(item.key);prior.delete(item.key);if(!before)added.push(item);else if(canonicalJson(before)===canonicalJson(item))unchangedMetadata.push(item.key);else changed.push({before,after:item});}
  return {schemaVersion:'s3-sync-plan/v1',sourceDigest:hash(current.source),observationDigest:current.digest,baselineDigest:previous?.digest??null,
    prefixMarkerChanged:canonicalJson(previous?.prefixMarker??null)!==canonicalJson(current.prefixMarker),
    added,changed,unchangedMetadata,noLongerVisible:[...prior.keys()].sort().map(key=>({key,reason:'not-visible-in-current-observation'})),
    contentVerification:'not-read',permissionMapping:'unverified',dispatchAllowed:false,queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
}
