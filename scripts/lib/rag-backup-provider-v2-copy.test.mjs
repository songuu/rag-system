import test from 'node:test';
import assert from 'node:assert/strict';
import {copyBackupV2Data,getBackupV2FailureStage} from './rag-backup-provider-v2.mjs';
const dispatchModule=await import('../../src/lib/documents/corpus-provider-dispatch.ts');
const {copyCorpusDispatchData}={...dispatchModule.default,...dispatchModule};

for(const [label,copy,limit,rejected] of [
 ['backup',copyBackupV2Data,100000,error=>getBackupV2FailureStage(error)==='array data'],
 ['dispatch',copyCorpusDispatchData,10000,error=>error?.message==='Invalid corpus provider dispatch protocol.'],
]){
 test(`${label} rejects oversized arrays before allocating a complete descriptor bag`,t=>{
  const oversized=Array(limit+1).fill(0),enumerations=[];
  // Check the input limit before allocating a descriptor object for every item.
  // Symbol/prototype checks keep their existing order and rejection semantics.
  for(const name of ['getOwnPropertyDescriptors','getOwnPropertyNames']){
   const original=Object[name];t.mock.method(Object,name,value=>{
    if(value===oversized){enumerations.push(name);throw new Error('oversized descriptor allocation');}
    return original(value);
   });
  }
  assert.throws(()=>copy(oversized),rejected);assert.deepEqual(enumerations,[]);
 });

 test(`${label} dense vectors stay detached and retain every F32 value`,()=>{
  const vector=Array.from({length:768},(_,i)=>Math.fround([0.1,-0.2,1e-8,Math.PI,1/3,-1.23456789,-0][i%7]));
  const original={embedding:vector},copied=copy(original);
  assert.deepEqual(copied,original);assert.notEqual(copied,original);assert.notEqual(copied.embedding,vector);
  for(let i=0;i<vector.length;i++)assert.ok(Object.is(vector[i],copied.embedding[i]));
  copied.embedding[0]=1;assert.equal(vector[0],Math.fround(.1));
 });

 test(`${label} rejects hidden properties, compensated holes, accessors and proxies without running input code`,()=>{
  let effects=0;
  const sidecar=[1];Object.defineProperty(sidecar,'hidden',{value:2});
  const hole=Array(2);hole[0]=1;hole.sidecar=2;
  const accessor=[1];Object.defineProperty(accessor,'0',{enumerable:true,get(){effects++;return 1;}});
  const nonenumerable=[1];Object.defineProperty(nonenumerable,'0',{value:1,enumerable:false});
  const symbol=[1];symbol[Symbol('hidden')]=2;
  const proxy=new Proxy([1],{ownKeys(){effects++;return ['0','length'];},get(){effects++;return 1;}});
  const revoked=Proxy.revocable([1],{});revoked.revoke();
  for(const input of [sidecar,hole,accessor,nonenumerable,symbol,proxy,revoked.proxy])assert.throws(()=>copy(input));
  assert.equal(effects,0);
 });
}
