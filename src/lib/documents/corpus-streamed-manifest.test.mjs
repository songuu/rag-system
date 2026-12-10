import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const p=await import('./corpus-streamed-manifest.ts');
const physical=await import('./corpus-physical-row.ts');
const {createPublicationChunk}=await import('./milvus-publication-generation.ts');
const {corpusBuildShardId,compareCorpusBuildDocumentIds}=await import('./corpus-build-protocol.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
function fixture(count=2){const members=f.members();members[0].chunkCount=count;return {members,plan:f.plan({},members),embedding:{...f.knowledge().config.embedding},shardId:members[0].shardId};}
function wire(input,member,index){
  const embedding=Array(768).fill(0),content='chunk '+index,bytes=Buffer.alloc(768*4);
  const logicalChunkId=createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['external']},
    {documentId:member.documentId,generation:Number(member.documentGeneration),documentVersion:member.contentVersion,chunkIndex:index,trustLevel:'external',content,embedding},768).id;
  const body={profile:'corpus-physical-row/v1',...f.scope,shardId:member.shardId,physicalGeneration:input.plan.shards[member.shardId].physicalGeneration,
    indexFingerprint:input.plan.indexFingerprint,embeddingRevision:input.embedding.revision,embeddingDimension:768,
    documentId:member.documentId,documentGeneration:member.documentGeneration,contentVersion:member.contentVersion,chunkIndex:index,logicalChunkId,
    sourceManifestDigest:member.manifestDigest,sourceDescriptorDigest:f.sha('e'),canonicalMetadataDigest:member.canonicalMetadataDigest,
    trustLevel:'external',content,embeddingBase64:bytes.toString('base64'),source:null,page:null,startOffset:null,endOffset:null,
    filterMetadata:{filename:'a.pdf',file_type:'pdf',uploaded_at:'2026-11-11T00:00:00.000Z',page_number:null,custom:{}}};
  return {...body,rowDigest:physical.computeCorpusPhysicalRowDigest(body)};
}
function rehash(row){const body={...row};delete body.rowDigest;return {...body,rowDigest:physical.computeCorpusPhysicalRowDigest(body)};}
function addAll(stream,input){for(const member of input.members.filter(m=>m.shardId===input.shardId).sort((a,b)=>compareCorpusBuildDocumentIds(a.documentId,b.documentId)))for(let i=0;i<member.chunkCount;i++)stream.append(wire(input,member,i));}
test('streamed manifest commits complete canonical rows with a compact data-only receipt',()=>{
  const x=fixture(),stream=p.createCorpusStreamedManifest(x);addAll(stream,x);const result=stream.finish();
  assert.equal(result.profile,'corpus-streamed-manifest/v1');assert.equal(result.rowCount,2);assert.equal(result.expectedRowCount,2);assert.equal(result.documentCount,1);
  assert.match(result.manifestDigest,/^sha256:[a-f0-9]{64}$/);assert.equal(result.providerDispatchAllowed,false);assert.equal(result.physicalDeletionAuthorized,false);
  assert.equal(result.planDigest,x.plan.planDigest);assert.equal(result.buildFence,'1');assert.equal(result.embedding.revision,x.embedding.revision);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<4096);assert.ok(Object.isFrozen(result));assert.ok(!('rows'in result));
  const again=p.createCorpusStreamedManifest(x);addAll(again,x);assert.deepEqual(again.finish(),result);
  assert.throws(()=>stream.append(wire(x,x.members[0],0)));assert.throws(()=>stream.finish());
});
test('streaming digest has an independently framed header and one compact descriptor per row',()=>{
  const x=fixture(1),row=wire(x,x.members[0],0),stream=p.createCorpusStreamedManifest(x),digest=createHash('sha256');
  const fields=['corpus-streamed-manifest/v1',x.plan.requestId,x.plan.tenantId,x.plan.corpusId,x.plan.buildFence,x.plan.attemptId,
    x.plan.planDigest,x.plan.snapshotDigest,x.plan.indexFingerprint,String(x.shardId),x.plan.shards[x.shardId].physicalGeneration,
    x.embedding.provider,x.embedding.model,x.embedding.revision,'768',x.embedding.indexSchema,'1','1'];
  fields.push(row.documentId,row.documentGeneration,String(row.chunkIndex),row.logicalChunkId,row.sourceDescriptorDigest,row.rowDigest);
  for(const value of fields){const bytes=Buffer.from(value),length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);digest.update(length).update(bytes);}
  stream.append(row);assert.equal(stream.finish().manifestDigest,'sha256:'+digest.digest('hex'));
});
test('incomplete, repeated, gapped or unordered rows poison the entire stream',()=>{
  const x=fixture(3);
  for(const append of [s=>s.append(wire(x,x.members[0],1)),s=>{s.append(wire(x,x.members[0],0));s.append(wire(x,x.members[0],0));},
    s=>{s.append(wire(x,x.members[0],0));s.append(wire(x,x.members[0],2));}]){
    const stream=p.createCorpusStreamedManifest(x);assert.throws(()=>append(stream));assert.throws(()=>stream.append(wire(x,x.members[0],0)));assert.throws(()=>stream.finish());
  }
  const incomplete=p.createCorpusStreamedManifest(x);incomplete.append(wire(x,x.members[0],0));assert.throws(()=>incomplete.finish());assert.throws(()=>incomplete.append(wire(x,x.members[0],1)));
});
test('a valid row digest cannot cross frozen source, shard, generation, embedding or scope bindings',()=>{
  const x=fixture(1),row=wire(x,x.members[0],0);
  for(const patch of [{physicalGeneration:f.id(90)},{sourceManifestDigest:f.sha('f')},{canonicalMetadataDigest:f.sha('f')},
    {embeddingRevision:f.sha('f')},{indexFingerprint:f.sha('f')},{tenantId:'other'}]){
    const stream=p.createCorpusStreamedManifest(x);assert.throws(()=>stream.append(rehash({...row,...patch})));assert.throws(()=>stream.finish());
  }
  const shifted={...x.members[0],documentGeneration:'2'},stream=p.createCorpusStreamedManifest(x);
  assert.throws(()=>stream.append(wire(x,shifted,0)));
});
test('full frozen member digests and embedding layout are verified before streaming starts',()=>{
  const x=fixture();
  for(const patch of [{members:[{...x.members[0],headRevision:'99'}]},{members:[]},{embedding:{...x.embedding,revision:f.sha('f')}},
    {plan:{...x.plan,planDigest:f.sha('f')}},{shardId:8}])assert.throws(()=>p.createCorpusStreamedManifest({...x,...patch}));
  const foreign={...x.members[0],documentId:'foreign',shardId:corpusBuildShardId('foreign')};
  assert.throws(()=>p.createCorpusStreamedManifest({...x,members:[...x.members,foreign]}));
});
test('empty shard streams have an exact zero-row receipt and reject rows',()=>{
  const x=fixture(),shardId=x.plan.shards.findIndex(s=>s.documentCount===0),stream=p.createCorpusStreamedManifest({...x,shardId});
  const receipt=stream.finish();assert.equal(receipt.rowCount,0);assert.equal(receipt.physicalGeneration,null);assert.equal(receipt.encodedRowBytes,'0');
  const invalid=p.createCorpusStreamedManifest({...x,shardId});assert.throws(()=>invalid.append(wire(x,x.members[0],0)));
});
test('UTF8 document ordering and per-member continuity are exact across boundaries',()=>{
  const x=fixture(2),other={...x.members[0]};
  for(let n=0;;n++){const id='中文-'+n;if(corpusBuildShardId(id)===x.shardId){other.documentId=id;break;}}
  x.members.push(other);x.members.sort((a,b)=>compareCorpusBuildDocumentIds(a.documentId,b.documentId));x.plan=f.plan({},x.members);
  const stream=p.createCorpusStreamedManifest(x);addAll(stream,x);assert.equal(stream.finish().rowCount,4);
  const bad=p.createCorpusStreamedManifest(x);bad.append(wire(x,x.members[0],0));assert.throws(()=>bad.append(wire(x,x.members[1],0)));
});
test('maximum shard processes 13500 rows one at a time and retains only compact manifest state',()=>{
  const x=fixture(1000),base=x.members[0];x.members=[];
  for(let n=0;x.members.length<14;n++){const documentId='large-'+String(n).padStart(5,'0');if(corpusBuildShardId(documentId)===x.shardId)x.members.push({...base,documentId,chunkCount:x.members.length===13?500:1000});}
  x.members.sort((a,b)=>compareCorpusBuildDocumentIds(a.documentId,b.documentId));x.plan=f.plan({},x.members);
  const stream=p.createCorpusStreamedManifest(x);addAll(stream,x);const receipt=stream.finish();
  assert.equal(receipt.rowCount,13500);assert.equal(receipt.documentCount,14);assert.ok(BigInt(receipt.descriptorBytes)<BigInt(p.CORPUS_STREAMED_MANIFEST_LIMITS.descriptorBytes));
  assert.ok(BigInt(receipt.encodedRowBytes)>BigInt(50*1024*1024));assert.deepEqual(Object.keys(stream).sort(),['append','finish']);
});
