import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {PostgresCorpusProviderDispatchStore,CorpusProviderDispatchError}=await import('./corpus-provider-dispatch-store.ts');
const p=await import('./corpus-provider-dispatch.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const {dispatchFixture}=await import('./test-fixtures/corpus-provider-dispatch-client-fixture.mjs');
const {createCorpusPhysicalRow}=await import('./corpus-physical-row.ts');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {createHash}=await import('node:crypto');
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
function fixture(){const plan=f.plan(),s=plan.shards.find(s=>s.chunkCount),context={scope:f.scope,requestId:f.requestId,fence:'1',shardId:s.shardId,provider:'milvus',plan},lease={...context,token:f.token,ownerToken:f.id(99)};
 const b={requestId:f.requestId,...f.scope,buildFence:'1',attemptId:plan.attemptId,shardId:s.shardId,provider:'milvus',operationId:s.milvus.operationId,physicalGeneration:s.physicalGeneration,planDigest:plan.planDigest,snapshotDigest:plan.snapshotDigest,indexFingerprint:plan.indexFingerprint,reservedName:s.milvus.reservedName,backendId:f.id(90),backendIdentity:'fixture-backend',resourceId:null};
 const operation={profile:'corpus-provider-operation/v1',...b,ownerMarker:p.corpusProviderOwnerMarker(b),publisherPinId:null,state:'open',expectedRowCount:s.chunkCount,acknowledgedRows:0,lastSequence:0,lastAcknowledgedSequence:0,lastPosition:null,observationCount:0,latestObservation:null,sealed:false,rootActivationAllowed:false,physicalDeletionAuthorized:false};
 return{plan,context,lease,operation,response:{profile:'corpus-provider-dispatch/v1',operation,step:null,issued:false}};}
test('open copies input before admission and checks fresh knowledge/model policy on every mutation admission',async()=>{
 const fxt=fixture(),calls=[],admissions=[];let policy=0;const client={async query(sql,values){calls.push({sql,values});return{rows:[{result:fxt.response}]};}};
 const input={...fxt.lease,scope:{...f.scope},backendId:f.id(90),backendIdentity:'fixture-backend'};
 const store=new PostgresCorpusProviderDispatchStore(client,{resolveKnowledge:async()=>{admissions.push(1);input.scope.tenantId='changed';return f.knowledge();},assertModelPolicy:()=>policy++});
 await store.open(input);assert.equal(admissions.length,1);assert.equal(policy,1);assert.equal(calls[0].values[1],f.scope.tenantId);assert.equal(calls[0].values[7],fxt.lease.ownerToken);assert.equal(calls[0].values[8],'open');
 assert.deepEqual(JSON.parse(calls[0].values[9]),{backendId:f.id(90),backendIdentity:'fixture-backend'});
});
test('historical read and observation do not resolve current model/config or require a lease secret',async()=>{
 const fxt=fixture();let resolves=0;const calls=[];const store=new PostgresCorpusProviderDispatchStore({async query(sql,values){calls.push({sql,values});return{rows:[{result:sql.includes('rag_read_corpus_')?{profile:'corpus-provider-dispatch-page/v1',operation:fxt.operation,steps:[],nextAfterSequence:null}:fxt.response}]};}},
 {resolveKnowledge:async()=>{resolves++;throw new Error('Unavailable model');},assertModelPolicy:()=>{throw new Error('Unavailable policy');}});
 await store.read(fxt.context);await store.observe({...fxt.context,sequence:1,commandDigest:f.sha('a'),resourceId:null,observation:'absent',observationDigest:f.sha('b')});
 assert.equal(resolves,0);assert.equal(calls[1].values[3],null);assert.equal(calls[1].values[7],null);assert.equal(calls[1].values[8],'observe');
});
test('malformed input and forbidden model policy cannot reach SQL, with both secrets removed from errors',async()=>{
 const fxt=fixture();let queries=0;const store=new PostgresCorpusProviderDispatchStore({async query(){queries++;throw new Error(fxt.lease.ownerToken);}}, {resolveKnowledge:async()=>f.knowledge(),assertModelPolicy:()=>{throw new Error(fxt.lease.token);}});
 await assert.rejects(store.open({...fxt.lease,backendId:f.id(90),backendIdentity:'fixture-backend'}),e=>e instanceof CorpusProviderDispatchError&&e.status===403&&!JSON.stringify(e).includes(fxt.lease.token));
 await assert.rejects(store.open({...fxt.lease,ownerToken:'bad',backendId:f.id(90),backendIdentity:'fixture-backend'}),e=>e.code==='CORPUS_DISPATCH_INVALID');assert.equal(queries,0);
});
test('lost mutation acknowledgement is closed UNKNOWN while failed historical reads are UNAVAILABLE',async()=>{
 const fxt=fixture(),store=new PostgresCorpusProviderDispatchStore({async query(){throw new Error('token='+fxt.lease.ownerToken);}}, {resolveKnowledge:async()=>f.knowledge(),assertModelPolicy:()=>{}});
 for(const [promise,code] of [[store.open({...fxt.lease,backendId:f.id(90),backendIdentity:'fixture-backend'}),'CORPUS_DISPATCH_UNKNOWN'],[store.read(fxt.context),'CORPUS_DISPATCH_UNAVAILABLE']])await assert.rejects(promise,e=>e.code===code&&e.cause===undefined&&!e.stack.includes(fxt.lease.ownerToken)&&!JSON.stringify(e).includes(fxt.lease.token));
});
test('near 1MiB command has its own budget while context and plan are copied separately before awaits',async()=>{
 const fx=dispatchFixture({count:15}),operation={...fx.operation,resourceId:'12345',publisherPinId:f.id(91),lastSequence:3,lastAcknowledgedSequence:2};
 const binding=p.corpusProviderBinding({...operation,lastSequence:2});
 const makeCommand=length=>p.createCorpusProviderCommand({binding,sequence:3,kind:'insert',rows:fx.rows.map(raw=>{
  const source=structuredClone(raw),descriptor=JSON.parse(source.payload.descriptorJson);source.payload.content='x'.repeat(length);descriptor.contentDigest=sha(source.payload.content);
  source.payload.descriptorJson=canonicalJson(descriptor);source.sourceDescriptorDigest=sha(source.payload.descriptorJson);
  // Reuse the existing constructor's logical identity through the physical factory.
  const vector=[0.5,...Array(767).fill(0)];
  source.logicalChunkId=createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['reviewed']},{documentId:source.member.documentId,generation:1,documentVersion:source.member.contentVersion,trustLevel:'reviewed',chunkIndex:source.payload.chunkIndex,content:source.payload.content,embedding:vector},768).id;
  return createCorpusPhysicalRow({plan:fx.plan,embedding:f.knowledge().config.embedding,shardId:fx.request.shardId,row:source});
 })},1040000);
 let lower=60000,upper=65000,command;
 while(lower<=upper){const middle=Math.floor((lower+upper)/2),candidate=makeCommand(middle),bytes=Buffer.byteLength(JSON.stringify(candidate));if(bytes<=1048400){command=candidate;lower=middle+1;}else upper=middle-1;}
 assert.ok(command);const input={scope:{...f.scope},requestId:f.requestId,fence:'1',shardId:fx.request.shardId,provider:'milvus',plan:structuredClone(fx.plan),token:f.token,ownerToken:f.id(99),command:structuredClone(command)};
 assert.ok(Buffer.byteLength(JSON.stringify(command))<=1048576);assert.ok(Buffer.byteLength(JSON.stringify(input))>1048576);
 const body=p.corpusProviderBeginBody(command),step={profile:'corpus-provider-step/v1',operationId:operation.operationId,...body,state:'started',resourceId:null,acknowledgementDigest:null};let sent;
 const store=new PostgresCorpusProviderDispatchStore({async query(sql,values){sent=values;return{rows:[{result:{profile:'corpus-provider-dispatch/v1',operation,step,issued:true}}]};}},
  {resolveKnowledge:async()=>{input.command.rows[0].content='caller changed';input.plan.planDigest=f.sha('e');input.token=f.id(81);input.ownerToken=f.id(82);return f.knowledge();},assertModelPolicy:()=>{}});
 const receipt=await store.begin(input);assert.equal(receipt.issued,true);assert.equal(sent[3],f.token);assert.equal(sent[7],f.id(99));assert.deepEqual(JSON.parse(sent[9]),body);
});
test('context projection never invokes root or nested command getters and rejects proxy inputs',async()=>{
 const fx=fixture();let getterCalls=0,sqlCalls=0;const store=new PostgresCorpusProviderDispatchStore({async query(){sqlCalls++;throw new Error('unexpected SQL');}}, {resolveKnowledge:async()=>f.knowledge(),assertModelPolicy:()=>{}});
 const accessor={...fx.lease};Object.defineProperty(accessor,'command',{enumerable:true,get(){getterCalls++;return {};}});
 const nested={...fx.lease,command:{get rows(){getterCalls++;return [];}}};
 for(const input of [accessor,nested,new Proxy({...fx.lease,command:{}},{get(){getterCalls++;return {};}})])await assert.rejects(store.begin(input),e=>e.code==='CORPUS_DISPATCH_INVALID');
 assert.equal(getterCalls,0);assert.equal(sqlCalls,0);
});
