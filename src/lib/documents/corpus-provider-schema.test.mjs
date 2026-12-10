import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const schema=await import('./corpus-provider-schema.ts');
const adapters=await import('./corpus-provider-adapters.ts');
const f=await import('./test-fixtures/corpus-shard-intents-client-fixture.mjs');
const dispatch=await import('./corpus-provider-dispatch.ts');
function binding(provider){const p=f.plan(),s=p.shards.find(s=>s.chunkCount);const b={requestId:p.requestId,tenantId:p.tenantId,corpusId:p.corpusId,buildFence:p.buildFence,attemptId:p.attemptId,shardId:s.shardId,provider,operationId:s[provider].operationId,physicalGeneration:s.physicalGeneration,planDigest:p.planDigest,snapshotDigest:p.snapshotDigest,indexFingerprint:p.indexFingerprint,reservedName:s[provider].reservedName,backendId:f.id(91),backendIdentity:provider==='milvus'?'test-only-milvus:fixture':'elasticsearch-cluster:fixture',resourceId:provider==='milvus'?'123':'fixture_id'};return {...b,ownerMarker:dispatch.corpusProviderOwnerMarker(b)};}
test('read schemas preserve existing writer bytes and validate original binding without writer imports',()=>{for(const provider of ['milvus','elasticsearch']){const b=binding(provider);assert.deepEqual(schema.parseCorpusProviderSchemaBinding(b),b);const fn=provider==='milvus'?'buildCorpusMilvusCollectionSchema':'buildCorpusElasticsearchMapping';assert.deepEqual(schema[fn](b),adapters[fn](b));assert.throws(()=>schema.parseCorpusProviderSchemaBinding({...b,ownerMarker:'sha256:'+'0'.repeat(64)}));assert.throws(()=>schema.parseCorpusProviderSchemaBinding({...b,password:'private'}));}const source=readFileSync(new URL('./corpus-provider-schema.ts',import.meta.url),'utf8');assert.doesNotMatch(source,/import\s*\{[^}]*\}\s*from\s*['"]\.\/corpus-provider-dispatch['"]/s);assert.doesNotMatch(source,/dispatch-runtime|trusted-seal-service|root-publication/);});
