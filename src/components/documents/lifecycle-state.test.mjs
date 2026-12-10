import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;
}}});
const {parseLifecycleState,parseLifecycleReceipt,parseLifecycleProof,listLifecycleOperations,beginLifecycleOperation,
  recordLifecycleReceipt,recordLifecycleRejection,getLifecycleOperation}=await import('./lifecycle-state.ts');
const {createScopedPublicationStorage}=await import('./publication-storage.ts');
const id='1fdfd827-b0da-4fd1-a99b-2f434e7f473b',other='2fdfd827-b0da-4fd1-a99b-2f434e7f473b';
const operation=(overrides={})=>({version:1,requestId:id,documentId:'doc-a',name:'a.txt',action:'enable',expectedRevision:'4',createdAt:'2026-11-30T00:00:00.000Z',...overrides});
const prefix=requestId=>'rag.document-lifecycle.v1:'+requestId;
const state=(overrides={})=>({success:true,state:{documentId:'doc-a',headRevision:'4',revoked:true,enabled:false,lifecycle:'active',reenableRequestId:null,reenableState:null,...overrides}});
const receipt=(overrides={})=>({requestId:id,documentId:'doc-a',action:'enable',expectedRevision:'4',revision:'5',state:'queued',enabled:false,cleanupState:null,physicalDeletionAuthorized:false,...overrides});
const envelope=value=>({success:true,status:value});
const unknown=()=>envelope({requestId:id,state:'unknown',physicalDeletionAuthorized:false});
const proof=(overrides={})=>({requestId:id,documentId:'doc-a',coverage:'index-resources',blockers:['active_roots'],resources:[{provider:'milvus',resourceId:'resource_1',resourceName:'collection_1',state:'retained',blockers:['pins'],activeRoots:1,retainedRoots:2,pins:3,unknownWriters:0}],physicalDeletionAuthorized:false,...overrides});

test('JSON arrays cannot masquerade as canonical lifecycle, receipt or provider enums and settle a pending intent',()=>{
 assert.throws(()=>parseLifecycleState(state({lifecycle:['active']}),'doc-a'));
 const storage=memoryStorage(),op=operation();beginLifecycleOperation(storage,op);
 assert.throws(()=>recordLifecycleReceipt(storage,op,receipt({state:['queued']})));
 assert.equal(getLifecycleOperation(storage,op).status,'unknown');
 assert.throws(()=>parseLifecycleReceipt(envelope(receipt({state:['published']})),op));
 const malformed=proof();malformed.resources[0].provider=['milvus'];assert.throws(()=>parseLifecycleProof(envelope(malformed),'doc-a',id));
});
function memoryStorage(){const entries=new Map();return {entries,get length(){return entries.size;},key:index=>[...entries.keys()][index]??null,getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,String(value)),removeItem:key=>entries.delete(key)};}

test('state parser binds the original document, revisions and active flags without mutable aliases',()=>{
  const input=state(),parsed=parseLifecycleState(input,'doc-a');assert.equal(parsed.headRevision,'4');assert.equal(Object.isFrozen(parsed),true);
  input.state.documentId='changed';assert.equal(parsed.documentId,'doc-a');
  for(const malformed of [null,{},state({documentId:'doc-b'}),state({headRevision:'04'}),state({enabled:true}),state({lifecycle:'deleted',enabled:true,revoked:false}),state({reenableRequestId:'bad'})])assert.throws(()=>parseLifecycleState(malformed,'doc-a'),/状态|文档/);
});

test('receipt parser permits GET unknown and validates immutable operation and legal action states',()=>{
  const op=operation();assert.equal(parseLifecycleReceipt(unknown(),op),null);
  assert.equal(parseLifecycleReceipt(envelope(receipt()),op).state,'queued');
  assert.equal(parseLifecycleReceipt(envelope(receipt({state:'published',enabled:false})),op).state,'published');
  const revoke=operation({action:'revoke'});assert.equal(parseLifecycleReceipt(envelope(receipt({action:'revoke',state:'revoked'})),revoke).state,'revoked');
  for(const value of [envelope(receipt({requestId:other})),envelope(receipt({documentId:'doc-b'})),envelope(receipt({expectedRevision:'3'})),envelope(receipt({revision:'4'})),envelope(receipt({enabled:true})),envelope(receipt({physicalDeletionAuthorized:true})),envelope(receipt({state:'revoked'})),{success:false,status:receipt()},envelope({...unknown().status,requestId:other})])assert.throws(()=>parseLifecycleReceipt(value,op),/回执|操作/);
});

test('cleanup proofs are bounded, identity-bound, deeply frozen and never physical deletion authority',()=>{
  const input=proof(),parsed=parseLifecycleProof(envelope(input),'doc-a',id);input.resources[0].pins=99;input.blockers.push('changed');
  assert.equal(parsed.resources[0].pins,3);assert.equal(parsed.blockers.length,1);assert.equal(Object.isFrozen(parsed.resources),true);assert.equal(Object.isFrozen(parsed.resources[0].blockers),true);
  assert.equal(parseLifecycleProof(unknown(),'doc-a',id),null);
  for(const malformed of [proof({requestId:other}),proof({documentId:'doc-b'}),proof({coverage:'all-data'}),proof({physicalDeletionAuthorized:true}),proof({blockers:['private unsafe text']}),proof({blockers:Array(65).fill('pins')}),proof({resources:[{...input.resources[0],pins:-1}]}),proof({resources:Array(4097).fill(input.resources[0])})])assert.throws(()=>parseLifecycleProof(envelope(malformed),'doc-a',id),/证明|清理/);
});

test('immutable intent survives reload; two explicit same-document UUIDs are both discoverable',()=>{
  const storage=memoryStorage(),a=operation(),b=operation({requestId:other});beginLifecycleOperation(storage,a);beginLifecycleOperation(storage,b);
  assert.equal(getLifecycleOperation(storage,a).status,'unknown');assert.deepEqual(listLifecycleOperations(storage).map(view=>view.operation.requestId).sort(),[id,other]);
  assert.throws(()=>beginLifecycleOperation(storage,a),/已有|重复/);assert.equal(storage.entries.size,2);
  assert.throws(()=>getLifecycleOperation(storage,{...a,name:'changed'}),/标识|记录|操作/);
});

test('GET accepted receipt persists pending, then terminal is monotone under stale queued reads',()=>{
  const storage=memoryStorage(),op=operation();beginLifecycleOperation(storage,op);
  const queued=parseLifecycleReceipt(envelope(receipt()),op);assert.equal(recordLifecycleReceipt(storage,op,queued).status,'pending');
  const terminal=parseLifecycleReceipt(envelope(receipt({state:'published',enabled:true})),op);const resolved=recordLifecycleReceipt(storage,op,terminal);assert.equal(resolved.status,'resolved');
  assert.equal(recordLifecycleReceipt(storage,op,queued).status,'resolved');assert.equal(getLifecycleOperation(storage,op).receipt.state,'published');
  assert.throws(()=>recordLifecycleRejection(storage,op,'PUBLICATION_REENABLE_CONFLICT'),/回执|结果|冲突|拒绝/);
});

test('historical terminal enabled and cleanup fields may change without overwriting first observation',()=>{
  const storage=memoryStorage(),op=operation();beginLifecycleOperation(storage,op);recordLifecycleReceipt(storage,op,receipt({state:'published',enabled:true}));
  const marker=storage.getItem(prefix(id)+':resolved');recordLifecycleReceipt(storage,op,receipt({state:'published',enabled:false}));assert.equal(storage.getItem(prefix(id)+':resolved'),marker);
  assert.throws(()=>recordLifecycleReceipt(storage,op,receipt({state:'failed'})),/终态|回执|冲突/);
  const revoke=operation({requestId:other,action:'revoke'});beginLifecycleOperation(storage,revoke);recordLifecycleReceipt(storage,revoke,receipt({requestId:other,action:'revoke',state:'revoked',cleanupState:'pending'}));
  recordLifecycleReceipt(storage,revoke,receipt({requestId:other,action:'revoke',state:'revoked',cleanupState:'blocked'}));assert.equal(getLifecycleOperation(storage,revoke).receipt.cleanupState,'pending');
});

test('rejected operations retain safe original error code and cannot be rewritten or marked accepted',()=>{
  const storage=memoryStorage(),op=operation();beginLifecycleOperation(storage,op);const view=recordLifecycleRejection(storage,op,'PUBLICATION_REENABLE_CONFLICT');assert.equal(view.status,'rejected');assert.equal(view.errorCode,'PUBLICATION_REENABLE_CONFLICT');
  assert.equal(recordLifecycleRejection(storage,op,'PUBLICATION_REENABLE_CONFLICT').status,'rejected');
  assert.throws(()=>recordLifecycleRejection(storage,op,'private unsafe detail'),/代码|拒绝/);
  assert.throws(()=>recordLifecycleReceipt(storage,op,receipt()),/拒绝|回执|冲突/);
});

test('corrupt, orphan, identity-mismatched and contradictory markers fail closed',()=>{
  for(const setup of [s=>s.setItem(prefix(id)+':intent','bad'),s=>s.setItem(prefix(id)+':accepted',JSON.stringify({operation:operation(),receipt:receipt()})),s=>{beginLifecycleOperation(s,operation());s.setItem(prefix(id)+':accepted',JSON.stringify({operation:operation({documentId:'other'}),receipt:receipt()}));},s=>{beginLifecycleOperation(s,operation());recordLifecycleReceipt(s,operation(),receipt());s.setItem(prefix(id)+':rejected',JSON.stringify({operation:operation(),errorCode:'PUBLICATION_REENABLE_CONFLICT'}));},s=>s.setItem(prefix(id)+':mystery','true')]){
    const storage=memoryStorage();setup(storage);assert.throws(()=>listLifecycleOperations(storage),/记录|日志|操作|标识|回执/);assert.throws(()=>beginLifecycleOperation(storage,operation()),/记录|日志|操作|标识|回执|已有/);
  }
});

test('discovery uses one key snapshot and never reads unrelated publication values',()=>{
  const raw=memoryStorage(),op=operation();beginLifecycleOperation(raw,op);raw.setItem('rag.document-publication.v2:private','secret');let snapshots=0;const reads=[];
  const storage={...raw,get length(){assert.fail('must prefer listKeys');},key(){assert.fail('must prefer listKeys');},listKeys(){snapshots++;return [...raw.entries.keys()];},getItem(key){reads.push(key);return raw.getItem(key);}};
  assert.equal(listLifecycleOperations(storage).length,1);assert.equal(snapshots,1);assert.equal(reads.some(key=>key.includes('publication.v2')),false);
});

test('bounded enumeration and operation count fail closed instead of truncating unknown writes',()=>{
  assert.throws(()=>listLifecycleOperations({length:4097,key(){assert.fail('oversize must not enumerate');}}),/限制|数量|记录/);
  assert.throws(()=>listLifecycleOperations({listKeys:()=>Array(4097).fill('unrelated')}),/限制|数量|记录/);
  const storage=memoryStorage();for(let i=0;i<201;i++){const requestId='00000000-0000-4000-8000-'+String(i+1).padStart(12,'0');storage.setItem(prefix(requestId)+':intent',JSON.stringify(operation({requestId})));}
  assert.throws(()=>listLifecycleOperations(storage),/限制|数量|记录/);
});

test('scoped journals isolate two users and two corpora and preserve append-only first observations',()=>{
  const raw=memoryStorage(),views=['alice','bob'].flatMap(principalId=>['a','b'].map(corpusId=>createScopedPublicationStorage(raw,{principalId,tenantId:'tenant',corpusId})));
  views.forEach((storage,index)=>beginLifecycleOperation(storage,operation({name:'private-'+index})));recordLifecycleReceipt(views[0],operation({name:'private-0'}),receipt());
  views.forEach((storage,index)=>{const [view]=listLifecycleOperations(storage);assert.equal(view.operation.name,'private-'+index);assert.equal(view.status,index===0?'pending':'unknown');});
});

test('storage failures retain safe operation context; invalid identities never write',()=>{
  let writes=0;const cause=Error('private storage detail');const blocked={length:0,key(){return null;},getItem(){throw cause;},setItem(){writes++;throw cause;}};
  assert.throws(()=>beginLifecycleOperation(blocked,operation()),error=>error.cause===cause&&!error.message.includes('private')&&/操作|记录/.test(error.message));
  for(const input of [operation({requestId:'bad'}),operation({documentId:' '}),operation({name:''}),operation({expectedRevision:'0'}),operation({createdAt:'bad'}),operation({action:'delete'})])assert.throws(()=>beginLifecycleOperation(blocked,input),/操作|标识/);
  assert.equal(writes,0);assert.doesNotThrow(()=>beginLifecycleOperation(memoryStorage(),operation({name:'a'.repeat(1024)})));
});
