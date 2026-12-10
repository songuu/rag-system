import assert from 'node:assert/strict';
import test from 'node:test';
import {parseRetrievalRecordsBrowserControl,validateRetrievalRecordsBrowserOptions} from './retrieval-records-browser-fixture.mjs';
import {validateRetrievalRecordsAcceptanceState,retrievalWorkspaceOption} from './retrieval-records-browser-acceptance.mjs';

test('Chrome corpus selection uses the actual tenant/corpus option identity',()=>{
 assert.equal(retrievalWorkspaceOption('t10c2-browser-tenant','corpus-b'),'["t10c2-browser-tenant","corpus-b"]');
 for(const scope of [['','corpus-a'],['tenant','../foreign']])assert.throws(()=>retrievalWorkspaceOption(...scope));
});

test('records browser fixture requires its explicit local drill and owned run, never caller connection',()=>{
 const env={RAG_RETRIEVAL_RECORDS_BROWSER_ALLOW_LOCAL_DRILL:'1'},options={runName:'t10c2-browser-t10d2aunit'};
 assert.deepEqual(validateRetrievalRecordsBrowserOptions(options,env),options);
 for(const input of [null,[],{}, {runName:'t10c2-browser-other'}, {...options,databaseUrl:'postgresql://unavailable.invalid/x'}, {...options,url:'https://unavailable.invalid'}])assert.throws(()=>validateRetrievalRecordsBrowserOptions(input,env));
 assert.throws(()=>validateRetrievalRecordsBrowserOptions(options,{}));
 for(const name of ['RAG_RETRIEVAL_RECORDS_BROWSER_DATABASE_URL','RAG_RETRIEVAL_RECORDS_BROWSER_DSN'])assert.throws(()=>validateRetrievalRecordsBrowserOptions(options,{...env,[name]:'postgresql://unavailable.invalid/x'}));
});

test('records controls are closed scalar operations, with bounded seed counts and no SQL/body authority',()=>{
 for(const value of [{action:'mode',mode:'success'},{action:'mode',mode:'failed'},{action:'mode',mode:'timed-out'},{action:'mode',mode:'cancelled'},
  {action:'drain'},{action:'pause',paused:true},{action:'available',available:false},{action:'seed',account:'alice',corpusId:'corpus-a',count:21}])assert.deepEqual(parseRetrievalRecordsBrowserControl(value),value);
 for(const value of [null,[],{}, {action:'sql',sql:'select 1'}, {action:'mode',mode:'arbitrary'}, {action:'drain',token:'PRIVATE'}, {action:'pause',paused:'true'},
  {action:'available',available:1},{action:'seed',account:'root',corpusId:'corpus-a',count:1},{action:'seed',account:'alice',corpusId:'foreign',count:1},
  {action:'seed',account:'alice',corpusId:'corpus-a',count:0},{action:'seed',account:'alice',corpusId:'corpus-a',count:31},
  {action:'seed',account:'alice',corpusId:'corpus-a',count:1,query:'PRIVATE'}])assert.throws(()=>parseRetrievalRecordsBrowserControl(value));
});

test('option and control accessor properties cannot execute during validation',()=>{
 const value={runName:'t10c2-browser-t10d2aunit'};Object.defineProperty(value,'databaseUrl',{get(){assert.fail('getter must not run');},enumerable:true});
 assert.throws(()=>validateRetrievalRecordsBrowserOptions(value,{RAG_RETRIEVAL_RECORDS_BROWSER_ALLOW_LOCAL_DRILL:'1'}));
 const control={action:'drain'};Object.defineProperty(control,'sql',{get(){assert.fail('getter must not run');},enumerable:true});
 assert.throws(()=>parseRetrievalRecordsBrowserControl(control));
});

const fixtureState=()=>({url:'http://127.0.0.1:54321',pid:1234,control:'a'.repeat(48),cleanupId:'00000000-0000-4000-8000-000000000777',
 scope:{tenantId:'t10c2-browser-tenant',corpora:['corpus-a','corpus-b']},accounts:Object.fromEntries(['alice','bob','member','viewer'].map((account,index)=>[
  account,{principalId:`00000000-0000-4000-8000-00000000000${index+1}`,displayName:account[0].toUpperCase()+account.slice(1),role:index<2?'admin':account}]))});
test('Chrome acceptance accepts only the exact owned loopback fixture state and distinct seeded identities',()=>{
 const valid=fixtureState();assert.equal(validateRetrievalRecordsAcceptanceState(valid),valid);
 for(const patch of [{url:'https://example.invalid/'},{url:'http://127.0.0.1:80/'},{url:'http://secret@127.0.0.1:54321/'},
  {url:'http://127.0.0.1:54321/?redirect=https://example.invalid'},{pid:0},{control:'unsafe'},{databaseUrl:'postgresql://unavailable.invalid/x'}])assert.throws(()=>validateRetrievalRecordsAcceptanceState({...fixtureState(),...patch}));
 const duplicate=fixtureState();duplicate.accounts.bob.principalId=duplicate.accounts.alice.principalId;assert.throws(()=>validateRetrievalRecordsAcceptanceState(duplicate));
 const accessor=fixtureState();Object.defineProperty(accessor,'url',{enumerable:true,get(){assert.fail('accessor cannot run');}});assert.throws(()=>validateRetrievalRecordsAcceptanceState(accessor));
});
