import assert from 'node:assert/strict';
import test from 'node:test';
import { AutoTokenizer } from './local-tokenizer.ts';

test('AutoTokenizer runs deterministically offline across BERT, XLM-RoBERTa, and GPT-2 profiles', async t => {
  t.mock.method(globalThis, 'fetch', () => {
    throw new Error('local tokenizer must never touch the network');
  });

  const bert = await AutoTokenizer.from_pretrained('Xenova/bert-base-multilingual-cased');
  const ids = bert.encode('知识库 retrieval architecture', { add_special_tokens: true });
  assert.equal(ids[0], 101);
  assert.equal(ids.at(-1), 102);
  const decoded = bert.batch_decode(ids.map(id => [id]), { skip_special_tokens: false });
  assert.equal(decoded[0], '[CLS]');
  assert.equal(decoded.at(-1), '[SEP]');
  assert.ok(decoded.includes('知'));
  assert.ok(decoded.includes('识'));
  assert.ok(decoded.includes('库'));
  assert.ok(bert.model.vocab.size > 0);

  const roberta = await AutoTokenizer.from_pretrained('Xenova/xlm-roberta-base');
  const robertaIds = roberta.encode('architecture', { add_special_tokens: true });
  assert.equal(robertaIds[0], 0);
  assert.equal(robertaIds.at(-1), 2);

  const gpt2 = await AutoTokenizer.from_pretrained('Xenova/gpt2');
  const gpt2Ids = gpt2.encode('RAG pipeline', { add_special_tokens: false });
  assert.ok(gpt2Ids.length >= 2);
  assert.deepEqual(gpt2.encode('RAG pipeline', { add_special_tokens: false }), gpt2Ids);
});
