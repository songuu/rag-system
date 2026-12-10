import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {createServer} from 'node:http';
import test from 'node:test';

registerHooks({resolve(specifier,context,next){
  try{return next(specifier,context);}catch(error){
    if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);
    throw error;
  }
}});
const {createLifecycleClient,LifecycleReadSupersededError}=await import('./lifecycle-client.ts');
const document={documentId:'doc/采购&流程',name:'采购流程.txt'};
const requestId='00000000-0000-4000-8000-000000000001',secondId='00000000-0000-4000-8000-000000000002';
const date='2026-11-30T00:00:00.000Z';
function memory(){const entries=new Map();return {entries,get length(){return entries.size;},key:index=>[...entries.keys()][index]??null,getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,String(value)),removeItem:key=>entries.delete(key)};}
function state(overrides={}){return {success:true,state:{documentId:document.documentId,headRevision:'2',revoked:false,enabled:true,lifecycle:'active',reenableRequestId:null,reenableState:null,...overrides}};}
function receipt(command,overrides={}){return {success:true,status:{requestId:command.requestId,documentId:command.documentId,action:command.action,expectedRevision:command.expectedRevision,revision:'3',state:command.action==='enable'?'published':'revoked',enabled:command.action==='enable',cleanupState:null,physicalDeletionAuthorized:false,...overrides}};}
const unknown=id=>({success:true,status:{requestId:id,state:'unknown',physicalDeletionAuthorized:false}});
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
function options(fetcher,storage=memory(),extra={}){return {fetcher,storage,uuid:()=>requestId,now:()=>date,...extra};}

test('construction is storage-lazy; state reads use the exact scoped transport and freeze mutable inputs',async()=>{
  let reads=0;const storage={get length(){reads++;throw Error('private');},getItem(){reads++;throw Error('private');}};
  let call;const pending=deferred(),input={...document};const client=createLifecycleClient(options(async(url,init)=>{call={url,init};return pending.promise;},storage));
  assert.equal(reads,0);const result=client.readState(input);input.documentId='changed';input.name='changed';pending.resolve(Response.json(state()));
  const snapshot=await result;assert.equal(snapshot.document.documentId,document.documentId);assert.equal(snapshot.document.name,document.name);
  assert.equal(call.url,'/rag-api/documents/lifecycle?'+new URLSearchParams({documentId:document.documentId}));assert.equal(call.init.cache,'no-store');assert.ok(call.init.signal instanceof AbortSignal);
  assert.ok(Object.isFrozen(snapshot)&&Object.isFrozen(snapshot.document)&&Object.isFrozen(snapshot.state));assert.equal(reads,0);
});

test('invalid documents, cleanup IDs and unsupported delete actions fail before any mutation',async()=>{
  let calls=0;const client=createLifecycleClient(options(async()=>{calls++;return Response.json(state());}));
  await assert.rejects(client.readState({...document,documentId:'bad\n'}));await assert.rejects(client.readProof(document,'bad'));
  const snapshot=await client.readState(document);await assert.rejects(client.mutate(snapshot,'delete'));assert.equal(calls,1);assert.equal(client.operations().length,0);
});

test('202 acknowledgement is ignored until the original GET receipt confirms revoke',async()=>{
  const calls=[];let command;
  const client=createLifecycleClient(options(async(url,init)=>{
    calls.push({url,init});if(init.method==='POST'){command=JSON.parse(init.body);return Response.json({success:true,receipt:{...command,state:'revoked'}},{status:202});}
    return Response.json(url.includes('requestId=')?receipt(command):state());
  }));
  const result=await client.mutate(await client.readState(document),'revoke');assert.equal(result.status,'resolved');assert.equal(result.receipt.state,'revoked');assert.equal(calls.length,3);
  assert.deepEqual(command,{documentId:document.documentId,requestId,action:'revoke',expectedRevision:'2'});
  assert.equal(calls[1].url,'/rag-api/documents/lifecycle');assert.equal(new Headers(calls[1].init.headers).get('content-type'),'application/json');
  assert.equal(calls[2].url,'/rag-api/documents/lifecycle?'+new URLSearchParams({documentId:document.documentId,requestId,action:'revoke'}));
});

test('enable accepted queued remains pending and blocks new writes until the original receipt is terminal',async()=>{
  let command,terminal=false,posts=0;
  const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){posts++;command=JSON.parse(init.body);return Response.json({success:true},{status:202});}
    return Response.json(url.includes('requestId=')?receipt(command,{state:terminal?'published':'queued',enabled:terminal}):state({enabled:false,revoked:true}));
  }));
  const result=await client.mutate(await client.readState(document),'enable');assert.equal(result.status,'pending');assert.equal(result.receipt.enabled,false);
  await assert.rejects(client.mutate(await client.readState(document),'enable'));assert.equal(posts,1);
  terminal=true;const reconciled=await client.reconcile(result.operation);assert.equal(reconciled.status,'resolved');assert.equal(reconciled.receipt.state,'published');assert.equal(posts,1);
});

test('a lost POST acknowledgement is reconciled through GET without resending the operation',async()=>{
  let command,posts=0;const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){posts++;command=JSON.parse(init.body);throw Error('private transport loss');}
    return Response.json(url.includes('requestId=')?receipt(command):state());
  }));
  const result=await client.mutate(await client.readState(document),'revoke');assert.equal(result.status,'resolved');assert.equal(posts,1);assert.equal(result.operation.requestId,requestId);
});

test('unknown write survives reload and only explicit original receipt reads occur',async()=>{
  const storage=memory();let posts=0,command;
  const fetcher=async(url,init)=>{if(init.method==='POST'){posts++;command=JSON.parse(init.body);return Response.json({success:false},{status:503});}return Response.json(url.includes('requestId=')?unknown(command.requestId):state());};
  const first=createLifecycleClient(options(fetcher,storage));const result=await first.mutate(await first.readState(document),'revoke');assert.equal(result.status,'unknown');
  const reloaded=createLifecycleClient(options(fetcher,storage));assert.equal(reloaded.operations()[0].status,'unknown');await reloaded.reconcile(reloaded.operations()[0].operation);
  await assert.rejects(reloaded.mutate(await reloaded.readState(document),'revoke'));assert.equal(posts,1);
});

test('a verified CAS rejection resolves only its own intent and requires a fresh state snapshot',async()=>{
  let posts=0;const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){posts++;return Response.json({success:false,physicalDeletionAuthorized:false,error:{code:'PUBLICATION_LIFECYCLE_CONFLICT',message:'private'}},{status:409});}
    return Response.json(url.includes('requestId=')?unknown(requestId):state());
  }));
  const snapshot=await client.readState(document),result=await client.mutate(snapshot,'revoke');assert.equal(result.status,'rejected');assert.equal(result.errorCode,'PUBLICATION_LIFECYCLE_CONFLICT');
  await assert.rejects(client.mutate(snapshot,'revoke'));assert.equal(posts,1);
});

test('state credentials observed during an in-flight write cannot be reused after that write completes',async()=>{
  let posts=0,ids=0;const wait=deferred();const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){posts++;return wait.promise;}
    return Response.json(url.includes('requestId=')?unknown(requestId):state());
  },memory(),{uuid:()=>++ids===1?requestId:secondId}));
  const pending=client.mutate(await client.readState(document),'revoke');const during=await client.readState(document);
  wait.resolve(Response.json({success:false,physicalDeletionAuthorized:false,error:{code:'PUBLICATION_LIFECYCLE_CONFLICT'}},{status:409}));
  assert.equal((await pending).status,'rejected');
  await assert.rejects(client.mutate(during,'revoke'),/读取当前文档状态/);assert.equal(posts,1);
});

test('HTML and unknown 4xx packets cannot prove rejection; GET authorization failures never settle an unknown write',async()=>{
  for(const kind of ['html','unknown-code','get403']){
    let posted=false;
    const client=createLifecycleClient(options(async(url,init)=>{
      if(init.method==='POST'){posted=true;return kind==='html'?new Response('<b>private</b>',{status:409}):Response.json({success:false,physicalDeletionAuthorized:false,error:{code:kind==='unknown-code'?'UNTRUSTED_CONFLICT':'PUBLICATION_LIFECYCLE_UNAVAILABLE'}},{status:kind==='get403'?503:409});}
      if(posted&&kind==='get403')return Response.json({success:false,error:{code:'RAG_CAPABILITY_FORBIDDEN'}},{status:403});
      return Response.json(url.includes('requestId=')?unknown(requestId):state());
    }));
    const result=await client.mutate(await client.readState(document),'revoke');assert.equal(result.status,'unknown');assert.equal(client.operations()[0].status,'unknown');
  }
});

test('a valid GET receipt takes precedence over a rejected-looking POST response',async()=>{
  let command;const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){command=JSON.parse(init.body);return Response.json({success:false,physicalDeletionAuthorized:false,error:{code:'PUBLICATION_LIFECYCLE_CONFLICT'}},{status:409});}
    return Response.json(url.includes('requestId=')?receipt(command):state());
  }));
  assert.equal((await client.mutate(await client.readState(document),'revoke')).status,'resolved');
});

test('same-client duplicate clicks send one POST, and forged, foreign and stale snapshots cannot write',async()=>{
  let posts=0,command;const wait=deferred(),fetcher=async(url,init)=>{
    if(init.method==='POST'){posts++;command=JSON.parse(init.body);return wait.promise;}
    return Response.json(url.includes('requestId=')?receipt(command):state());
  };
  const client=createLifecycleClient(options(fetcher)),other=createLifecycleClient(options(fetcher));const old=await client.readState(document),snapshot=await client.readState(document);
  await assert.rejects(client.mutate({...snapshot},'revoke'));await assert.rejects(other.mutate(snapshot,'revoke'));await assert.rejects(client.mutate(old,'revoke'));
  const pending=client.mutate(snapshot,'revoke');await assert.rejects(client.mutate(snapshot,'revoke'));assert.equal(posts,1);
  wait.resolve(Response.json({success:true},{status:202}));await pending;await assert.rejects(client.mutate(snapshot,'revoke'));assert.equal(posts,1);
});

test('starting a background state read retains the last completed credential; a mutation fences that older read',async()=>{
  let reads=0,command;const wait=deferred();const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){command=JSON.parse(init.body);return Response.json({success:true},{status:202});}
    if(url.includes('requestId='))return Response.json(receipt(command));
    if(++reads===2)return wait.promise;return Response.json(state());
  }));
  const visible=await client.readState(document),background=client.readState(document);assert.equal((await client.mutate(visible,'revoke')).status,'resolved');
  wait.resolve(Response.json(state()));await assert.rejects(background,LifecycleReadSupersededError);
});

test('a newer state read fences a noncooperative late response',async()=>{
  let count=0;const wait=deferred();const client=createLifecycleClient(options(async()=>++count===1?wait.promise:Response.json(state({headRevision:'4'}))));
  const old=client.readState(document),current=await client.readState(document);wait.resolve(Response.json(state()));await assert.rejects(old,LifecycleReadSupersededError);assert.equal(current.state.headRevision,'4');
});

test('a pre-aborted mutation creates no intent; abort after invocation keeps its original unknown intent',async()=>{
  const storage=memory(),controller=new AbortController();let posts=0;
  const client=createLifecycleClient(options(async(_url,init)=>{if(init.method==='POST'){posts++;return new Promise(()=>{});}return Response.json(state());},storage));
  const snapshot=await client.readState(document);controller.abort();await assert.rejects(client.mutate(snapshot,'revoke',controller.signal));assert.equal(posts,0);assert.equal(storage.entries.size,0);
  const active=new AbortController(),pending=client.mutate(snapshot,'revoke',active.signal);active.abort();assert.equal((await pending).status,'unknown');assert.equal(posts,1);assert.equal(client.operations()[0].status,'unknown');
});

test('state abort rejects a noncooperative transport and suppresses its late result',async()=>{
  const controller=new AbortController(),wait=deferred();const client=createLifecycleClient(options(()=>wait.promise));
  const read=client.readState(document,controller.signal);controller.abort();await assert.rejects(read,error=>error.name==='AbortError');wait.resolve(Response.json(state()));
});

test('storage failure before intent prevents POST; failed receipt persistence leaves the saved intent unknown',async()=>{
  const storage=memory();let posts=0,command,failIntent=true;const set=storage.setItem;
  storage.setItem=(key,value)=>{if(failIntent||key.includes(':resolved'))throw Error('private storage');set(key,value);};
  const client=createLifecycleClient(options(async(url,init)=>{if(init.method==='POST'){posts++;command=JSON.parse(init.body);return Response.json({success:true},{status:202});}return Response.json(url.includes('requestId=')?receipt(command):state());},storage));
  const snapshot=await client.readState(document);await assert.rejects(client.mutate(snapshot,'revoke'));assert.equal(posts,0);
  failIntent=false;const result=await client.mutate(snapshot,'revoke');assert.equal(result.status,'unknown');assert.equal(posts,1);assert.equal(client.operations()[0].status,'unknown');
});

test('state and receipt responses are bounded, reject invalid UTF-8, and abort stalled bodies',async()=>{
  for(const response of [new Response('x'.repeat(65537)),new Response('{}',{headers:{'content-length':'65537'}}),new Response(new Uint8Array([255])),new Response('not json')]){
    const client=createLifecycleClient(options(async()=>response));await assert.rejects(client.readState(document),error=>!error.message.includes('private'));
  }
  const controller=new AbortController();const client=createLifecycleClient(options(async()=>new Response(new ReadableStream({pull(){return new Promise(()=>{});}}))));
  const read=client.readState(document,controller.signal);controller.abort();await assert.rejects(read,error=>error.name==='AbortError');
  let posted=false;const receiptLimit=createLifecycleClient(options(async(_url,init)=>{
    if(init.method==='POST'){posted=true;return Response.json({success:true},{status:202});}
    return posted?new Response('x'.repeat(65537)):Response.json(state());
  }));
  assert.equal((await receiptLimit.mutate(await receiptLimit.readState(document),'revoke')).status,'unknown');
});

test('proof reads are identity-bound, readonly and limited to one MiB',async()=>{
  let url;const proof={requestId,documentId:document.documentId,coverage:'index-resources',blockers:['active_root'],resources:[],physicalDeletionAuthorized:false};
  const client=createLifecycleClient(options(async path=>{url=path;return Response.json({success:true,status:proof});}));
  assert.equal((await client.readProof(document,requestId)).physicalDeletionAuthorized,false);assert.equal(url,'/rag-api/documents/lifecycle?'+new URLSearchParams({documentId:document.documentId,cleanupRequestId:requestId}));
  const huge=createLifecycleClient(options(async()=>new Response('x'.repeat(1024*1024+1))));await assert.rejects(huge.readProof(document,requestId));
});

test('concurrent receipt reads cannot let an older pending result replace a terminal receipt',async()=>{
  let command,mode='unknown',reads=0;const wait=deferred();const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){command=JSON.parse(init.body);return Response.json({success:true},{status:202});}
    if(!url.includes('requestId='))return Response.json(state({enabled:false,revoked:true}));
    if(mode==='unknown')return Response.json(unknown(requestId));
    if(++reads===1)return wait.promise;return Response.json(receipt(command));
  }));
  const unknownView=await client.mutate(await client.readState(document),'enable');mode='concurrent';const old=client.reconcile(unknownView.operation),current=await client.reconcile(unknownView.operation);
  wait.resolve(Response.json(receipt(command,{state:'queued',enabled:false})));await assert.rejects(old,LifecycleReadSupersededError);assert.equal(current.status,'resolved');assert.equal(client.operations()[0].status,'resolved');
});

test('a resolved historical receipt never grants a new write without a fresh current-state read',async()=>{
  let command,count=0;const client=createLifecycleClient(options(async(url,init)=>{
    if(init.method==='POST'){command=JSON.parse(init.body);return Response.json({success:true},{status:202});}
    return Response.json(url.includes('requestId=')?receipt(command,{enabled:false}):state());
  },memory(),{uuid:()=>++count===1?requestId:secondId}));
  const snapshot=await client.readState(document),done=await client.mutate(snapshot,'revoke');await client.reconcile(done.operation);await assert.rejects(client.mutate(snapshot,'revoke'));
});

test('real loopback HTTP executes the lifecycle handler, enforces injected scope/role/CSRF and performs CAS without replay',async()=>{
  const {createPublicationLifecycleHttpHandler}=await import('../../lib/documents/publication-lifecycle-http.ts');
  const {RagSecurityError}=await import('../../lib/security/request-context.ts');
  let head='2',revoked=false,posts=0,commits=0,command;const records=new Map();let base;
  const handler=createPublicationLifecycleHttpHandler({env:{RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS:'true'},authorize:async request=>{
    const role=request.headers.get('x-fixture-role')??'member';
    if(request.headers.get('x-rag-corpus-id')!=='corpus-a')throw new RagSecurityError({code:'RAG_CORPUS_FORBIDDEN',status:404,message:'not available',requestId:'fixture'});
    if(request.method==='POST'&&(request.headers.get('origin')!==base||request.headers.get('x-rag-csrf-token')!=='fixture-csrf'))throw new RagSecurityError({code:'RAG_CSRF_FORBIDDEN',status:403,message:'csrf required',requestId:'fixture'});
    return {tenantId:'tenant',corpusId:'corpus-a',actorId:'fixture-member',role,accessMode:'oidc',requestId:'fixture'};
  },services:()=>({state:async()=>({...state().state,headRevision:head,revoked,enabled:!revoked}),receipt:async(_scope,id)=>records.get(id),proof:async()=>undefined,
    withdraw:async input=>{posts++;if(input.expectedRevision!==head)throw {code:'PUBLICATION_LIFECYCLE_CONFLICT'};commits++;command=input;head=String(Number(head)+1);revoked=true;
      records.set(input.requestId,receipt({...input,documentId:input.scope.documentId}).status);
      return {tenantId:'tenant',corpusId:'corpus-a',documentId:input.scope.documentId,requestId:input.requestId,action:input.action,expectedRevision:input.expectedRevision,withdrawalRevision:head,cleanupState:null,executable:false};},reenable:async()=>{throw Error('not used');}})});
  const server=createServer(async(incoming,outgoing)=>{try{const bytes=[];for await(const chunk of incoming)bytes.push(chunk);const result=await handler(new Request(base+incoming.url,{method:incoming.method,headers:incoming.headers,...(incoming.method==='GET'?{}:{body:Buffer.concat(bytes)})}));outgoing.writeHead(result.status,Object.fromEntries(result.headers));outgoing.end(Buffer.from(await result.arrayBuffer()));}catch{outgoing.writeHead(500);outgoing.end();}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));base='http://127.0.0.1:'+server.address().port;
  const fetcher=(role='member',csrf=true,corpus='corpus-a')=>(url,init)=>fetch(base+url,{...init,headers:{...Object.fromEntries(new Headers(init.headers)),'x-fixture-role':role,'x-rag-corpus-id':corpus,origin:base,...(csrf?{'x-rag-csrf-token':'fixture-csrf'}:{})}});
  try{
    const client=createLifecycleClient(options(fetcher())),snapshot=await client.readState(document);
    const staleClient=createLifecycleClient(options(fetcher(),memory(),{uuid:()=>secondId})),staleSnapshot=await staleClient.readState(document);
    const denied=createLifecycleClient(options(fetcher('member',false)));assert.equal((await denied.mutate(await denied.readState(document),'revoke')).status,'rejected');assert.equal(posts,0);
    const viewer=createLifecycleClient(options(fetcher('viewer')));await assert.rejects(viewer.readState(document));await assert.rejects(createLifecycleClient(options(fetcher('member',true,'corpus-b'))).readState(document));
    const done=await client.mutate(snapshot,'revoke');assert.equal(done.status,'resolved');assert.equal(posts,1);assert.equal(command.scope.corpusId,'corpus-a');
    await client.reconcile(done.operation);assert.equal(posts,1);
    const rejected=await staleClient.mutate(staleSnapshot,'revoke');assert.equal(rejected.status,'rejected');assert.equal(rejected.errorCode,'PUBLICATION_LIFECYCLE_CONFLICT');
    assert.equal(posts,2);assert.equal(commits,1);assert.equal(head,'3');
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
