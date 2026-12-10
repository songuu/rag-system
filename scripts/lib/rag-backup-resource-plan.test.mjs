import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {createCorpusBackupReceipt}=await import('../../src/lib/documents/test-fixtures/corpus-backup-fixture.mjs');
const {buildBackupResourcePlan,verifyBackupResourcePlan,parseBackupResourceHeader,getDocumentBackupReferences}=await import('./rag-backup-resource-plan.mjs');
const scope={tenantId:'tenant',corpusId:'corpus'};
function fixture({layout='nine-pairs'}={}){
 const inventory=createCorpusBackupReceipt({...scope,layout});let supported=true,missing=false,extra=false,drift=false;
 const registry=inventory.resources.map(p=>({id:p.resourceReferenceId,provider:p.provider,backend_id:p.backendId,backend_identity:p.backendIdentity,verified:true,physical_id:p.resourceId,resource_name:p.resourceName,state:'live'}));
 const pgClient={async query(sql){
  if(sql.includes('rag_v2_source_audit'))return {rows:[{supported}]};
  if(sql.includes('rag_v2_document_attempts'))return {rows:[]};
  if(sql.includes('rag_v2_shared_roots'))return {rows:inventory.roots.slice(missing?1:0).map(r=>({root_id:r.rootId,generation:r.generation,state:r.state,root_digest:r.rootDigest,resource_vector_digest:r.resourceVectorDigest,resource_reference_ids:r.resourceReferenceIds}))};
  if(sql.includes('rag_v2_assert_shared_root'))return {rows:[{}]};
  if(sql.includes('rag_v2_shared_proofs'))return {rows:inventory.resources.map((p,i)=>({proof:drift&&i===0?{...p,rowCount:p.rowCount+1}:p}))};
  if(sql.includes('rag_v2_registered_resources'))return {rows:[...registry,...(extra?[{...registry[0],id:randomUUID(),physical_id:'uncovered'}]:[])]};
  throw new Error('Unexpected fixture query');}};
 return {pgClient,inventory,deny(){supported=false;},omitRoot(){missing=true;},addUncovered(){extra=true;},driftProof(){drift=true;}};
}
test('nine physical shared pairs remain eighteen bounded provider headers rather than thirty-two root references',async()=>{
 const f=fixture(),plan=await buildBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:f.inventory});
 assert.equal(plan.resources.length,18);assert.equal(plan.sharedInventoryDigest,f.inventory.inventoryDigest);
 assert.equal(plan.resources[0].artifactId,'resource-000000');assert.ok(Object.isFrozen(plan.resources));
 assert.equal(plan.resources.every(r=>r.dimension===768&&r.documentProof===null),true);
 assert.deepEqual(getDocumentBackupReferences(plan),[]);
 assert.equal(JSON.stringify(plan).includes('embeddingBase64'),false);
 await verifyBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:f.inventory,expectedPlan:plan});
});
test('source coverage guard refuses every unsupported/unknown physical state before rows are requested',async()=>{
 const f=fixture();f.deny();await assert.rejects(buildBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:f.inventory}),/unsupported|uncovered/i);
});
test('missing root, altered trusted proof and a registered resource outside the archive fail closed',async()=>{
 for(const change of [f=>f.omitRoot(),f=>f.driftProof(),f=>f.addUncovered()]){
  const f=fixture();change(f);await assert.rejects(buildBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:f.inventory}),/backup/i);
 }
});
test('an omitted shared pin or mismatching scope cannot turn a mixed source into document-only backup',async()=>{
 const f=fixture();await assert.rejects(buildBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:null}),/backup/i);
 await assert.rejects(buildBackupResourcePlan({pgClient:f.pgClient,scope:{tenantId:'other',corpusId:'corpus'},sharedInventory:f.inventory}));
});
test('authenticated archive resource header is closed and binds native identity via resourceKey',async()=>{
 const f=fixture(),plan=await buildBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:f.inventory});
 const header=plan.resources[0];assert.deepEqual(parseBackupResourceHeader(header),header);
 for(const value of [{...header,password:'private'},{...header,resourceId:'other'},{...header,artifactId:'../escape'},{...header,rowCount:13501}])assert.throws(()=>parseBackupResourceHeader(value));
 let accessed=false;const value={...header};Object.defineProperty(value,'resourceId',{get(){accessed=true;return header.resourceId;},enumerable:true});
 assert.throws(()=>parseBackupResourceHeader(value));assert.equal(accessed,false);
});
test('restore comparison rejects changes to the full canonical plan, not just resource count',async()=>{
 const f=fixture(),plan=await buildBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:f.inventory});
 const changed=structuredClone(plan);changed.resources[0].manifestDigest='sha256:'+'f'.repeat(64);
 await assert.rejects(verifyBackupResourcePlan({pgClient:f.pgClient,scope,sharedInventory:f.inventory,expectedPlan:changed}));
});
