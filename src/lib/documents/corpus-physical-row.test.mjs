import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-physical-row.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const {corpusBuildShardId}=await import('./corpus-build-protocol.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
function fixture(){
  const member=f.members()[0],plan=f.plan(),embedding={...f.knowledge().config.embedding},bytes=Buffer.alloc(768*4);
  bytes.writeFloatLE(0.25,0);const content='商用文本\nrow',metadataJson=canonicalJson({private_note:'NEVER_INDEX'});
  const descriptorJson=canonicalJson({chunkIndex:0,trustLevel:'external',source:'a.pdf',page:2,startOffset:0,endOffset:10,
    contentDigest:sha(content),embeddingDigest:sha(bytes),metadataDigest:sha(metadataJson)});
  const payload={chunkIndex:0,content,embeddingBase64:bytes.toString('base64'),metadataJson,descriptorJson};
  const logicalChunkId=createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['external']},
    {documentId:member.documentId,generation:1,documentVersion:member.contentVersion,trustLevel:'external',chunkIndex:0,content,embedding:[0.25,...Array(767).fill(0)]},768).id;
  return {plan,embedding,shardId:member.shardId,row:{member,source:{originalName:'a.pdf',sourceKind:'pdf',documentMetadata:{department:'research'}},
    sourceCreatedAt:'2026-11-11T05:00:00.123456Z',payload,sourceDescriptorDigest:sha(descriptorJson),logicalChunkId},metadataFields:[{name:'department',type:'string',required:false}]};
}
function boundFixture(x=fixture()){
  return {binding:{scope:{tenantId:x.plan.tenantId,corpusId:x.plan.corpusId},shardId:x.shardId,
    physicalGeneration:x.plan.shards[x.shardId].physicalGeneration,indexFingerprint:x.plan.indexFingerprint,embedding:x.embedding},
    row:x.row,metadataFields:x.metadataFields};
}
function updatePayload(x,mutate){
  const descriptor=JSON.parse(x.row.payload.descriptorJson);mutate(x.row.payload,descriptor);
  // Retain canonical key order while allowing hostile numeric/Unicode wire
  // values to reach the factory rather than fail in the test's encoder.
  x.row.payload.descriptorJson=JSON.stringify(descriptor);x.row.sourceDescriptorDigest=sha(x.row.payload.descriptorJson);
}
const rehash=row=>{const body={...row};delete body.rowDigest;return {...body,rowDigest:p.computeCorpusPhysicalRowDigest(body)};};

test('one parse canonicalizes the unchanged vector payload once while retaining the public digest',t=>{
  const input=structuredClone(p.createCorpusPhysicalRow(fixture())),stringify=JSON.stringify;let vectorEncodings=0;
  t.mock.method(JSON,'stringify',function(value,...args){
    if(value===input.embeddingBase64)vectorEncodings++;
    return Reflect.apply(stringify,JSON,[value,...args]);
  });
  const parsed=p.parseCorpusPhysicalRow(input);
  assert.deepEqual(parsed,input);assert.notEqual(parsed,input);
  // Re-encoding the same 4KiB value during digest construction multiplies
  // bounded feed/command work across every retained resource and replay.
  assert.equal(vectorEncodings,1);
  const {rowDigest,...body}=parsed;assert.equal(p.computeCorpusPhysicalRowDigest(body),rowDigest);
});

test('parser reuses only its own deeply frozen rows when no metadata schema is supplied',()=>{
  const input=p.createCorpusPhysicalRow(fixture()),row=p.parseCorpusPhysicalRow(structuredClone(input));
  assert.notEqual(row,input);
  for(let i=0;i<20;i++)assert.equal(p.parseCorpusPhysicalRow(row),row);
  for(const item of [row,row.filterMetadata,row.filterMetadata.custom])assert.equal(Object.isFrozen(item),true);
  assert.throws(()=>row.filterMetadata.custom.department='changed',TypeError);
  const clone=structuredClone(row),parsed=p.parseCorpusPhysicalRow(clone);
  assert.notEqual(parsed,clone);assert.deepEqual(parsed,row);
  clone.filterMetadata.custom.department='changed';
  assert.equal(parsed.filterMetadata.custom.department,'research');
  assert.throws(()=>p.parseCorpusPhysicalRow(clone));
});

test('reused rows still revalidate every explicitly supplied metadata schema',()=>{
  const row=p.parseCorpusPhysicalRow(p.createCorpusPhysicalRow(fixture()));
  assert.equal(p.parseCorpusPhysicalRow(row),row);
  const schema=[{name:'department',type:'string',required:false}];
  assert.deepEqual(p.parseCorpusPhysicalRow(row,schema),row);
  schema[0].type='number';assert.throws(()=>p.parseCorpusPhysicalRow(row,schema));
  assert.throws(()=>p.parseCorpusPhysicalRow(row,[]));
  assert.throws(()=>p.parseCorpusPhysicalRow(row,[{name:'required',type:'string',required:true}]));
  assert.equal(p.parseCorpusPhysicalRow(row),row);
});

test('frozen copies and proxies cannot claim an already validated row identity',()=>{
  const row=p.parseCorpusPhysicalRow(p.createCorpusPhysicalRow(fixture()));let calls=0;
  const proxy=new Proxy(row,{get(){calls++;throw new Error('must not execute');},ownKeys(){calls++;throw new Error('must not execute');}});
  assert.throws(()=>p.parseCorpusPhysicalRow(proxy));
  const getter={...row};Object.defineProperty(getter,'content',{enumerable:true,get(){calls++;return row.content;}});
  assert.throws(()=>p.parseCorpusPhysicalRow(Object.freeze(getter)));
  for(const patch of [{content:'tampered'},{embeddingBase64:'invalid'},{rowDigest:sha('fake')},{extra:true}])
    assert.throws(()=>p.parseCorpusPhysicalRow(Object.freeze({...row,...patch})));
  assert.equal(calls,0);
});
test('physical row preserves old citation identity and uses a separate physical generation',()=>{
  const x=fixture(),row=p.createCorpusPhysicalRow(x);
  assert.equal(row.profile,'corpus-physical-row/v1');assert.equal(row.logicalChunkId,x.row.logicalChunkId);
  assert.equal(row.documentGeneration,'1');assert.equal(row.physicalGeneration,x.plan.shards[x.shardId].physicalGeneration);
  assert.deepEqual(p.parseCorpusPhysicalRow(row,x.metadataFields),row);assert.equal(Object.isFrozen(row.filterMetadata.custom),true);
  assert.equal(row.filterMetadata.uploaded_at,'2026-11-11T05:00:00.123Z');
  assert.equal(row.sourceManifestDigest,x.row.member.manifestDigest);assert.equal(row.canonicalMetadataDigest,x.row.member.canonicalMetadataDigest);
  assert.doesNotMatch(JSON.stringify(row),/NEVER_INDEX|private_note|metadataJson/);
  x.row.source.documentMetadata.department='changed';assert.equal(row.filterMetadata.custom.department,'research');
});
test('row digest binds all physical payload fields and generations independently of old source digests',()=>{
  const x=fixture(),row=p.createCorpusPhysicalRow(x);assert.notEqual(row.rowDigest,x.row.sourceDescriptorDigest);
  for(const [key,value] of Object.entries(row)){if(key==='rowDigest')continue;const altered={...row,[key]:typeof value==='string'?value+'x':typeof value==='number'?value+1:{...value,extra:1}};assert.throws(()=>p.parseCorpusPhysicalRow(altered));}
  const other=fixture();other.plan.shards[other.shardId].physicalGeneration=f.id(90);
  for(const provider of ['milvus','elasticsearch'])other.plan.shards[other.shardId][provider].reservedName='rag_corpus_'+f.id(90).replaceAll('-','');
  other.plan=f.rehash(other.plan);const physical=p.createCorpusPhysicalRow(other);
  assert.equal(physical.logicalChunkId,row.logicalChunkId);assert.notEqual(physical.rowDigest,row.rowDigest);
});
test('closed schemas, source bounds, metadata schema and canonical times fail even when rehashed',()=>{
  const x=fixture(),row=p.createCorpusPhysicalRow(x);
  for(const patch of [{profile:'old/v1'},{tenantId:'other scope'},{physicalGeneration:'11111111-1111-1111-8111-111111111111'},
    {documentGeneration:'01'},{chunkIndex:-1},{page:-1},{startOffset:11},{embeddingDimension:2},{embeddingBase64:'bad'},
    {source:'a\u0000b'},{filterMetadata:{...row.filterMetadata,uploaded_at:'2026-02-30T00:00:00.000Z'}},
    {filterMetadata:{...row.filterMetadata,page_number:9}},{filterMetadata:{...row.filterMetadata,private:1}}]){
    assert.throws(()=>p.parseCorpusPhysicalRow(rehash({...row,...patch}),x.metadataFields),JSON.stringify(patch));
  }
  assert.throws(()=>p.parseCorpusPhysicalRow({...row,token:f.token}));
  for(const patch of [{originalName:''},{originalName:'中'.repeat(171)},{sourceKind:'a'.repeat(65)},
    {documentMetadata:{unknown:'x'}},{documentMetadata:{department:42}},{extra:true}])assert.throws(()=>p.parseCorpusPreparedSource({...x.row.source,...patch},x.metadataFields));
  assert.throws(()=>p.parseCorpusPhysicalRow(row,[]));
});
test('unsafe bigint generation never rounds into a different logical citation identity',()=>{
  const x=fixture();x.row.member.documentGeneration='9007199254740993';x.plan=f.plan({},[x.row.member]);
  assert.throws(()=>p.createCorpusPhysicalRow(x));
  const row=p.createCorpusPhysicalRow(fixture());assert.throws(()=>p.parseCorpusPhysicalRow(rehash({...row,documentGeneration:'9007199254740993'})));
});
test('legacy citation constructor keeps its UTF8 document identifier boundary',()=>{
  const x=fixture(),documentId='中'.repeat(90);
  x.row.member.documentId=documentId;x.row.member.shardId=corpusBuildShardId(documentId);x.shardId=x.row.member.shardId;x.plan=f.plan({},[x.row.member]);
  // This identifier fits the foundation character budget but cannot have been
  // published through the existing logical-ID constructor's 256-byte contract.
  assert.throws(()=>p.createCorpusPhysicalRow(x),/Invalid corpus physical row protocol/);
});
test('factory rejects mismatched plan, shard, payload and old logical ID rather than blessing input',()=>{
  for(const mutate of [x=>x.shardId=(x.shardId+1)%8,x=>x.row.member.shardId=(x.shardId+1)%8,
    x=>x.row.logicalChunkId='pub:'+'f'.repeat(64),x=>x.row.payload.content='tampered',x=>x.plan.planDigest=f.sha('f'),
    x=>x.embedding.revision=f.sha('f'),x=>x.row.sourceCreatedAt='2026-02-30T00:00:00Z']){
    const x=fixture();mutate(x);assert.throws(()=>p.createCorpusPhysicalRow(x));
  }
});
test('single row handles maximum UTF8 content without accumulating opaque chunk metadata',()=>{
  const x=fixture(),content='中'.repeat(21666),descriptor=JSON.parse(x.row.payload.descriptorJson);
  x.row.payload.content=content;descriptor.contentDigest=sha(content);x.row.payload.descriptorJson=canonicalJson(descriptor);
  x.row.sourceDescriptorDigest=sha(x.row.payload.descriptorJson);
  x.row.logicalChunkId=createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['external']},
    {documentId:x.row.member.documentId,generation:1,documentVersion:x.row.member.contentVersion,trustLevel:'external',chunkIndex:0,content,embedding:[0.25,...Array(767).fill(0)]},768).id;
  const row=p.createCorpusPhysicalRow(x);assert.ok(Buffer.byteLength(JSON.stringify(row))<p.CORPUS_PHYSICAL_ROW_LIMITS.rowBytes);
  assert.equal(row.content,content);
});
test('data-only binding factory matches the complete-plan factory byte for byte',()=>{
  const x=fixture(),bound=boundFixture(x),expected=p.createCorpusPhysicalRow(x);
  const actual=p.createCorpusPhysicalRowFromBinding(bound);
  assert.equal(JSON.stringify(actual),JSON.stringify(expected));assert.deepEqual(actual,expected);
  assert.equal(Object.isFrozen(actual),true);assert.equal(Object.isFrozen(actual.filterMetadata.custom),true);
  assert.deepEqual(Object.keys(actual),Object.keys(expected));
  bound.binding.scope.tenantId='changed';bound.binding.embedding.model='changed';bound.row.source.documentMetadata.department='changed';
  assert.equal(actual.tenantId,x.plan.tenantId);assert.equal(actual.filterMetadata.custom.department,'research');
  const withoutSchema=boundFixture();delete withoutSchema.metadataFields;
  assert.deepEqual(p.createCorpusPhysicalRowFromBinding(withoutSchema),expected);
});
test('reused root physical generation reproduces the old row despite newer mutable member headers',()=>{
  const original=fixture(),expected=p.createCorpusPhysicalRow(original),next=fixture();
  next.row.member.headRevision='9';next.row.member.assetRevision='99';next.plan=f.plan({},[next.row.member]);
  const proposedGeneration=f.id(90),shard=next.plan.shards[next.shardId];shard.physicalGeneration=proposedGeneration;
  for(const provider of ['milvus','elasticsearch'])shard[provider].reservedName='rag_corpus_'+proposedGeneration.replaceAll('-','');
  next.plan=f.rehash(next.plan);
  const bound=boundFixture(next);bound.binding.physicalGeneration=expected.physicalGeneration;
  assert.notEqual(next.plan.memberDigest,original.plan.memberDigest);
  assert.equal(next.plan.shards[next.shardId].inputDigest,original.plan.shards[original.shardId].inputDigest);
  assert.equal(JSON.stringify(p.createCorpusPhysicalRowFromBinding(bound)),JSON.stringify(expected));
  assert.notEqual(p.createCorpusPhysicalRow(next).rowDigest,expected.rowDigest);
});
test('binding is a closed data contract with strict scope, UUIDv4, shard and embedding formats',()=>{
  for(const mutate of [x=>x.binding.extra=true,x=>delete x.binding.indexFingerprint,x=>x.binding.scope.extra=true,
    x=>x.binding.scope.tenantId='bad scope',x=>x.binding.scope.corpusId='x'.repeat(129),x=>x.binding.scope.tenantId='\ud800',
    x=>x.binding.scope={tenantId:f.scope.tenantId},x=>x.binding.shardId=-1,x=>x.binding.shardId=8,x=>x.binding.shardId=0.5,
    x=>x.binding.shardId=Number.MAX_SAFE_INTEGER+1,x=>x.binding.shardId=(x.binding.shardId+1)%8,
    x=>x.binding.physicalGeneration='00000000-0000-1000-8000-000000000001',x=>x.binding.physicalGeneration=f.id(90).toUpperCase(),
    x=>x.binding.physicalGeneration=null,x=>x.binding.indexFingerprint='sha256:'+'A'.repeat(64),
    x=>x.binding.embedding.extra=true,x=>x.binding.embedding.provider='unknown',x=>x.binding.embedding.model='中'.repeat(86),
    x=>x.binding.embedding.revision='bad',x=>x.binding.embedding.dimension=767,x=>x.binding.embedding.indexSchema='other/v1',
    x=>x.row.extra=true,x=>x.extra=true]){
    const x=boundFixture();mutate(x);assert.throws(()=>p.createCorpusPhysicalRowFromBinding(x),/Invalid corpus physical row protocol/);
  }
});
test('binding factory rejects accessors, hidden fields, symbols, proxies and toJSON without executing them',()=>{
  let calls=0;
  for(const mutate of [x=>Object.defineProperty(x,'binding',{enumerable:true,get(){calls++;return {};}}),
    x=>Object.defineProperty(x.binding,'physicalGeneration',{enumerable:true,get(){calls++;return f.id(90);}}),
    x=>Object.defineProperty(x.binding.scope,'tenantId',{enumerable:true,get(){calls++;return f.scope.tenantId;}}),
    x=>Object.defineProperty(x.binding.embedding,'model',{enumerable:true,get(){calls++;return 'model';}}),
    x=>Object.defineProperty(x.binding,'hidden',{value:true}),x=>x.binding[Symbol('extra')]=true,
    x=>x.binding.toJSON=()=>{calls++;return {};},x=>x.binding=new Proxy(x.binding,{ownKeys(){calls++;return [];}}),
    x=>x.binding.scope=new Proxy(x.binding.scope,{ownKeys(){calls++;return [];}}),
    x=>x.row.payload=new Proxy(x.row.payload,{ownKeys(){calls++;return [];}}),
    x=>Object.setPrototypeOf(x.binding,{extra:true})]){
    const x=boundFixture();mutate(x);assert.throws(()=>p.createCorpusPhysicalRowFromBinding(x),/Invalid corpus physical row protocol/);
  }
  assert.equal(calls,0);
});
test('binding factory preserves descriptor, F32, logical ID, safe integer and UTF8 rejection boundaries',()=>{
  for(const mutate of [x=>x.row.sourceDescriptorDigest=f.sha('f'),x=>x.row.logicalChunkId='pub:'+'f'.repeat(64),
    x=>x.row.member.documentGeneration='9007199254740992',x=>x.row.member.documentGeneration='01',
    x=>x.row.sourceCreatedAt='2026-02-30T00:00:00Z',x=>x.row.source.originalName='\ud800',
    x=>x.row.payload.content='tampered',x=>x.row.payload.embeddingBase64+='=',
    x=>updatePayload(x,(_payload,descriptor)=>descriptor.page=Number.MAX_SAFE_INTEGER+1),
    x=>updatePayload(x,(_payload,descriptor)=>descriptor.source='\ud800'),
    x=>updatePayload(x,(payload,descriptor)=>{const bytes=Buffer.from(payload.embeddingBase64,'base64');bytes.writeFloatLE(Infinity,0);payload.embeddingBase64=bytes.toString('base64');descriptor.embeddingDigest=sha(bytes);}),
    x=>updatePayload(x,(payload,descriptor)=>{payload.metadataJson=canonicalJson({changed:true});descriptor.metadataDigest=f.sha('f');})]){
    const x=boundFixture();mutate(x);assert.throws(()=>p.createCorpusPhysicalRowFromBinding(x),/Invalid corpus physical row protocol/);
  }
  const x=boundFixture(),documentId='中'.repeat(90);x.row.member.documentId=documentId;
  x.row.member.shardId=corpusBuildShardId(documentId);x.binding.shardId=x.row.member.shardId;
  assert.throws(()=>p.createCorpusPhysicalRowFromBinding(x),/Invalid corpus physical row protocol/);
});
test('binding factory accepts supported integer and UTF8 boundaries without rounding',()=>{
  const x=boundFixture();x.row.member.documentGeneration=String(Number.MAX_SAFE_INTEGER);
  x.row.source.originalName='中'.repeat(170)+'ab';
  updatePayload(x,(_payload,descriptor)=>{descriptor.page=Number.MAX_SAFE_INTEGER;descriptor.startOffset=Number.MAX_SAFE_INTEGER-1;descriptor.endOffset=Number.MAX_SAFE_INTEGER;});
  x.row.logicalChunkId=createPublicationChunk({...x.binding.scope,enforceIsolation:true,allowedTrustLevels:['external']},
    {documentId:x.row.member.documentId,generation:Number.MAX_SAFE_INTEGER,documentVersion:x.row.member.contentVersion,
      trustLevel:'external',chunkIndex:0,content:x.row.payload.content,embedding:[0.25,...Array(767).fill(0)]},768).id;
  const actual=p.createCorpusPhysicalRowFromBinding(x);
  assert.equal(actual.documentGeneration,String(Number.MAX_SAFE_INTEGER));assert.equal(actual.page,Number.MAX_SAFE_INTEGER);
  assert.equal(actual.startOffset,Number.MAX_SAFE_INTEGER-1);assert.equal(actual.endOffset,Number.MAX_SAFE_INTEGER);
  assert.equal(Buffer.byteLength(actual.filterMetadata.filename),512);
});
test('legacy factory keeps plan, embedding layout and nonempty shard gates with caller overrides present',()=>{
  const x=fixture(),expected=p.createCorpusPhysicalRow(x),override=boundFixture();override.binding.physicalGeneration=f.id(90);
  assert.deepEqual(p.createCorpusPhysicalRow({...x,...override,plan:x.plan,embedding:x.embedding,shardId:x.shardId}),expected);
  for(const mutate of [x=>x.plan.planDigest=f.sha('f'),x=>x.embedding.revision=f.sha('f'),
    x=>{x.shardId=x.plan.shards.findIndex(shard=>!shard.documentCount);x.row.member.shardId=x.shardId;}]){
    const x=fixture();mutate(x);
    assert.throws(()=>p.createCorpusPhysicalRow({...x,binding:override.binding,physicalGeneration:f.id(90)}),/Invalid corpus physical row protocol/);
  }
});
test('binding factory keeps aggregate source-row size separate from bounded payload and row fields',()=>{
  const x=fixture();updatePayload(x,(payload,descriptor)=>{
    payload.metadataJson=canonicalJson({private_note:'x'.repeat(257000)});descriptor.metadataDigest=sha(payload.metadataJson);
  });
  const encoded=canonicalJson(x.row.payload);assert.ok(Buffer.byteLength(encoded)<=256*1024);
  assert.ok(Buffer.byteLength(JSON.stringify(x.row))>256*1024);
  const actual=p.createCorpusPhysicalRowFromBinding(boundFixture(x));
  assert.equal(JSON.stringify(actual),JSON.stringify(p.createCorpusPhysicalRow(x)));
  assert.doesNotMatch(JSON.stringify(actual),/private_note/);
  updatePayload(x,(payload,descriptor)=>{payload.metadataJson=canonicalJson({private_note:'x'.repeat(258000)});descriptor.metadataDigest=sha(payload.metadataJson);});
  assert.ok(Buffer.byteLength(JSON.stringify(x.row.payload))>256*1024);
  assert.throws(()=>p.createCorpusPhysicalRowFromBinding(boundFixture(x)),/Invalid corpus physical row protocol/);
});
