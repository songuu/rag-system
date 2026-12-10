import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error.code==='ERR_MODULE_NOT_FOUND'&&specifier.startsWith('.')&&!specifier.endsWith('.ts'))return next(specifier+'.ts',context);throw error;}}});
const p=await import('./corpus-backup-protocol.ts');
const {corpusBuildFrameHash:frame}=await import('./corpus-build-protocol.ts');
const {createCorpusBackupReceipt,corpusBackupFixturePair:pair,corpusBackupFixtureId:id,corpusBackupFixtureHash:hash}=await import('./test-fixtures/corpus-backup-fixture.mjs');
const copy=value=>structuredClone(value);
const cmp=(left,right)=>left<right?-1:left>right?1:0;
const order=(left,right)=>cmp(left.provider,right.provider)||cmp(left.backendId,right.backendId)||cmp(left.resourceId,right.resourceId);

function fixture({maximum=false}={}){
 const receipt=createCorpusBackupReceipt({layout:maximum?'maximum':'nine-pairs'});
 return {receipt,binding:{pinId:receipt.pinId,tenantId:receipt.tenantId,corpusId:receipt.corpusId}};
}
function rejects(mutate){
 const {receipt,binding}=fixture();mutate(receipt);receipt.inventoryDigest=p.computeCorpusBackupInventoryDigest(receipt);
 assert.throws(()=>p.parseCorpusBackupPinReceipt(receipt,binding),/backup.*inventory/i);
}
function rebind(resource,mutate){const binding=JSON.parse(resource.bindingJson);mutate(binding);resource.bindingJson=JSON.stringify(binding);}

test('two roots sharing seven shards retain exactly nine provider pairs and freeze the issued inventory',()=>{
 const {receipt,binding}=fixture(),parsed=p.parseCorpusBackupPinReceipt(receipt,binding);
 assert.equal(parsed.roots.length,2);assert.equal(parsed.roots.reduce((count,root)=>count+root.resourceReferenceIds.length,0),32);
 assert.equal(parsed.resources.length,18);assert.equal(new Set(parsed.resources.map(resource=>resource.resourceReferenceId)).size,18);
 assert.equal(parsed.roots[0].state,'retained');assert.equal(parsed.resources[0].resourceEpoch,'3');
 assert.equal(Object.isFrozen(parsed),true);assert.equal(Object.isFrozen(parsed.roots[0].resourceReferenceIds),true);
 receipt.resources[0].resourceEpoch='99';assert.equal(parsed.resources[0].resourceEpoch,'3');
 assert.equal(parsed.archiveComplete,false);assert.equal(parsed.onlineActivationAllowed,false);assert.equal(parsed.physicalDeletionAuthorized,false);
});

test('inventory digest matches independent ordered length-prefixed frames',()=>{
 const {receipt}=fixture();
 const roots=receipt.roots.map(r=>frame(['corpus-backup/root/v1',r.rootId,r.generation,r.state,r.rootDigest,r.resourceVectorDigest,String(r.resourceReferenceIds.length),...r.resourceReferenceIds]));
 const resources=receipt.resources.map(r=>frame(['corpus-backup/resource/v1',r.provider,String(r.shardId),r.physicalGeneration,r.resourceReferenceId,r.resourceEpoch,
  r.sealAttemptId,r.operationId,r.backendId,r.backendIdentity,r.resourceId,r.resourceName,String(r.rowCount),r.manifestDigest,r.sealDigest,r.schemaDigest,r.bindingJson]));
 assert.equal(receipt.inventoryDigest,frame(['corpus-backup/inventory/v1',receipt.pinId,receipt.tenantId,receipt.corpusId,String(roots.length),String(resources.length),...roots,...resources]));
});

test('frozen inventory identity is independent of the mutable generic pin terminal state',()=>{
 for(const state of ['active','unknown','released']){const {receipt,binding}=fixture();receipt.state=state;assert.equal(p.parseCorpusBackupPinReceipt(receipt,binding).state,state);}
 for(const key of ['pinId','tenantId','corpusId']){const {receipt,binding}=fixture();binding[key]=key==='pinId'?id(99999):'other';assert.throws(()=>p.parseCorpusBackupPinReceipt(receipt,binding));}
 rejects(r=>r.state='expired');rejects(r=>r.roots[0].state='released');
 for(const flag of ['archiveComplete','onlineActivationAllowed','physicalDeletionAuthorized'])rejects(r=>r[flag]=true);
});

test('root and provider resource order is canonical and generations compare numerically',()=>{
 const {receipt,binding}=fixture();receipt.roots[0].generation='2';receipt.roots[1].generation='10';receipt.inventoryDigest=p.computeCorpusBackupInventoryDigest(receipt);
 assert.equal(p.parseCorpusBackupPinReceipt(receipt,binding).roots[1].generation,'10');
 rejects(r=>r.roots.reverse());rejects(r=>r.resources.reverse());rejects(r=>r.roots[0].resourceReferenceIds.reverse());
 rejects(r=>[r.roots[0].resourceReferenceIds[0],r.roots[0].resourceReferenceIds[1]]=[r.roots[0].resourceReferenceIds[1],r.roots[0].resourceReferenceIds[0]]);
});

test('resource identifiers use PostgreSQL C ordering rather than locale collation',()=>{
 const {receipt,binding}=fixture(),es=receipt.resources.filter(r=>r.provider==='elasticsearch');
 es[0].resourceId='Z';rebind(es[0],b=>b.resourceId='Z');es[1].resourceId='a';rebind(es[1],b=>b.resourceId='a');
 receipt.resources.sort(order);receipt.inventoryDigest=p.computeCorpusBackupInventoryDigest(receipt);
 assert.equal(p.parseCorpusBackupPinReceipt(receipt,binding).resources.filter(r=>r.provider==='elasticsearch').at(-1).resourceId,'a');
});

test('no duplicated, missing, extra, rebound or incomplete resource can survive a rehashed inventory',()=>{
 for(const mutate of [r=>r.resources.pop(),r=>r.resources.push(r.resources[0]),r=>r.roots[0].resourceReferenceIds.pop(),
  r=>r.roots[0].resourceReferenceIds[0]=id(77777),r=>r.roots[0].resourceReferenceIds[0]=r.roots[0].resourceReferenceIds[1],
  r=>r.resources[0].resourceReferenceId=r.resources[1].resourceReferenceId,r=>r.roots[1].rootId=r.roots[0].rootId,
  r=>r.resources.push(...pair(10,0)),r=>r.roots[1].resourceReferenceIds.splice(0,2),
  r=>r.resources[0].rowCount=11,r=>r.resources[0].manifestDigest=hash('another-manifest')])rejects(mutate);
});

test('even a rehashed original binding must match all projected identities and reject secrets',()=>{
 for(const key of ['tenantId','corpusId','operationId','resourceId','reservedName','backendId','backendIdentity','provider','physicalGeneration','shardId']){
  rejects(r=>rebind(r.resources[0],b=>{b[key]=key==='shardId'?7:key.endsWith('Id')||key==='physicalGeneration'?id(99998):'OTHER';}));
 }
 rejects(r=>rebind(r.resources[0],b=>b.password='PRIVATE_PASSWORD'));
 rejects(r=>r.resources[0].bindingJson='PRIVATE_INVALID_JSON');
 const {receipt,binding}=fixture();receipt.resources[0].bindingJson='PRIVATE_INVALID_JSON';
 assert.throws(()=>p.parseCorpusBackupPinReceipt(receipt,binding),error=>/backup.*inventory/i.test(error.message)&&!error.message.includes('PRIVATE_INVALID_JSON'));
});

test('closed projections, exact decimals, UUIDs and hashes fail before use',()=>{
 for(const mutate of [r=>r.secret='PRIVATE',r=>r.roots[0].opaque={},r=>r.resources[0].leaseToken='PRIVATE',r=>r.resources[0].resourceEpoch='0',
  r=>r.resources[0].resourceEpoch='9223372036854775808',r=>r.roots[0].generation='01',r=>r.resources[0].rowCount=0,
  r=>r.resources[0].rowCount=13501,r=>r.resources[0].rowCount=0.5,r=>r.resources[0].sealAttemptId='invalid',
  r=>r.resources[0].schemaDigest='sha256:abc',r=>r.resources[0].backendIdentity=' x '])rejects(mutate);
 const {receipt,binding}=fixture();receipt.inventoryDigest=hash('wrong');assert.throws(()=>p.parseCorpusBackupPinReceipt(receipt,binding));
});

test('an original binding may occupy the exact 8192-byte frame budget, preserving whitespace bytes',()=>{
 const {receipt,binding}=fixture(),resource=receipt.resources[0];
 resource.bindingJson+=' '.repeat(p.CORPUS_BACKUP_LIMITS.bindingBytes-Buffer.byteLength(resource.bindingJson));
 assert.equal(Buffer.byteLength(resource.bindingJson),8192);receipt.inventoryDigest=p.computeCorpusBackupInventoryDigest(receipt);
 assert.equal(p.parseCorpusBackupPinReceipt(receipt,binding).resources[0].bindingJson,resource.bindingJson);
 resource.bindingJson+=' ';assert.equal(Buffer.byteLength(resource.bindingJson),8193);
 assert.throws(()=>p.parseCorpusBackupPinReceipt(receipt,binding));
});

test('an empty inventory never issues an unprotected backup pin',()=>{
 const {receipt,binding}=fixture();receipt.roots=[];receipt.resources=[];receipt.inventoryDigest=p.computeCorpusBackupInventoryDigest(receipt);
 assert.throws(()=>p.parseCorpusBackupPinReceipt(receipt,binding));
});

test('capacity admits the exact 32-root/512-provider bound and rejects overflow instead of truncating',()=>{
 const {receipt,binding}=fixture({maximum:true}),parsed=p.parseCorpusBackupPinReceipt(receipt,binding);
 assert.equal(parsed.roots.length,32);assert.equal(parsed.resources.length,512);
 const tooManyRoots=copy(receipt);tooManyRoots.roots.push(copy(tooManyRoots.roots[0]));assert.throws(()=>p.parseCorpusBackupPinReceipt(tooManyRoots,binding));
 const tooManyResources=copy(receipt);tooManyResources.resources.push(...pair(300,0));assert.throws(()=>p.parseCorpusBackupPinReceipt(tooManyResources,binding));
 const oversizedBinding=fixture();oversizedBinding.receipt.resources[0].bindingJson+=' '.repeat(8192);assert.throws(()=>p.parseCorpusBackupPinReceipt(oversizedBinding.receipt,oversizedBinding.binding));
 for(const resource of receipt.resources)resource.bindingJson+=' '.repeat(5000-Buffer.byteLength(resource.bindingJson));
 assert.ok(Buffer.byteLength(JSON.stringify(receipt))>p.CORPUS_BACKUP_LIMITS.inventoryBytes);
 assert.throws(()=>p.parseCorpusBackupPinReceipt(receipt,binding));
});

test('snapshotting rejects accessors, proxies and custom serialization without executing them',()=>{
 const {receipt,binding}=fixture();let invoked=false;
 const accessor={...receipt};Object.defineProperty(accessor,'roots',{enumerable:true,get(){invoked=true;throw new Error('PRIVATE_ACCESSOR');}});
 assert.throws(()=>p.parseCorpusBackupPinReceipt(accessor,binding));assert.equal(invoked,false);
 assert.throws(()=>p.parseCorpusBackupPinReceipt(new Proxy(receipt,{ownKeys(){invoked=true;throw new Error('PRIVATE_PROXY');}}),binding));assert.equal(invoked,false);
 assert.throws(()=>p.parseCorpusBackupPinReceipt({...receipt,toJSON(){invoked=true;throw new Error('PRIVATE_SERIALIZER');}},binding));assert.equal(invoked,false);
});
