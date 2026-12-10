import {createHash} from 'node:crypto';
import {SaxesParser} from 'saxes';
import {canonicalJson} from '../rag/eval/canonical-json';
export {parseObservation as captureWebDavObservation};

export const WEBDAV_LIMITS=Object.freeze({entries:200,responseBytes:4*1024*1024,totalBytes:8*1024*1024,
  chunks:4096,xmlNodes:4000,xmlDepth:8,requestTimeoutMs:8000,totalTimeoutMs:30000});
type Code='WEBDAV_INVALID_CONFIG'|'WEBDAV_INVALID_RESPONSE'|'WEBDAV_INVALID_SNAPSHOT'|'WEBDAV_UNAVAILABLE'
  |'WEBDAV_UNAUTHORIZED'|'WEBDAV_FORBIDDEN'|'WEBDAV_RATE_LIMITED'|'WEBDAV_LIMIT'|'WEBDAV_TIMEOUT'|'WEBDAV_CANCELLED'|'WEBDAV_OBSERVATION_CHANGED'
  |'WEBDAV_DOCUMENT_CHANGED'|'WEBDAV_DOCUMENT_UNSUPPORTED';
export class WebDavConnectorError extends Error {
  readonly code:Code;
  constructor(code:Code){super('WebDAV observation failed: '+code);this.name='WebDavConnectorError';this.code=code;}
}
function fail(code:Code):never{throw new WebDavConnectorError(code);}
const hash=(value:unknown)=>'sha256:'+createHash('sha256').update(canonicalJson(value)).digest('hex');
interface Source{origin:string;collectionPath:string;connectorId:string;readerId:string;principalDigest:string;scope:{tenantId:string;corpusId:string}}
export interface WebDavConnectorConfig{source:Source;username:string;password:string}
type Entry={href:string;kind:'file';etag:string;contentLength:number}|{href:string;kind:'collection'};
export interface WebDavObservation{
  schemaVersion:'webdav-observation/v1';source:Source;scopeMode:'direct-children';consistency:'two-equal-property-observations';
  entries:Entry[];contentVerification:'not-read';permissionMapping:'unverified';queueDispatched:false;checkpointAdvanced:false;productionCapable:false;digest:string;
}
function object(value:unknown,code:Code):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))fail(code);return value as Record<string,unknown>;}
function text(value:unknown,max:number,code:Code):string{
  if(typeof value!=='string'||!value.trim()||Buffer.byteLength(value)>max||/[\u0000-\u001f\u007f]/.test(value))fail(code);return value;
}
function path(input:unknown,code:Code):string{
  const value=text(input,512,code);
  if(!value.startsWith('/')||value.startsWith('//')||/[?#\\]/.test(value))fail(code);
  try{const result=value.split('/').map((part,index,parts)=>{
    if(!part){if(index&&index!==parts.length-1)fail(code);return '';}
    const decoded=decodeURIComponent(part);
    if(decoded==='.'||decoded==='..'||/[/%\\?#\u0000-\u001f\u007f]/.test(decoded))fail(code);
    return encodeURIComponent(decoded);
  }).join('/');if(Buffer.byteLength(result)>512)fail(code);return result;}catch{return fail(code);}
}
function parseSource(input:unknown):Source{
  const code='WEBDAV_INVALID_CONFIG',raw=object(input,code),scope=object(raw.scope,code);
  let url:URL;try{url=new URL(text(raw.origin,256,code));}catch{return fail(code);}
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash)fail(code);
  const collectionPath=path(raw.collectionPath,code);if(!collectionPath.endsWith('/'))fail(code);
  const principalDigest=text(raw.principalDigest,71,code);if(!/^sha256:[a-f0-9]{64}$/.test(principalDigest))fail(code);
  return {origin:url.origin,collectionPath,connectorId:text(raw.connectorId,128,code),readerId:text(raw.readerId,128,code),principalDigest,
    scope:{tenantId:text(scope.tenantId,128,code),corpusId:text(scope.corpusId,128,code)}};
}
function credentials(username:unknown,password:unknown){
  const result={username:text(username,320,'WEBDAV_INVALID_CONFIG'),password:text(password,4096,'WEBDAV_INVALID_CONFIG')};
  if(result.username.includes(':'))fail('WEBDAV_INVALID_CONFIG');return result;
}
export function resolveWebDavConnector(env:Record<string,string|undefined>):WebDavConnectorConfig{
  const values=credentials(env.WEBDAV_USERNAME,env.WEBDAV_PASSWORD);
  return {...values,source:parseSource({origin:env.RAG_WEBDAV_ORIGIN,collectionPath:env.RAG_WEBDAV_COLLECTION_PATH,
    connectorId:env.RAG_WEBDAV_CONNECTOR_ID,readerId:env.RAG_WEBDAV_READER_ID,principalDigest:hash(['webdav-principal/v1',values.username]),
    scope:{tenantId:env.RAG_TENANT_ID,corpusId:env.RAG_CORPUS_ID}})};
}
function ownedConfig(input:WebDavConnectorConfig):WebDavConnectorConfig{
  const source=parseSource(input.source),values=credentials(input.username,input.password);
  if(source.principalDigest!==hash(['webdav-principal/v1',values.username]))fail('WEBDAV_INVALID_CONFIG');
  return {source,...values};
}
function href(input:unknown,source:Source):string{
  const code='WEBDAV_INVALID_RESPONSE',value=text(input,1024,code);
  const result=path(value.startsWith(source.origin+'/')?value.slice(source.origin.length):value,code);
  if(result!==source.collectionPath){
    if(!result.startsWith(source.collectionPath))fail(code);
    const child=result.slice(source.collectionPath.length).replace(/\/$/,'');if(!child||child.includes('/'))fail(code);
  }
  return result;
}
interface XmlNode{name:string;children:XmlNode[];text:string}
function parseXml(value:string):XmlNode{
  // No declarations/entities can turn an observed property response into another read operation.
  if(/<!DOCTYPE/i.test(value))fail('WEBDAV_INVALID_RESPONSE');
  const parser=new SaxesParser({xmlns:true}),stack:XmlNode[]=[];let root:XmlNode|undefined,count=0;
  parser.on('error',()=>fail('WEBDAV_INVALID_RESPONSE'));
  parser.on('doctype',()=>fail('WEBDAV_INVALID_RESPONSE'));
  parser.on('processinginstruction',()=>fail('WEBDAV_INVALID_RESPONSE'));
  parser.on('xmldecl',decl=>{if(decl.version!=='1.0'||decl.encoding&&decl.encoding.toLowerCase()!=='utf-8')fail('WEBDAV_INVALID_RESPONSE');});
  parser.on('opentag',tag=>{
    if(++count>WEBDAV_LIMITS.xmlNodes||stack.length>=WEBDAV_LIMITS.xmlDepth)fail('WEBDAV_LIMIT');
    if(tag.uri!=='DAV:'||Object.keys(tag.attributes).length>8)fail('WEBDAV_INVALID_RESPONSE');
    const node:XmlNode={name:tag.local,children:[],text:''};
    if(stack.length)stack[stack.length-1].children.push(node);else{if(root)fail('WEBDAV_INVALID_RESPONSE');root=node;}
    stack.push(node);
  });
  const content=(value:string)=>{const node=stack[stack.length-1];if(node){node.text+=value;if(Buffer.byteLength(node.text)>4096)fail('WEBDAV_LIMIT');}else if(value.trim())fail('WEBDAV_INVALID_RESPONSE');};
  parser.on('text',content);parser.on('cdata',content);parser.on('closetag',()=>{stack.pop();});
  parser.write(value).close();if(!root||stack.length)fail('WEBDAV_INVALID_RESPONSE');return root;
}
function children(node:XmlNode,names:readonly string[]){
  if(node.text.trim()||node.children.some(child=>!names.includes(child.name)))fail('WEBDAV_INVALID_RESPONSE');return node.children;
}
function one(node:XmlNode,name:string){const found=node.children.filter(child=>child.name===name);if(found.length!==1)fail('WEBDAV_INVALID_RESPONSE');return found[0];}
function leaf(node:XmlNode){if(node.children.length)fail('WEBDAV_INVALID_RESPONSE');return node.text.trim();}
function fileEntry(href:string,etag:unknown,size:unknown):Entry{
  if(typeof etag!=='string'||!/^"[\x21\x23-\x7e]{0,256}"$/.test(etag)||!Number.isSafeInteger(size)||Number(size)<0)fail('WEBDAV_INVALID_RESPONSE');
  return {href,kind:'file',etag,contentLength:Number(size)};
}
function entriesFromXml(xml:string,source:Source):Entry[]{
  const root=parseXml(xml);if(root.name!=='multistatus')fail('WEBDAV_INVALID_RESPONSE');
  const responses=children(root,['response']);if(responses.length>WEBDAV_LIMITS.entries+1)fail('WEBDAV_LIMIT');
  const seen=new Set<string>(),entries:Entry[]=[];let self=false;
  for(const response of responses){
    children(response,['href','propstat','responsedescription']);const id=href(leaf(one(response,'href')),source);
    if(seen.has(id))fail('WEBDAV_INVALID_RESPONSE');seen.add(id);
    const props=new Map<string,XmlNode>(),declared=new Set<string>();
    for(const group of response.children.filter(child=>child.name==='propstat')){
      children(group,['prop','status','responsedescription']);const status=leaf(one(group,'status'));
      if(!/^HTTP\/1\.[01] (?:200|404)(?: [^\r\n]*)?$/.test(status))fail('WEBDAV_INVALID_RESPONSE');
      for(const prop of children(one(group,'prop'),['resourcetype','getetag','getcontentlength'])){
        if(declared.has(prop.name))fail('WEBDAV_INVALID_RESPONSE');declared.add(prop.name);if(status.slice(9,12)==='200')props.set(prop.name,prop);
      }
    }
    const type=props.get('resourcetype');if(!type)fail('WEBDAV_INVALID_RESPONSE');
    const collection=children(type,['collection']).length===1;
    if(type.children.length>1||collection&&(leaf(type.children[0])!==''))fail('WEBDAV_INVALID_RESPONSE');
    if(collection!==id.endsWith('/'))fail('WEBDAV_INVALID_RESPONSE');
    if(id===source.collectionPath){if(!collection)fail('WEBDAV_INVALID_RESPONSE');self=true;continue;}
    if(collection)entries.push({href:id,kind:'collection'});
    else{
      const etag=props.get('getetag'),size=props.get('getcontentlength');if(!etag||!size)fail('WEBDAV_INVALID_RESPONSE');
      const length=leaf(size);if(!/^[0-9]{1,16}$/.test(length))fail('WEBDAV_INVALID_RESPONSE');entries.push(fileEntry(id,leaf(etag),Number(length)));
    }
  }
  if(!self)fail('WEBDAV_INVALID_RESPONSE');return entries.sort((a,b)=>a.href<b.href?-1:a.href>b.href?1:0);
}
function observation(source:Source,entries:Entry[]):WebDavObservation{
  const base={schemaVersion:'webdav-observation/v1' as const,source,scopeMode:'direct-children' as const,
    consistency:'two-equal-property-observations' as const,entries,contentVerification:'not-read' as const,permissionMapping:'unverified' as const,
    queueDispatched:false as const,checkpointAdvanced:false as const,productionCapable:false as const};
  return {...base,digest:hash(base)};
}
async function abortable<T>(work:Promise<T>,signal:AbortSignal):Promise<T>{
  let abort:(()=>void)|undefined;
  try{return await Promise.race([work,new Promise<never>((_,reject)=>{abort=()=>reject(new WebDavConnectorError('WEBDAV_TIMEOUT'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();})]);}
  finally{if(abort)signal.removeEventListener('abort',abort);}
}
const requestBody='<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/></d:prop></d:propfind>';
/** Observe one configured collection twice. Never follows hrefs or fetches document bodies. */
export async function observeWebDavCollection(input:WebDavConnectorConfig,options:{fetch?:typeof fetch;signal?:AbortSignal}={}):Promise<WebDavObservation>{
  const {source,username,password}=ownedConfig(input);
  const providerFetch=options.fetch??fetch,caller=options.signal,authorization='Basic '+Buffer.from(username+':'+password).toString('base64');
  const total=new AbortController(),timer=setTimeout(()=>total.abort(),WEBDAV_LIMITS.totalTimeoutMs);
  const signal=AbortSignal.any([total.signal,...(caller?[caller]:[])]),deadline=performance.now()+WEBDAV_LIMITS.totalTimeoutMs;let totalBytes=0;
  const check=()=>{if(caller?.aborted)fail('WEBDAV_CANCELLED');if(signal.aborted||performance.now()>=deadline)fail('WEBDAV_TIMEOUT');};
  async function scan(){
    check();const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),WEBDAV_LIMITS.requestTimeoutMs);
    const readSignal=AbortSignal.any([signal,timeout.signal]),expires=performance.now()+WEBDAV_LIMITS.requestTimeoutMs;
    let response:Response|undefined,reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    const cancel=()=>{try{if(reader&&response?.body?.locked)void reader.cancel().catch(()=>{});else void response?.body?.cancel().catch(()=>{});}catch{/* Transport errors must not enter reports. */}};
    const readCheck=()=>{check();if(readSignal.aborted||performance.now()>=expires)fail('WEBDAV_TIMEOUT');};
    readSignal.addEventListener('abort',cancel,{once:true});
    async function work(){try{
      try{response=await providerFetch(source.origin+source.collectionPath,{method:'PROPFIND',headers:{Depth:'1',Accept:'application/xml',
        'Content-Type':'application/xml; charset=utf-8','Accept-Encoding':'identity',Authorization:authorization},body:requestBody,redirect:'error',cache:'no-store',signal:readSignal});}
      catch{readCheck();return fail('WEBDAV_UNAVAILABLE');}
      readCheck();
      if(response.status!==207)fail(response.status===401?'WEBDAV_UNAUTHORIZED':response.status===403?'WEBDAV_FORBIDDEN':response.status===429?'WEBDAV_RATE_LIMITED':'WEBDAV_UNAVAILABLE');
      if(!/^(?:application|text)\/xml(?:\s*;\s*charset="?utf-8"?)?$/i.test(response.headers.get('content-type')??'')||!response.body
        ||!['identity',''].includes(response.headers.get('content-encoding')??''))fail('WEBDAV_INVALID_RESPONSE');
      const length=response.headers.get('content-length');if(length!==null&&(!/^[0-9]+$/.test(length)||Number(length)>WEBDAV_LIMITS.responseBytes))fail('WEBDAV_LIMIT');
      reader=response.body.getReader();const chunks:Uint8Array[]=[];let size=0,drained=false;
      try{for(;;){const part=await reader.read();readCheck();if(part.done){drained=true;break;}
        size+=part.value.byteLength;totalBytes+=part.value.byteLength;
        if(size>WEBDAV_LIMITS.responseBytes||totalBytes>WEBDAV_LIMITS.totalBytes||chunks.length>=WEBDAV_LIMITS.chunks)fail('WEBDAV_LIMIT');chunks.push(part.value);
      }}finally{if(!drained)cancel();try{reader.releaseLock();}catch{/* A noncooperative read can still be pending. */}}
      const entries=entriesFromXml(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)),source);readCheck();return observation(source,entries);
    }catch(error){cancel();throw error;}}
    try{return await abortable(work(),readSignal);}catch(error){timeout.abort();cancel();if(caller?.aborted)fail('WEBDAV_CANCELLED');throw error;}
    finally{clearTimeout(timer);readSignal.removeEventListener('abort',cancel);}
  }
  try{check();const first=await scan(),second=await scan();check();if(first.digest!==second.digest)fail('WEBDAV_OBSERVATION_CHANGED');return first;}
  catch(error){check();if(error instanceof WebDavConnectorError)throw error;return fail('WEBDAV_INVALID_RESPONSE');}
  finally{clearTimeout(timer);}
}
function parseObservation(input:unknown):WebDavObservation{
  try{
    const raw=object(input,'WEBDAV_INVALID_SNAPSHOT'),source=parseSource(raw.source);
    if(raw.schemaVersion!=='webdav-observation/v1'||raw.scopeMode!=='direct-children'||raw.consistency!=='two-equal-property-observations'
      ||raw.contentVerification!=='not-read'||raw.permissionMapping!=='unverified'||raw.queueDispatched!==false||raw.checkpointAdvanced!==false
      ||raw.productionCapable!==false||!Array.isArray(raw.entries)||raw.entries.length>WEBDAV_LIMITS.entries)fail('WEBDAV_INVALID_SNAPSHOT');
    const seen=new Set<string>(),entries=raw.entries.map(value=>{
      const item=object(value,'WEBDAV_INVALID_SNAPSHOT'),id=href(item.href,source);
      if(id===source.collectionPath||seen.has(id)||item.kind!=='file'&&item.kind!=='collection'||(item.kind==='collection')!==id.endsWith('/'))fail('WEBDAV_INVALID_SNAPSHOT');seen.add(id);
      return item.kind==='collection'?{href:id,kind:'collection' as const}:fileEntry(id,item.etag,item.contentLength);
    }).sort((a,b)=>a.href<b.href?-1:a.href>b.href?1:0);
    const result=observation(source,entries);if(raw.digest!==result.digest)fail('WEBDAV_INVALID_SNAPSHOT');return result;
  }catch{return fail('WEBDAV_INVALID_SNAPSHOT');}
}

export const WEBDAV_DOCUMENT_LIMITS=Object.freeze({bytes:2*1024*1024,chunks:4096,timeoutMs:8000});
const BINARY_MEDIA_TYPES=Object.freeze({pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
function documentFormat(filename:string){
  if(/\.(?:txt|md|markdown)$/i.test(filename))return 'text' as const;
  if(/\.pdf$/i.test(filename))return 'pdf' as const;
  if(/\.docx$/i.test(filename))return 'docx' as const;
  return fail('WEBDAV_DOCUMENT_UNSUPPORTED');
}
/** Internal execution snapshot includes credentials; never serialize it into a receipt. */
export function captureWebDavFileSelection(input:WebDavConnectorConfig,observationInput:unknown,hrefs:readonly unknown[]){
  if(!Array.isArray(hrefs)||hrefs.length>WEBDAV_LIMITS.entries)fail('WEBDAV_INVALID_RESPONSE');
  const config=ownedConfig(input),observed=parseObservation(observationInput);
  if(canonicalJson(config.source)!==canonicalJson(observed.source))fail('WEBDAV_INVALID_SNAPSHOT');
  const byHref=new Map(observed.entries.map(entry=>[entry.href,entry])),seen=new Set<string>();
  const files=hrefs.map(value=>{
    const id=href(value,config.source),selected=byHref.get(id);
    if(!selected||selected.kind!=='file'||seen.has(id))fail('WEBDAV_INVALID_RESPONSE');seen.add(id);
    const entry=Object.freeze({...selected}),filename=decodeURIComponent(id.slice(id.lastIndexOf('/')+1));
    const format=documentFormat(filename);
    if(entry.contentLength>WEBDAV_DOCUMENT_LIMITS.bytes)fail('WEBDAV_LIMIT');
    return Object.freeze({entry,filename,format});
  });
  return {config,observation:observed,files:Object.freeze(files)};
}
/** One bounded conditional read of an already observed supported file. Credentials never enter the result. */
export async function readWebDavObservedFile(input:WebDavConnectorConfig,observationInput:unknown,hrefInput:unknown,
  options:{fetch?:typeof fetch;signal?:AbortSignal}={}){
  const caller=options.signal;if(caller?.aborted)fail('WEBDAV_CANCELLED');
  const selection=captureWebDavFileSelection(input,observationInput,[hrefInput]);
  const {source,username,password}=selection.config,observed=selection.observation,{entry,filename,format}=selection.files[0];
  const providerFetch=options.fetch??fetch,authorization='Basic '+Buffer.from(username+':'+password).toString('base64');
  const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),WEBDAV_DOCUMENT_LIMITS.timeoutMs);
  const signal=AbortSignal.any([timeout.signal,...(caller?[caller]:[])]),expires=performance.now()+WEBDAV_DOCUMENT_LIMITS.timeoutMs;
  let response:Response|undefined,reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  const check=()=>{if(caller?.aborted)fail('WEBDAV_CANCELLED');if(signal.aborted||performance.now()>=expires)fail('WEBDAV_TIMEOUT');};
  const cancel=()=>{try{if(reader&&response?.body?.locked)void reader.cancel().catch(()=>{});else void response?.body?.cancel().catch(()=>{});}catch{/* Never expose a transport-owned error or await an uncooperative cancellation. */}};
  signal.addEventListener('abort',cancel,{once:true});
  async function work(){try{
    check();
    try{response=await providerFetch(source.origin+entry.href,{method:'GET',headers:{'If-Match':entry.etag,Authorization:authorization,
      Accept:format==='text'?'text/plain, text/markdown':BINARY_MEDIA_TYPES[format],'Accept-Encoding':'identity'},redirect:'error',cache:'no-store',signal});}
    catch{check();return fail('WEBDAV_UNAVAILABLE');}
    check();
    if(response.status!==200)fail(response.status===404||response.status===412?'WEBDAV_DOCUMENT_CHANGED':response.status===401?'WEBDAV_UNAUTHORIZED'
      :response.status===403?'WEBDAV_FORBIDDEN':response.status===429?'WEBDAV_RATE_LIMITED':'WEBDAV_UNAVAILABLE');
    if(response.headers.get('etag')!==entry.etag)fail('WEBDAV_DOCUMENT_CHANGED');
    const contentType=response.headers.get('content-type')??'';
    const supportedType=format==='text'?/^text\/(?:plain|markdown)(?:\s*;\s*charset="?utf-8"?)?$/i.test(contentType):contentType.trim().toLowerCase()===BINARY_MEDIA_TYPES[format];
    if(!supportedType
      ||!['','identity'].includes(response.headers.get('content-encoding')??'')||!response.body)fail('WEBDAV_INVALID_RESPONSE');
    const length=response.headers.get('content-length');
    if(length!==null){if(!/^[0-9]+$/.test(length))fail('WEBDAV_INVALID_RESPONSE');if(Number(length)!==entry.contentLength)fail('WEBDAV_DOCUMENT_CHANGED');}
    reader=response.body.getReader();let size=0,drained=false;const chunks:Uint8Array[]=[];
    try{for(;;){const part=await reader.read();check();if(part.done){drained=true;break;}
      size+=part.value.byteLength;if(size>WEBDAV_DOCUMENT_LIMITS.bytes||chunks.length>=WEBDAV_DOCUMENT_LIMITS.chunks)fail('WEBDAV_LIMIT');
      if(size>entry.contentLength)fail('WEBDAV_DOCUMENT_CHANGED');chunks.push(part.value);
    }}finally{if(!drained)cancel();try{reader.releaseLock();}catch{/* The abort race may leave a pending noncooperative read. */}}
    if(size!==entry.contentLength)fail('WEBDAV_DOCUMENT_CHANGED');
    // Preserve binary source bytes. Format validity and archive safety remain the real T06 parser's job.
    const bytes=Buffer.concat(chunks);if(format==='text')new TextDecoder('utf-8',{fatal:true}).decode(bytes);check();
    const sourceByteHash='sha256:'+createHash('sha256').update(bytes).digest('hex');
    const result={bytes,filename,entry,sourceDigest:hash(source),observationDigest:observed.digest,sourceByteHash,
      sourceBindingDigest:hash(['webdav-document/v1',source,entry,sourceByteHash])};check();return result;
  }catch(error){cancel();throw error;}}
  try{return await abortable(work(),signal);}
  catch(error){
    // Capture the failure state before aborting for cleanup; cleanup is not a timeout fact.
    const cancelled=caller?.aborted,timedOut=signal.aborted||performance.now()>=expires;
    timeout.abort();cancel();if(cancelled)fail('WEBDAV_CANCELLED');if(timedOut)fail('WEBDAV_TIMEOUT');
    if(error instanceof WebDavConnectorError)throw error;return fail('WEBDAV_INVALID_RESPONSE');
  }
  finally{clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}
export function planWebDavSync(currentInput:unknown,previousInput?:unknown){
  const current=parseObservation(currentInput),previous=previousInput===undefined?undefined:parseObservation(previousInput);
  if(previous&&hash(previous.source)!==hash(current.source))fail('WEBDAV_INVALID_SNAPSHOT');
  const prior=new Map(previous?.entries.map(entry=>[entry.href,entry])??[]),added:Entry[]=[],changed:Array<{before:Entry;after:Entry}>=[],unchangedMetadata:string[]=[];
  for(const entry of current.entries){const before=prior.get(entry.href);prior.delete(entry.href);
    if(!before)added.push(entry);else if(canonicalJson(before)===canonicalJson(entry))unchangedMetadata.push(entry.href);else changed.push({before,after:entry});}
  return {schemaVersion:'webdav-sync-plan/v1',sourceDigest:hash(current.source),observationDigest:current.digest,baselineDigest:previous?.digest??null,
    added,changed,unchangedMetadata,noLongerVisible:[...prior.keys()].sort().map(href=>({href,reason:'not-visible-in-current-observation'})),
    contentVerification:'not-read',permissionMapping:'unverified',dispatchAllowed:false,checkpointAdvanced:false,productionCapable:false};
}
