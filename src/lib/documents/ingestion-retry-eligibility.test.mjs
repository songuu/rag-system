import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {parseIngestionRetryEligibilityQuery,projectIngestionRetryEligibility,parseIngestionRetryEligibility}=await import('./ingestion-retry-eligibility.ts');
const parent='11111111-1111-4111-8111-111111111111',retry='22222222-2222-4222-8222-222222222222';
const child={retryRequestId:retry,rootRequestId:parent,depth:1,ingestionState:'queued',createdAt:'2026-12-01T00:00:00.000Z'};
test('eligibility query accepts exactly action and a normalized parent UUID',()=>{
 assert.equal(parseIngestionRetryEligibilityQuery(new URLSearchParams({action:'retry-eligibility',parentRequestId:parent.toUpperCase()})),parent);
 for(const value of ['action=retry-eligibility','action=retry&parentRequestId='+parent,'action=retry-eligibility&parentRequestId=bad',
  'action=retry-eligibility&parentRequestId='+parent+'&parentRequestId='+parent,
  'action=retry-eligibility&action=retry-eligibility&parentRequestId='+parent,
  'action=retry-eligibility&parentRequestId='+parent+'&tenantId=forged']){
  assert.throws(()=>parseIngestionRetryEligibilityQuery(new URLSearchParams(value)),{code:'INGESTION_RETRY_INVALID'});
 }
});
test('eligibility projection is a fixed safe scalar contract and never spreads a private job',()=>{
 assert.deepEqual(projectIngestionRetryEligibility(parent,'AVAILABLE'),{success:true,parentRequestId:parent,backendVerified:false,eligibility:{allowed:true,reason:'AVAILABLE'}});
 const result=projectIngestionRetryEligibility(parent,'ALREADY_RETRIED',{...child,actorId:'PRIVATE',knowledge:'PRIVATE',sourceSha256:'PRIVATE'});
 assert.deepEqual(result.child,child);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|actorId|knowledge|sourceSha256/);
 assert.deepEqual(parseIngestionRetryEligibility(result,parent),result);
 for(const reason of ['INTAKE_PAUSED','NOT_FAILED','NOT_ELIGIBLE','SOURCE_UNAVAILABLE','CONFIGURATION_CHANGED','MODEL_NOT_ALLOWED','LIMIT_REACHED']){
  const value=projectIngestionRetryEligibility(parent,reason);assert.equal(value.eligibility.allowed,false);assert.equal(value.child,undefined);
 }
});
test('eligibility parser rejects contradictory reasons, foreign identities and malformed child metadata',()=>{
 const valid=projectIngestionRetryEligibility(parent,'ALREADY_RETRIED',child);
 for(const value of [{...valid,parentRequestId:retry},{...valid,backendVerified:true},{...valid,eligibility:{allowed:true,reason:'ALREADY_RETRIED'}},
  {...valid,eligibility:{allowed:false,reason:'AVAILABLE'}},{...valid,eligibility:{allowed:false,reason:'PRIVATE_ERROR'}},
  {...valid,child:{...child,createdAt:'2026-02-30T00:00:00.000Z'}},{...valid,child:{...child,createdAt:'2026-12-01T00:00:00Z'}},
  {...valid,child:{...child,depth:4}},{...valid,child:{...child,retryRequestId:parent}},
  {...valid,child:{...child,ingestionState:'published'}},{...valid,child:undefined}]){
  assert.throws(()=>parseIngestionRetryEligibility(value,parent));
 }
 assert.throws(()=>projectIngestionRetryEligibility(parent,'AVAILABLE',child));
});
