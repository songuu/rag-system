import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {createConfluenceFixture} from '../../../scripts/plan-confluence-sync.mjs';
import {createWebDavFixture} from '../../../scripts/plan-webdav-sync.mjs';
import {createS3Fixture} from '../../../scripts/plan-s3-sync.mjs';
const {observeConfluenceSpace}=await import('./confluence-connector.ts');
const {observeWebDavCollection}=await import('./webdav-connector.ts');
const {observeS3Prefix,planS3Sync}=await import('./s3-connector.ts');
const {canonicalJson}=await import('../rag/eval/canonical-json.ts');
const {createConnectorDocumentIdentities}=await import('./connector-document-identity.ts');
const hash=value=>'sha256:'+createHash('sha256').update(canonicalJson(value)).digest('hex');
const fixtures=await Promise.all([[createConfluenceFixture,observeConfluenceSpace],[createWebDavFixture,observeWebDavCollection],[createS3Fixture,observeS3Prefix]].map(async([create,observe])=>{const f=create();return observe(f.config,{fetch:f.fetcher});}));
function change(input,work){const result=structuredClone(input);work(result);const {digest:ignored,...base}=result;void ignored;result.digest=hash(base);return result;}
const documents=observation=>observation.pages??observation.entries.filter(item=>['file','object'].includes(item.kind));

test('all three observed source types produce deterministic owned metadata-only identity manifests',()=>{
  for(const [index,observation] of fixtures.entries()){
    const result=createConnectorDocumentIdentities(observation);
    assert.equal(result.schemaVersion,'connector-document-identities/v1');assert.equal(result.documentCount,index===0?2:1);
    assert.equal(result.observationDigest,observation.digest);assert.equal(result.observedSourceDigest,hash(observation.source));
    assert.deepEqual(result,createConnectorDocumentIdentities(structuredClone(observation)));
    const {manifestDigest,...base}=result;assert.equal(manifestDigest,hash(base));assert.ok(Object.isFrozen(result.documents[0]));assert.ok(Object.isFrozen(result.scope));
    assert.equal(result.mappingStatus,'unbound');assert.equal(result.contentVerification,'not-read');assert.equal(result.permissionMapping,'unverified');
    for(const key of ['persistenceVerified','knowledgeRevisionVerified','dispatchAllowed','queueDispatched','checkpointAdvanced','productionCapable'])assert.equal(result[key],false);
    for(const row of result.documents){assert.match(row.logicalDocumentId,/^connector:[a-f0-9]{64}$/);assert.match(row.observedMetadataDigest,/^sha256:[a-f0-9]{64}$/);}
    const encoded=JSON.stringify(result);assert.ok(!encoded.includes('Synthetic'));assert.ok(!encoded.includes('fixture-reader'));assert.ok(!encoded.includes(observation.source.principalDigest));
  }
});

test('content, title, version and validators change metadata evidence while retaining logical identity',()=>{
  for(const observation of fixtures){
    const next=change(observation,value=>{const entry=documents(value)[0];if(value.pages){entry.title='Changed title';entry.version++;entry.bodyDigest='sha256:'+'c'.repeat(64);}else {entry.etag='"changed"';if(entry.kind==='object'){entry.size++;entry.lastModified='2026-11-24T00:00:00.000Z';}else entry.contentLength++;}});
    const before=createConnectorDocumentIdentities(observation),after=createConnectorDocumentIdentities(next);
    assert.equal(before.sourceIdentityDigest,after.sourceIdentityDigest);assert.equal(before.documents[0].logicalDocumentId,after.documents[0].logicalDocumentId);
    assert.notEqual(before.documents[0].observedMetadataDigest,after.documents[0].observedMetadataDigest);assert.notEqual(before.manifestDigest,after.manifestDigest);
  }
});

test('reader and principal rotation preserves identity but retains new source provenance and existing sync rejection',()=>{
  for(const observation of fixtures){
    const rotated=change(observation,value=>{value.source.readerId='reader-v2';value.source.principalDigest='sha256:'+'b'.repeat(64);});
    const before=createConnectorDocumentIdentities(observation),after=createConnectorDocumentIdentities(rotated);
    assert.deepEqual(before.documents,after.documents);assert.equal(before.sourceIdentityDigest,after.sourceIdentityDigest);assert.notEqual(before.observedSourceDigest,after.observedSourceDigest);
    assert.equal(after.permissionMapping,'unverified');assert.equal(after.dispatchAllowed,false);
    if(observation.schemaVersion==='s3-observation/v1')assert.throws(()=>planS3Sync(rotated,observation),e=>e.code==='S3_INVALID_SNAPSHOT');
  }
});

test('tenant, corpus, connector and remote namespace isolate otherwise identical document keys',()=>{
  for(const observation of fixtures){
    const before=createConnectorDocumentIdentities(observation);
    for(const work of [value=>{value.source.scope.tenantId='other-tenant';},value=>{value.source.scope.corpusId='other-corpus';},value=>{value.source.connectorId='other-connector';},value=>{
      if(value.pages)value.source.spaceId='124';else if(value.source.bucket)value.source.expectedBucketOwner='999999999999';else value.source.origin='https://other.example.test';
    }]){
      const after=createConnectorDocumentIdentities(change(observation,work));assert.notEqual(before.sourceIdentityDigest,after.sourceIdentityDigest);assert.notEqual(before.documents[0].logicalDocumentId,after.documents[0].logicalDocumentId);
    }
  }
});

test('S3 key bytes are opaque and distinct, without URL decoding, path folding or Unicode normalization',()=>{
  const observation=change(fixtures[2],value=>{const template=documents(value)[0];value.entries=['kb/%2F.txt','kb/+.txt','kb/ .txt','kb/é.txt','kb/é.txt','kb/..'].map(key=>({...template,key})).sort((a,b)=>a.key<b.key?-1:1);});
  const result=createConnectorDocumentIdentities(observation);assert.deepEqual(result.documents.map(row=>row.sourceKey),observation.entries.map(row=>row.key));assert.equal(new Set(result.documents.map(row=>row.logicalDocumentId)).size,6);
});

test('S3 owner, bucket/endpoint and prefix changes produce independent namespaces',()=>{
  const before=createConnectorDocumentIdentities(fixtures[2]);
  for(const work of [value=>{value.source.bucket='other-bucket';value.source.origin='https://other-bucket.s3.us-east-1.amazonaws.com';},value=>{value.source.region='eu-west-1';value.source.origin='https://fixture-bucket.s3.eu-west-1.amazonaws.com';},value=>{value.source.prefix='other/';for(const row of value.entries)row.key=row.key.replace(/^kb\//,'other/');}]){
    const after=createConnectorDocumentIdentities(change(fixtures[2],work));assert.notEqual(before.sourceIdentityDigest,after.sourceIdentityDigest);assert.notEqual(before.documents[0].logicalDocumentId,after.documents[0].logicalDocumentId);
  }
});

test('containers and zero-byte S3 root markers do not become document identities',()=>{
  const webdav=createConnectorDocumentIdentities(fixtures[1]);assert.deepEqual(webdav.ignoredContainers,['/kb/sub/']);
  const s3=createConnectorDocumentIdentities(change(fixtures[2],value=>{value.prefixMarker={...documents(value)[0],key:'kb/',size:0};}));
  assert.equal(s3.documentCount,1);assert.deepEqual(s3.ignoredContainers,['kb/sub/']);assert.equal(s3.ignoredRootMarker,'kb/');
  for(const observation of fixtures){const empty=change(observation,value=>{if(value.pages)value.pages=[];else value.entries=value.entries.filter(item=>!['file','object'].includes(item.kind));});assert.equal(createConnectorDocumentIdentities(empty).documentCount,0);}
});

test('tampered, duplicate, wrong-scope and preparation inputs fail closed with safe error codes',()=>{
  const bad=[null,{}, {schemaVersion:'s3-preparation/v1'},...fixtures.map(value=>({...value,digest:'PRIVATE_BAD'}))];
  for(const observation of fixtures){bad.push(change(observation,value=>{const rows=value.pages??value.entries;rows.push(structuredClone(rows[0]));}));bad.push(change(observation,value=>{value.source.scope.tenantId='';}));bad.push(change(observation,value=>{value.permissionMapping='verified';}));bad.push(change(observation,value=>{value.queueDispatched=true;}));}
  for(const value of bad)assert.throws(()=>createConnectorDocumentIdentities(value),e=>e.code==='CONNECTOR_IDENTITY_INVALID'&&!e.message.includes('PRIVATE'));
});

test('canonical admission rejects getters, proxies and oversized inputs without invoking caller code',()=>{
  let touches=0;const getter={get schemaVersion(){touches++;throw Error('PRIVATE');}},proxy=new Proxy({}, {get(){touches++;throw Error('PRIVATE');}});
  for(const value of [getter,proxy,{value:'x'.repeat(262145)}])assert.throws(()=>createConnectorDocumentIdentities(value),e=>e.code==='CONNECTOR_IDENTITY_INVALID');assert.equal(touches,0);
});

test('200 long observed keys remain deterministic within the canonical manifest budget',()=>{
  const observation=change(fixtures[2],value=>{const template=documents(value)[0];value.entries=Array.from({length:200},(_,i)=>({...template,key:'kb/'+String(i).padStart(3,'0')+'-'.repeat(490)+'.txt'}));});
  const result=createConnectorDocumentIdentities(observation);assert.equal(result.documentCount,200);assert.equal(new Set(result.documents.map(row=>row.logicalDocumentId)).size,200);assert.ok(Buffer.byteLength(canonicalJson(result))<262144);
});
