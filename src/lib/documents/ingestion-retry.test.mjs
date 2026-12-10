import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {parseIngestionRetryIdentity,parseIngestionRetryQuery,IngestionRetryError,ingestionRetryAcknowledgement,ingestionRetryFailure}=await import('./ingestion-retry.ts');
const parent='11111111-1111-4111-8111-111111111111',retry='22222222-2222-4222-8222-222222222222';
const input={parentRequestId:parent,retryRequestId:retry};

test('retry accepts exactly two distinct normalized UUIDs without client authority or source overrides',()=>{
  assert.deepEqual(parseIngestionRetryIdentity({parentRequestId:parent.toUpperCase(),retryRequestId:retry.toUpperCase()}),input);
  for(const value of [null,[],{}, {...input,role:'owner'},{...input,sourceSha256:'a'.repeat(64)},{...input,expectedKnowledge:{revision:'1'}},
    {...input,parentRequestId:retry},{...input,retryRequestId:' '+retry},{...input,parentRequestId:'PRIVATE_BODY'},Object.create({parentRequestId:parent,retryRequestId:retry})]){
    assert.throws(()=>parseIngestionRetryIdentity(value),error=>error instanceof IngestionRetryError&&error.code==='INGESTION_RETRY_INVALID'&&error.status===400&&!error.message.includes('PRIVATE'));
  }
});

test('readback query is the exact parent/retry pair; duplicate or foreign scope parameters are rejected',()=>{
  const query=`action=retry&parentRequestId=${parent}&retryRequestId=${retry}`;
  assert.deepEqual(parseIngestionRetryQuery(new URLSearchParams(query)),input);
  for(const extra of ['&action=retry','&retryRequestId='+retry,'&tenantId=foreign','&documentId=upload:'+retry]){
    assert.throws(()=>parseIngestionRetryQuery(new URLSearchParams(query+extra)),{code:'INGESTION_RETRY_INVALID'});
  }
  assert.throws(()=>parseIngestionRetryQuery(new URLSearchParams(`parentRequestId=${parent}&retryRequestId=${retry}`)),{code:'INGESTION_RETRY_INVALID'});
});

test('accepted receipt is an explicit safe control-plane projection, including later terminal child state',()=>{
  const receipt={...input,rootRequestId:parent,depth:1,replayed:true,job:{requestId:retry,documentId:'upload:'+retry,state:'failed',
    actorId:'PRIVATE_ACTOR',apiCredentialId:'PRIVATE_KEY',knowledge:{secret:'PRIVATE_CONFIG'},source:Buffer.from('PRIVATE_SOURCE')}};
  assert.deepEqual(ingestionRetryAcknowledgement(receipt),{success:true,status:'accepted',...input,rootRequestId:parent,depth:1,
    requestId:retry,documentId:'upload:'+retry,ingestionState:'failed',replayed:true,backendVerified:false});
  assert.doesNotMatch(JSON.stringify(ingestionRetryAcknowledgement(receipt)),/PRIVATE_/);
  for(const changed of [{depth:0},{depth:4},{job:{requestId:parent,documentId:'upload:'+parent,state:'queued'}},{job:{requestId:retry,documentId:'foreign',state:'queued'}}]){
    assert.throws(()=>ingestionRetryAcknowledgement({...receipt,...changed}),{code:'INGESTION_RETRY_UNAVAILABLE'});
  }
});

test('unknown retains only the validated original retry identity and never serializes its cause',()=>{
  const error=new IngestionRetryError('INGESTION_RETRY_UNKNOWN',{...input,cause:Error('PRIVATE_COMMIT postgres://private')});
  assert.deepEqual(ingestionRetryFailure(error),{success:false,status:'unknown',...input,requestId:retry,documentId:'upload:'+retry,
    error:{code:error.code,message:error.message}});
  assert.doesNotMatch(JSON.stringify(ingestionRetryFailure(error)),/PRIVATE_|postgres:|stack|cause/);
  const invalid=new IngestionRetryError('INGESTION_RETRY_UNKNOWN',{parentRequestId:'PRIVATE',retryRequestId:retry});
  assert.equal(ingestionRetryFailure(invalid).requestId,undefined);
});

test('domain errors carry stable statuses, not database, provider or caller error text',()=>{
  for(const [code,status] of [['INGESTION_RETRY_NOT_FOUND',404],['INGESTION_RETRY_NOT_ELIGIBLE',409],['INGESTION_RETRY_SOURCE_UNAVAILABLE',409],
    ['INGESTION_RETRY_LIMIT',409],['INGESTION_RETRY_CONFLICT',409],['INGESTION_RETRY_CANCELLED',409],['INGESTION_RETRY_UNAVAILABLE',503]]){
    const error=new IngestionRetryError(code,{cause:Error('PRIVATE_DETAIL')});assert.equal(error.status,status);
    assert.deepEqual(ingestionRetryFailure(error),{success:false,error:{code,message:error.message}});
  }
});
