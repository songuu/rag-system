import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) {
        return nextResolve(specifier + '.ts', context);
      }
      throw error;
    }
  },
});

const {
  parseDocumentSearchRequest,
  presentDocumentSearchEvidence,
} = await import('./document-search-contract.ts');

test('document search defaults to Milvus + Elasticsearch hybrid retrieval', () => {
  assert.deepEqual(parseDocumentSearchRequest({ query: '供应商 营业问卷' }), {
    query: '供应商 营业问卷',
    strategy: 'hybrid',
    topK: 12,
  });
});
test('untrusted or malformed stage metadata cannot reach numeric UI formatting',()=>{
  const row={id:'a',documentId:'doc',documentVersion:'v1',content:'text',source:'a.txt',retrievalScore:.1,trustLevel:'external',metadata:{}};
  for(const retrievalStages of [{denseScore:'bad'}, {denseScore:0,lexicalScore:null,fusionScore:1,scoreKind:{toString:'evil'}},
    {denseScore:0,lexicalScore:null,fusionScore:1,scoreKind:['rrf']},{denseScore:0,lexicalScore:null,fusionScore:Infinity,scoreKind:'weighted'},
    {denseScore:null,lexicalScore:null,fusionScore:1,scoreKind:'script'}]) {
    assert.equal(presentDocumentSearchEvidence([{...row,metadata:{retrievalStages}}],true)[0].stages,undefined);
  }
  const retrievalStages={denseScore:.5,lexicalScore:2,fusionScore:.7,scoreKind:'weighted',secret:'ignore'};
  assert.equal(presentDocumentSearchEvidence([{...row,metadata:{retrievalStages}}])[0].stages,undefined);
  assert.deepEqual(presentDocumentSearchEvidence([{...row,metadata:{retrievalStages}}],true)[0].stages,
    {denseScore:.5,lexicalScore:2,fusionScore:.7,scoreKind:'weighted'});
});

test('search preserves retrieval score and exposes only a finite independent rerank score',()=>{
  const row={id:'a',documentId:'doc',documentVersion:'v1',content:'text',source:'a.txt',retrievalScore:.03,trustLevel:'external'};
  const item=presentDocumentSearchEvidence([{...row,rerankScore:.92}],true)[0];
  assert.equal(item.score,.03);assert.equal(item.rerankScore,.92);
  for(const rerankScore of ['.9',NaN,Infinity,null])assert.equal(presentDocumentSearchEvidence([{...row,rerankScore}],true)[0].rerankScore,undefined);
});

test('document search validates bounded filters and identifiers', () => {
  assert.deepEqual(parseDocumentSearchRequest({
    query: '合同',
    strategy: 'keyword',
    topK: 24,
    documentId: 'vendor-sop-v2',
    fileType: 'pdf',
  }), {
    query: '合同',
    strategy: 'keyword',
    topK: 24,
    documentId: 'vendor-sop-v2',
    fileType: 'pdf',
  });

  assert.throws(() => parseDocumentSearchRequest({ query: ' ' }), /query/i);
  assert.throws(() => parseDocumentSearchRequest({ query: 'ok', topK: 101 }), /topK/i);
  assert.throws(
    () => parseDocumentSearchRequest({ query: 'ok', documentId: '../outside' }),
    /documentId/i
  );
});

test('document evidence is exposed as a bounded user-facing result', () => {
  const [result] = presentDocumentSearchEvidence([{
    id: 'chunk-1',
    tenantId: 'tenant-a',
    corpusId: 'corpus-a',
    documentId: 'vendor-sop',
    documentVersion: 'sha256:abc',
    content: '供应商需要提交营业执照与信息安全问卷。',
    source: '04-vendor-procurement-sop.pdf',
    page: 4,
    retrievalScore: 0.032,
    trustLevel: 'reviewed',
    laneId: 'document-search',
    metadata: {
      matchedLanes: ['dense', 'lexical'],
      chunkIndex: 2,
      totalChunks: 8,
      secret: 'must-not-leak',
    },
  }]);

  assert.deepEqual(result, {
    id: 'chunk-1',
    documentId: 'vendor-sop',
    documentVersion: 'sha256:abc',
    title: '04-vendor-procurement-sop.pdf',
    snippet: '供应商需要提交营业执照与信息安全问卷。',
    page: 4,
    score: 0.032,
    trustLevel: 'reviewed',
    match: 'hybrid',
    chunkIndex: 2,
    totalChunks: 8,
  });
  assert.equal('metadata' in result, false);
});

test('highlighted snippets retain matches beyond the initial excerpt', () => {
  const content = '前'.repeat(1000) + '关键词' + '后'.repeat(1000);
  const [item] = presentDocumentSearchEvidence([{ id: 'a', documentId: 'd', documentVersion: 'v', content, source: '关键词.pdf', trustLevel: 'reviewed', metadata: { lexicalMatch: true, lexicalHighlights: { content: [{ start: 1000, end: 1003 }], source: [{ start: 0, end: 3 }] } } }]);
  assert.ok(item.snippet.length <= 900);
  const range = item.highlights.content[0];
  assert.equal(item.snippet.slice(range.start, range.end), '关键词');
  assert.equal(item.title.slice(item.highlights.source[0].start, item.highlights.source[0].end), '关键词');
});
