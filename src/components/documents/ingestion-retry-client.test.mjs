import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {createIngestionTaskClient,IngestionTaskReadSupersededError}=await import('./ingestion-task-client.ts');
const parent={requestId:'1fdfd827-b0da-4fd1-a99b-2f434e7f473b',documentId:'upload:1fdfd827-b0da-4fd1-a99b-2f434e7f473b',name:'a.txt',createdAt:'2026-11-30T00:00:00.000Z',phase:'failed'};
const scope={mode:'oidc',principalId:'alice',tenantId:'tenant',corpusId:'corpus'};
const date='2026-12-01T00:01:02.003Z';
function storage(){const entries=new Map();return {entries,get length(){return entries.size;},key:i=>[...entries.keys()][i]??null,listKeys:()=>[...entries.keys()],getItem:k=>entries.get(k)??null,setItem:(k,v)=>entries.set(k,String(v)),removeItem:k=>entries.delete(k)};}
function lockManager(){const held=new Map(),names=[];return {names,async request(name,options,work){names.push(name);const previous=held.get(name)??Promise.resolve();let release;const end=new Promise(r=>release=r);held.set(name,end);await previous;try{options.signal.throwIfAborted();return await work();}finally{release();if(held.get(name)===end)held.delete(name);}}};}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};}
function fixture({shared=storage(),locks=lockManager()}={}){
 const f={storage:shared,locks,calls:[],posts:0,pair:null,visible:true,loseAck:false,reason:'AVAILABLE',child:null,post:undefined};
 f.eligibility=()=>({success:true,parentRequestId:parent.requestId,backendVerified:false,eligibility:{allowed:!f.child&&f.reason==='AVAILABLE',reason:f.child?'ALREADY_RETRIED':f.reason},...(f.child?{child:f.child}:{})});
 f.accepted=()=>({success:true,status:'accepted',...f.pair,rootRequestId:parent.requestId,depth:1,requestId:f.pair.retryRequestId,documentId:'upload:'+f.pair.retryRequestId,ingestionState:'queued',replayed:true,backendVerified:false});
 f.fetcher=async(url,init={})=>{
  f.calls.push({url,init});const query=new URL(url,'https://test.invalid').searchParams;
  if(init.method==='POST'){
   f.posts++;f.pair=JSON.parse(init.body);if(f.post)return f.post();
   f.child={retryRequestId:f.pair.retryRequestId,rootRequestId:parent.requestId,depth:1,ingestionState:'queued',createdAt:date};
   if(f.loseAck)throw Error('PRIVATE_SOCKET');return Response.json(f.accepted(),{status:202});
  }
  if(query.get('action')==='retry-eligibility')return Response.json(f.eligibility());
  if(query.get('action')==='retry')return f.visible&&f.child?Response.json(f.accepted()):Response.json({success:true,status:'not_observed',parentRequestId:query.get('parentRequestId'),retryRequestId:query.get('retryRequestId'),backendVerified:false});
  return Response.json({success:true,requestId:parent.requestId,status:{ingestionState:'failed',attemptState:'failed',currentlyActive:false,backendVerified:false,error:{code:'INGESTION_FAILED'}}});
 };
 f.client=()=>createIngestionTaskClient({fetcher:f.fetcher,storage:shared,recovery:{scope,locks}});
 return f;
}
test('issued failed eligibility creates one new canonical child while preserving parent and old cancellation keys',async()=>{
 const f=fixture(),c=f.client(),snapshot=await c.read(parent);assert.equal(snapshot.recovery.eligibility.allowed,true);
 const outcome=await c.recover(snapshot);assert.equal(outcome.outcome,'accepted');assert.equal(f.posts,1);assert.equal(outcome.child.createdAt,date);assert.equal(outcome.child.name,parent.name);assert.equal(parent.phase,'failed');
 assert.equal(c.recovery(parent).kind,'accepted');assert.equal(c.recovery(parent).blocked,false);assert.equal(c.cancellation(parent).kind,'none');
 assert.ok([...f.storage.entries.keys()].every(k=>k.startsWith('rag.ingestion-retry.v1:')));
 assert.deepEqual(JSON.parse(f.calls.find(x=>x.init.method==='POST').init.body),f.pair);
 assert.match(f.calls.find(x=>x.init.method!=='POST'&&new URL(x.url,'https://t').searchParams.get('action')==='retry').url,new RegExp(f.pair.retryRequestId));
});
test('two clients sharing storage and a Web Lock dispatch only one original pair',async()=>{
 const f=fixture(),a=f.client(),b=f.client(),[one,two]=await Promise.all([a.read(parent),b.read(parent)]);
 const outcomes=await Promise.all([a.recover(one),b.recover(two)]);assert.equal(f.posts,1);assert.ok(outcomes.every(x=>x.outcome==='accepted'));assert.deepEqual(outcomes[0].child,outcomes[1].child);
 assert.equal(new Set(f.locks.names).size,1);
});
test('unknown ACK plus not_observed stays fenced across reload and only original-pair GET can settle',async()=>{
 const f=fixture();f.loseAck=true;f.visible=false;const c=f.client();assert.equal((await c.recover(await c.read(parent))).outcome,'unknown');
 assert.equal(c.recovery(parent).blocked,true);const original={...f.pair};const reloaded=f.client();await reloaded.read(parent);assert.equal(f.posts,1);assert.equal(reloaded.recovery(parent).blocked,true);
 const pairReads=f.calls.filter(x=>x.init.method!=='POST'&&new URL(x.url,'https://t').searchParams.get('action')==='retry');assert.ok(pairReads.length>=2);
 for(const call of pairReads){const q=new URL(call.url,'https://t').searchParams;assert.equal(q.get('parentRequestId'),original.parentRequestId);assert.equal(q.get('retryRequestId'),original.retryRequestId);}
 f.visible=true;await reloaded.read(parent);assert.equal(reloaded.recovery(parent).kind,'accepted');assert.equal(f.posts,1);
});
test('unsupported lock is read-only and failed intent persistence never sends POST',async()=>{
 const unsupported=fixture({locks:null}),c=unsupported.client(),s=await c.read(parent);assert.equal(c.recovery(parent).supported,false);await assert.rejects(c.recover(s));assert.equal(unsupported.posts,0);
 const f=fixture(),client=f.client(),snapshot=await client.read(parent);f.storage.setItem=()=>{throw Error('PRIVATE_QUOTA');};await assert.rejects(client.recover(snapshot),e=>!e.message.includes('PRIVATE'));assert.equal(f.posts,0);
});
test('forged, foreign-client, stale and duplicate-click proofs cannot submit a new intent',async()=>{
 const f=fixture(),a=f.client(),b=f.client(),old=await a.read(parent),fresh=await a.read(parent);
 await assert.rejects(a.recover({...fresh}));await assert.rejects(b.recover(fresh));await assert.rejects(a.recover(old));assert.equal(f.posts,0);
 const held=deferred();f.post=()=>held.promise;const active=a.recover(fresh);await assert.rejects(a.recover(fresh));
 while(f.posts===0)await new Promise(r=>setImmediate(r));held.resolve(Response.json({success:false,status:'unknown'},{status:503}));assert.equal((await active).outcome,'unknown');assert.equal(f.posts,1);
});
test('known fixed rejection requires a newly issued observation before another manual attempt',async()=>{
 const f=fixture();f.post=()=>Response.json({success:false,error:{code:'INGESTION_RETRY_NOT_ELIGIBLE',message:'PRIVATE'}},{status:409});
 const c=f.client(),s=await c.read(parent);assert.equal((await c.recover(s)).outcome,'rejected');assert.equal(c.recovery(parent).blocked,false);await assert.rejects(c.recover(s));
 const other=await c.read(parent);assert.equal((await c.recover(other)).outcome,'rejected');assert.equal(f.posts,2);assert.equal([...f.storage.entries.keys()].filter(k=>k.endsWith(':intent')).length,2);
});
test('two previously issued tabs share one known-rejected attempt instead of automatically creating a second',async()=>{
 const f=fixture();f.post=()=>Response.json({success:false,error:{code:'INGESTION_RETRY_NOT_ELIGIBLE',message:'fixed'}},{status:409});
 const a=f.client(),b=f.client(),[one,two]=await Promise.all([a.read(parent),b.read(parent)]);
 const outcomes=await Promise.all([a.recover(one),b.recover(two)]);
 assert.deepEqual(outcomes.map(value=>value.outcome),['rejected','rejected']);assert.equal(f.posts,1);
 assert.equal([...f.storage.entries.keys()].filter(k=>k.endsWith(':intent')).length,1);
});
test('a GET begun before a rejection cannot authorize a new intent when it finishes afterward',async()=>{
 const f=fixture(),held=deferred(),entered=deferred(),original=f.fetcher;let holdStatus=false;
 f.post=()=>Response.json({success:false,error:{code:'INGESTION_RETRY_NOT_ELIGIBLE',message:'fixed'}},{status:409});
 f.fetcher=async(url,init)=>{
  if(holdStatus&&!new URL(url,'https://t').searchParams.has('action')){holdStatus=false;entered.resolve();return held.promise;}
  return original(url,init);
 };
 const a=f.client(),b=f.client(),first=await a.read(parent);holdStatus=true;const lateRead=b.read(parent);await entered.promise;
 assert.equal((await a.recover(first)).outcome,'rejected');
 held.resolve(Response.json({success:true,requestId:parent.requestId,status:{ingestionState:'failed',attemptState:'failed',currentlyActive:false,backendVerified:false}}));
 const stale=await lateRead;assert.equal(stale.recovery.eligibility.allowed,true);
 assert.equal((await b.recover(stale)).outcome,'rejected');assert.equal(f.posts,1);
 // An explicit observation that starts after the rejection may authorize a new manual attempt.
 assert.equal((await b.recover(await b.read(parent))).outcome,'rejected');assert.equal(f.posts,2);
});
test('abort after dispatch preserves unknown and late ACK cannot trigger reads or install child',async()=>{
 const f=fixture(),held=deferred();f.post=()=>held.promise;const c=f.client(),s=await c.read(parent),abort=new AbortController();const run=c.recover(s,abort.signal);
 while(f.posts===0)await new Promise(r=>setImmediate(r));const count=f.calls.length;abort.abort();assert.equal((await run).outcome,'unknown');held.resolve(Response.json({success:true},{status:202}));await new Promise(r=>setImmediate(r));
 assert.equal(f.calls.length,count);assert.equal(c.recovery(parent).blocked,true);assert.equal(c.recovery(parent).child,undefined);
});
test('a superseded failed observation cannot install late recovery eligibility',async()=>{
 const f=fixture(),held=deferred(),entered=deferred(),fetcher=f.fetcher;let elig=0;f.fetcher=async(url,init)=>{if(new URL(url,'https://t').searchParams.get('action')==='retry-eligibility'&&++elig===1){entered.resolve();return held.promise;}return fetcher(url,init);};
 const c=f.client(),old=c.read(parent);await entered.promise;const current=await c.read(parent);held.resolve(Response.json(f.eligibility()));await assert.rejects(old,IngestionTaskReadSupersededError);assert.equal(current.recovery.eligibility.allowed,true);
});
test('lock namespace includes account and corpus while role changes do not change its scope',async()=>{
 const f=fixture();const c=createIngestionTaskClient({fetcher:f.fetcher,storage:f.storage,recovery:{scope:{...scope,role:'owner'},locks:f.locks}});await c.recover(await c.read(parent));
 const g=fixture({locks:f.locks});const d=createIngestionTaskClient({fetcher:g.fetcher,storage:g.storage,recovery:{scope:{...scope,role:'member'},locks:f.locks}});await d.recover(await d.read(parent));assert.equal(f.locks.names[0],f.locks.names[1]);
 const h=fixture({locks:f.locks});const e=createIngestionTaskClient({fetcher:h.fetcher,storage:h.storage,recovery:{scope:{...scope,corpusId:'other'},locks:f.locks}});await e.recover(await e.read(parent));assert.notEqual(f.locks.names[0],f.locks.names[2]);
});
test('unknown or contradictory rejection envelopes cannot release the original intent',async()=>{
 const f=fixture();f.post=()=>Response.json({success:false,status:'unknown',error:{code:'INGESTION_RETRY_UNAVAILABLE',message:'PRIVATE'}},{status:503});
 const c=f.client();assert.equal((await c.recover(await c.read(parent))).outcome,'unknown');assert.equal(c.recovery(parent).blocked,true);assert.equal(f.posts,1);
});
test('accepted pair proof cannot settle using another child from eligibility metadata',async()=>{
 const f=fixture();f.post=()=>{f.child={retryRequestId:'4fdfd827-b0da-4fd1-a99b-2f434e7f473b',rootRequestId:parent.requestId,depth:1,ingestionState:'queued',createdAt:date};return Response.json(f.accepted(),{status:202});};
 const c=f.client();assert.equal((await c.recover(await c.read(parent))).outcome,'unknown');assert.equal(c.recovery(parent).child,undefined);assert.equal(c.recovery(parent).blocked,true);
});
test('corrupt retry storage blocks old cancel actions and does not send another recovery',async()=>{
 const f=fixture();f.loseAck=true;f.visible=false;const c=f.client();await c.recover(await c.read(parent));
 f.storage.entries.delete([...f.storage.entries.keys()].find(k=>k.endsWith(':current')));assert.equal(c.recovery(parent).kind,'corrupt');
 const before=f.posts;const snapshot=await c.read(parent);await assert.rejects(c.recover(snapshot));assert.equal(f.posts,before);
});
test('resolution storage failure keeps accepted server result recoverable through original pair after reload',async()=>{
 const f=fixture(),write=f.storage.setItem;f.storage.setItem=(k,v)=>{if(k.endsWith(':resolved'))throw Error('PRIVATE_QUOTA');write(k,v);};
 const c=f.client();assert.equal((await c.recover(await c.read(parent))).outcome,'unknown');const original={...f.pair};assert.equal(c.recovery(parent).retryRequestId,original.retryRequestId);
 f.storage.setItem=write;const reloaded=f.client();await reloaded.read(parent);assert.equal(reloaded.recovery(parent).kind,'accepted');assert.equal(reloaded.recovery(parent).child.createdAt,date);assert.equal(f.posts,1);
});
test('invalid eligibility and oversized payloads never authorize recover',async()=>{
 for(const reply of [()=>Response.json({success:true,parentRequestId:parent.requestId,backendVerified:false,eligibility:{allowed:true,reason:'NOT_FAILED'}}),()=>new Response('x'.repeat(32769))]){
  const f=fixture(),fetcher=f.fetcher;f.fetcher=async(url,init)=>new URL(url,'https://t').searchParams.get('action')==='retry-eligibility'?reply():fetcher(url,init);
  const c=f.client(),s=await c.read(parent);assert.equal(s.recovery,undefined);await assert.rejects(c.recover(s));assert.equal(f.posts,0);
 }
});
test('a stale queued observation cannot cancel a parent with an unresolved recovery intent',async()=>{
 const f=fixture();f.visible=false;f.loseAck=true;const initial=f.client();await initial.recover(await initial.read(parent));
 const original=f.fetcher;f.fetcher=async(url,init)=>{
  const q=new URL(url,'https://t').searchParams;if(!q.has('action'))return Response.json({success:true,requestId:parent.requestId,status:{ingestionState:'queued',queueState:'queued',attemptState:'queued',currentlyActive:false,backendVerified:false}});
  return original(url,init);
 };
 const c=f.client(),snapshot=await c.read(parent);assert.equal(snapshot.canCancel,true);await assert.rejects(c.cancel(snapshot),/恢复/);assert.equal(f.posts,1);assert.equal(c.cancellation(parent).kind,'none');
});
test('corrupt legacy cancellation intent blocks recovery even if the server advises AVAILABLE',async()=>{
 const f=fixture();f.storage.setItem('rag.ingestion-cancel.v1:'+parent.requestId+':intent','broken');const c=f.client(),snapshot=await c.read(parent);
 assert.equal(snapshot.recovery.eligibility.allowed,true);assert.equal(c.cancellation(parent).blocked,true);await assert.rejects(c.recover(snapshot),/取消/);assert.equal(f.posts,0);
});
test('pending publication capacity prevents intent allocation and POST without discarding any existing record',async()=>{
 const f=fixture();for(let n=1;n<=20;n++){const id=`5fdfd827-b0da-4fd1-a99b-${String(n).padStart(12,'0')}`;f.storage.setItem('rag.document-publication.v2:'+id,JSON.stringify({...parent,requestId:id,documentId:'upload:'+id,phase:'pending'}));}
 const c=f.client(),snapshot=await c.read(parent);await assert.rejects(c.recover(snapshot),/待确认/);assert.equal(f.posts,0);assert.equal([...f.storage.entries.keys()].filter(k=>k.startsWith('rag.ingestion-retry')).length,0);assert.equal(f.storage.entries.size,20);
});
test('account and corpus storage views keep the same parent UUID in separate journals and locks',async()=>{
 const {createScopedPublicationStorage}=await import('./publication-storage.ts');const raw=storage(),locks=lockManager(),states=[];
 for(const identity of [{principalId:'alice',tenantId:'tenant',corpusId:'corpus'},{principalId:'alice',tenantId:'tenant',corpusId:'other'},{principalId:'bob',tenantId:'tenant',corpusId:'corpus'}]){
  const selected=createScopedPublicationStorage(raw,identity),f=fixture({shared:selected,locks});const c=createIngestionTaskClient({fetcher:f.fetcher,storage:selected,recovery:{scope:{mode:'oidc',...identity},locks}});
  await c.recover(await c.read(parent));assert.equal(f.posts,1);states.push(c.recovery(parent).child.requestId);
 }
 assert.equal(new Set(states).size,3);assert.equal(new Set(locks.names).size,3);
});
test('recovery fences an earlier non-cooperative ordinary status read',async()=>{
 const f=fixture(),held=deferred(),entered=deferred(),original=f.fetcher;let status=0;
 f.fetcher=async(url,init)=>{if(!new URL(url,'https://t').searchParams.has('action')&&++status===1){entered.resolve();return held.promise;}return original(url,init);};
 const c=f.client(),old=c.read(parent);await entered.promise;const fresh=await c.read(parent);assert.equal((await c.recover(fresh)).outcome,'accepted');
 held.resolve(Response.json({success:true,requestId:parent.requestId,status:{ingestionState:'failed',attemptState:'failed',currentlyActive:false,backendVerified:false}}));await assert.rejects(old,IngestionTaskReadSupersededError);assert.equal(f.posts,1);
});
test('background pair reconciliation can confirm the immutable child before its POST ACK returns',async()=>{
 const f=fixture(),held=deferred();f.post=()=>{f.child={retryRequestId:f.pair.retryRequestId,rootRequestId:parent.requestId,depth:1,ingestionState:'queued',createdAt:date};return held.promise;};
 const c=f.client(),run=c.recover(await c.read(parent));while(f.posts===0)await new Promise(r=>setImmediate(r));
 const read=await c.read(parent);assert.equal(read.recovery.child.retryRequestId,f.pair.retryRequestId);assert.equal(c.recovery(parent).kind,'accepted');
 held.resolve(Response.json(f.accepted(),{status:202}));assert.equal((await run).outcome,'accepted');assert.equal(f.posts,1);
});
test('legacy tabs with separate memory journals stay read-only even when Web Locks are available',async()=>{
 const f=fixture(),locks=lockManager();
 for(let tab=0;tab<2;tab++){
  const c=createIngestionTaskClient({fetcher:f.fetcher,storage:storage(),recovery:{scope:{mode:'legacy',principalId:null,tenantId:null,corpusId:null},locks}});
  const snapshot=await c.read(parent);assert.equal(snapshot.recovery.eligibility.allowed,true);assert.equal(c.recovery(parent).supported,false);assert.equal(c.recovery(parent).reason,'IDENTITY_REQUIRED');
  await assert.rejects(c.recover(snapshot));
 }
 assert.equal(f.posts,0);assert.equal(locks.names.length,0);
});
test('read-only legacy context keeps a prior unresolved pair and never clears or resends it',async()=>{
 const f=fixture();f.visible=false;f.loseAck=true;const c=f.client();await c.recover(await c.read(parent));const original={...f.pair},before=[...f.storage.entries];
 const legacy=createIngestionTaskClient({fetcher:f.fetcher,storage:f.storage,recovery:{scope:{mode:'legacy',principalId:null,tenantId:null,corpusId:null},locks:f.locks}});
 await legacy.read(parent);assert.equal(legacy.recovery(parent).kind,'unknown');assert.equal(legacy.recovery(parent).blocked,true);assert.equal(legacy.recovery(parent).reason,'IDENTITY_REQUIRED');
 assert.deepEqual([...f.storage.entries],before);assert.equal(legacy.recovery(parent).retryRequestId,original.retryRequestId);assert.equal(f.posts,1);
});
test('recovery construction is SSR-safe and reads neither browser globals nor storage',async()=>{
 let accesses=0,network=0;const descriptor=Object.getOwnPropertyDescriptor(globalThis,'window');
 Object.defineProperty(globalThis,'window',{configurable:true,get(){accesses++;throw Error('PRIVATE_BROWSER');}});
 try{
  const never={get length(){accesses++;throw Error('PRIVATE_STORAGE');},getItem(){accesses++;throw Error('PRIVATE_STORAGE');},setItem(){accesses++;throw Error('PRIVATE_STORAGE');}};
  const c=createIngestionTaskClient({fetcher:async()=>{network++;throw Error('PRIVATE_NETWORK');},storage:never,recovery:{scope}});
  assert.equal(accesses,0);await assert.rejects(c.read({...parent,documentId:'invalid'}));assert.equal(accesses,0);assert.equal(network,0);
 }finally{if(descriptor)Object.defineProperty(globalThis,'window',descriptor);else delete globalThis.window;}
});
