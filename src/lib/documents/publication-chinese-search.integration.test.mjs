import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const enabled=process.env.RAG_ES_SMARTCN_TEST==='1'&&Boolean(process.env.TEST_ELASTICSEARCH_URL);
test('new Chinese subfield indexes Chinese text and preserves publication/trust scope', {skip:!enabled,timeout:120000},async t=>{
  const url=new URL(process.env.TEST_ELASTICSEARCH_URL);
  if(!['http:','https:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password) throw new Error('SmartCN test requires a credential-free loopback URL.');
  const {Client}=await import('@elastic/elasticsearch');
  const {buildGenerationLexicalMapping,writeGenerationDocuments,searchGenerationDocuments,generationDocumentDigest}=await import('../elasticsearch/generation-index.ts');
  const client=new Client({node:url.href,requestTimeout:30000,maxRetries:0,
    ...(process.env.TEST_ELASTICSEARCH_API_KEY?{auth:{apiKey:process.env.TEST_ELASTICSEARCH_API_KEY}}:{})});
  const prefix='codex-smartcn-test-'+randomUUID().replaceAll('-','');
  const created=[];
  try {
    for(const profile of ['cjk','cjk-smartcn']) {
      const index=prefix+(profile==='cjk'?'-baseline':'-candidate');
      await client.indices.create({index,...buildGenerationLexicalMapping(profile)});created.push(index);
      const identity={tenantId:'test-tenant',corpusId:'test-corpus',documentId:'test-doc',documentVersion:'v1',generation:'1'};
      const doc={chunk_id:'allowed',tenant_id:identity.tenantId,corpus_id:identity.corpusId,document_id:identity.documentId,
        document_version:'v1',trust_level:'reviewed',content:'差旅报销需要提交发票和审批记录。',metadata:{}};
      await writeGenerationDocuments({client,indexName:index,identity,documents:[doc,{...doc,chunk_id:'quarantined',trust_level:'quarantined'}]});
      await client.indices.refresh({index});
      const pairs=[{documentId:'test-doc',documentVersion:'v1',generation:'1',chunks:[{chunkId:'allowed',digest:generationDocumentDigest({...doc,publication_generation:'1'})}]}];
      const scope={tenantId:'test-tenant',corpusId:'test-corpus',allowedTrustLevels:['reviewed'],enforceIsolation:true};
      const result=await searchGenerationDocuments({client,indexName:index,scope,pairs,query:'发票',topK:10,lexicalProfile:profile});
      assert.deepEqual(result.map(r=>r.document.chunk_id),['allowed']);
      const denied=await searchGenerationDocuments({client,indexName:index,scope:{...scope,tenantId:'other'},pairs,query:'发票',topK:10,lexicalProfile:profile});
      assert.equal(denied.length,0);
      const analysis=await client.indices.analyze({index,field:profile==='cjk'?'content':'content.zh',text:'中华人民共和国差旅报销'});
      t.diagnostic(JSON.stringify({profile,tokens:analysis.tokens.map(token=>token.token),hits:result.length}));
    }
  } finally {
    try {for(const index of created) {if(!index.startsWith(prefix+'-'))throw new Error('Unexpected test index identity.');await client.indices.delete({index});}}
    finally {await client.close();}
  }
});
