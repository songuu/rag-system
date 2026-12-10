import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {registerHooks} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
const asModule=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
globalThis.recordsRouteIdentity={actorId:'11111111-1111-4111-8111-111111111111',tenantId:'tenant-a',corpusId:'corpus-a',role:'viewer',accessMode:'oidc',requestId:'records-test',enforceIsolation:true};
const mocks={
 '@/lib/security/request-context':`export class RagSecurityError extends Error{status=403;toResponseBody(){return{error:{code:'RAG_CAPABILITY_FORBIDDEN',message:'Forbidden'}};}}export async function resolveRagSecurityContext(request,options){globalThis.recordsRouteAuth=options;if(globalThis.recordsRouteAuthDenied)throw new RagSecurityError();return globalThis.recordsRouteIdentity;}`,
 '@/lib/documents/retrieval-record-database':`export function createRetrievalRecordTransactionRunner(){return async()=>{};}`,
 '@/lib/documents/postgres-retrieval-record-store':`import{RagSecurityError}from'@/lib/security/request-context';export class PostgresRetrievalRecordStore{async listOwn(input){globalThis.recordsRouteCalls.push(input);if(globalThis.recordsRouteRevoked)throw new RagSecurityError();if(globalThis.recordsRouteFailure)throw new Error('PRIVATE_DATABASE_DSN');return globalThis.recordsRoutePage??{records:[],nextCursor:null,hasMore:false,focus:input.focusExecutionId?{executionId:input.focusExecutionId,state:'not-observed'}:null};}}`,
};
registerHooks({resolve(s,c,next){if(mocks[s])return asModule(mocks[s]);if(s==='next/server')return next('next/server.js',c);if(s.startsWith('@/'))return next(pathToFileURL(path.resolve('src',s.slice(2)+'.ts')).href,c);if(s.startsWith('.')){const u=new URL(s,c.parentURL);if(!existsSync(u)&&existsSync(new URL(u.href+'.ts')))return next(u.href+'.ts',c);}return next(s,c);}});
const {GET}=await import('./route.ts');
const {encodeRetrievalRecordCursor}=await import('../../../../../lib/documents/retrieval-record.ts');
const keys=['RAG_ACCESS_MODE','RAG_UNIFIED_PUBLICATION_MODE','RAG_RETRIEVAL_RECORDS_PROFILE'];
async function enabled(work){const prior=Object.fromEntries(keys.map(key=>[key,process.env[key]]));Object.assign(process.env,{RAG_ACCESS_MODE:'oidc',RAG_UNIFIED_PUBLICATION_MODE:'active',RAG_RETRIEVAL_RECORDS_PROFILE:'search-records/v1'});globalThis.recordsRouteCalls=[];try{await work();}finally{for(const key of keys){if(prior[key]===undefined)delete process.env[key];else process.env[key]=prior[key];}delete globalThis.recordsRouteFailure;delete globalThis.recordsRoutePage;delete globalThis.recordsRouteAuthDenied;delete globalThis.recordsRouteRevoked;}}
const get=query=>GET(new Request('http://local/api/knowledge-bases/corpus-a/retrieval-records'+query),{params:Promise.resolve({corpusId:'corpus-a'})});
test('own history defaults to twenty and never promotes a viewer or accepts client identity',()=>enabled(async()=>{
 const response=await get('');assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.deepEqual(await response.json(),{success:true,records:[],nextCursor:null,hasMore:false,focus:null});
 const input=globalThis.recordsRouteCalls[0];assert.equal(input.pageSize,20);assert.equal(input.authorization.role,'viewer');assert.equal(input.authorization.actorId,globalThis.recordsRouteIdentity.actorId);assert.deepEqual(globalThis.recordsRouteAuth.capability,'query');assert.equal(globalThis.recordsRouteAuth.requestedCorpusId,'corpus-a');
}));
test('strict pagination rejects extra, duplicated, malformed or cross-scope selectors before store access',()=>enabled(async()=>{
 const focus='22222222-2222-4222-8222-222222222222';
 const foreign=encodeRetrievalRecordCursor({...globalThis.recordsRouteIdentity,actorId:focus},20,{endedAt:'2026-12-01T00:00:00.000Z',executionId:focus});
 for(const query of ['?pageSize=0','?pageSize=101','?pageSize=01','?pageSize=2&pageSize=3','?actorId=forged','?query=PRIVATE','?cursor=bad','?focusExecutionId=bad',`?focusExecutionId=${focus}&cursor=abc`,`?cursor=${foreign}`]){const response=await get(query);assert.equal(response.status,400,query);assert.equal((await response.json()).error.code,'INVALID_RETRIEVAL_RECORD_REQUEST');}
 assert.equal(globalThis.recordsRouteCalls.length,0);
 const selected=await get(`?pageSize=100&focusExecutionId=${focus}`);assert.equal(selected.status,200);assert.deepEqual((await selected.json()).focus,{executionId:focus,state:'not-observed'});
}));
test('unavailable history and current authorization rejection never appear as an empty successful page',()=>enabled(async()=>{
 globalThis.recordsRouteFailure=true;const unavailable=await get('');assert.equal(unavailable.status,503);const text=await unavailable.text();assert.match(text,/RETRIEVAL_RECORDS_UNAVAILABLE/);assert.doesNotMatch(text,/PRIVATE|records|stack/);
 delete globalThis.recordsRouteFailure;globalThis.recordsRouteRevoked=true;assert.equal((await get('')).status,403);
 delete globalThis.recordsRouteRevoked;process.env.RAG_RETRIEVAL_RECORDS_PROFILE='';const before=globalThis.recordsRouteCalls.length;assert.equal((await get('')).status,503);assert.equal(globalThis.recordsRouteCalls.length,before);
}));
test('unsafe persistence pages cannot cross the HTTP projection',()=>enabled(async()=>{
 globalThis.recordsRoutePage={records:[],nextCursor:null,hasMore:false,focus:null,rawTrace:{query:'PRIVATE'}};
 const response=await get('');assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/PRIVATE|rawTrace/);
}));
