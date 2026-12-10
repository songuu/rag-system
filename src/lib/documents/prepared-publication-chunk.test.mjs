import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {preparePublicationAsset,validatePublicationAsset}=await import('./publication-asset-store.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const p=await import('./prepared-publication-chunk.ts');
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
function fixture(){
  const asset=preparePublicationAsset({tenantId:'tenant-a',corpusId:'corpus-a',documentId:'doc',sourceBytes:Buffer.from('raw'),sourceIdentityBytes:Buffer.from('identity'),
    originalName:'a.pdf',contentType:'application/pdf',sourceKind:'pdf',embedding:{model:'m',revision:'r',dimension:2,indexSchema:'s'},
    splitter:{name:'recursive',revision:'v1',chunkSize:100,chunkOverlap:5},
    chunks:[{chunkIndex:0,content:'文本\nchunk',trustLevel:'external',source:'a.pdf',page:3,startOffset:0,endOffset:8,metadata:{private_note:'opaque'},embedding:[0.25,-0.5]}]});
  const payload=JSON.parse(asset.chunksJson)[0];return {asset,payload,chunkIndex:0,dimension:2,sourceDescriptorDigest:JSON.parse(asset.manifestJson).chunks[0].descriptorDigest};
}
function changedDescriptor(change){const x=fixture(),d=JSON.parse(x.payload.descriptorJson);change(d);x.payload.descriptorJson=canonicalJson(d);x.sourceDescriptorDigest=sha(x.payload.descriptorJson);return x;}
test('single prepared chunk decoder preserves exact payload and returns detached frozen values',()=>{
  const x=fixture(),decoded=p.decodePreparedPublicationChunk(x);
  assert.equal(decoded.content,x.payload.content);assert.deepEqual(decoded.vector,[0.25,-0.5]);
  assert.equal(decoded.descriptor.source,'a.pdf');assert.deepEqual(decoded.metadata,{private_note:'opaque'});
  x.payload.content='changed';assert.equal(decoded.content,'文本\nchunk');assert.ok(Object.isFrozen(decoded));assert.ok(Object.isFrozen(decoded.metadata));assert.ok(Object.isFrozen(decoded.vector));
  assert.deepEqual(validatePublicationAsset({...x.asset},x.asset),{tenantId:'tenant-a',corpusId:'corpus-a',documentId:'doc'});
});
test('decoder rejects closed envelope, mismatched index, digest and canonical text',()=>{
  for(const mutate of [x=>x.payload.extra=true,x=>x.payload.chunkIndex=1,x=>x.chunkIndex=1,x=>x.sourceDescriptorDigest=sha('other'),
    x=>x.payload.content='other',x=>x.payload.metadataJson='{}',x=>x.payload.descriptorJson=' '+x.payload.descriptorJson,
    x=>x.payload.metadataJson='[]',x=>x.payload.embeddingBase64+='=',x=>x.dimension=3]){
    const x=fixture();mutate(x);assert.throws(()=>p.decodePreparedPublicationChunk(x));
  }
});
test('descriptor shape and business fields remain checked with recomputed source hashes',()=>{
  for(const change of [d=>d.trustLevel='untrusted',d=>d.source='',d=>d.source='a\u0000b',d=>d.source='中'.repeat(2700),
    d=>d.page=-1,d=>d.page='3',d=>d.startOffset=9,d=>delete d.endOffset,d=>d.extra=1,d=>delete d.source,d=>d.contentDigest='bad']){
    assert.throws(()=>p.decodePreparedPublicationChunk(changedDescriptor(change)));
  }
  const x=changedDescriptor(d=>{d.source=null;d.page=null;delete d.startOffset;delete d.endOffset;});assert.equal(p.decodePreparedPublicationChunk(x).descriptor.source,null);
});
test('Float32 finite values, Unicode, accessors and per-item byte budget are enforced before decoding',()=>{
  const x=fixture(),bytes=Buffer.alloc(8);bytes.writeFloatLE(Infinity,0);bytes.writeFloatLE(0,4);x.payload.embeddingBase64=bytes.toString('base64');
  const descriptor=JSON.parse(x.payload.descriptorJson);descriptor.embeddingDigest=sha(bytes);x.payload.descriptorJson=canonicalJson(descriptor);x.sourceDescriptorDigest=sha(x.payload.descriptorJson);
  assert.throws(()=>p.decodePreparedPublicationChunk(x));
  for(const mutate of [v=>v.payload.content='\ud800',v=>v.payload.content='a'.repeat(65001),v=>v.payload.metadataJson=' '.repeat(256*1024)]){
    const value=fixture();mutate(value);assert.throws(()=>p.decodePreparedPublicationChunk(value));
  }
  const getter=fixture();Object.defineProperty(getter.payload,'content',{enumerable:true,get(){throw new Error('getter executed');}});
  assert.throws(()=>p.decodePreparedPublicationChunk(getter));
});
test('full asset validation delegates strengthened descriptor checks',()=>{
  const x=changedDescriptor(d=>d.trustLevel='illegal'),manifest=JSON.parse(x.asset.manifestJson);manifest.chunks[0].descriptorDigest=x.sourceDescriptorDigest;
  x.asset.manifestJson=canonicalJson(manifest);x.asset.manifestDigest=sha(x.asset.manifestJson);x.asset.chunksJson=JSON.stringify([x.payload]);
  assert.throws(()=>validatePublicationAsset(x.asset,x.asset));
});
