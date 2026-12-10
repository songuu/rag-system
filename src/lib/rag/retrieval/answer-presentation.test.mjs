import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {assertGroundedAnswerPresentation}=await import('./answer-presentation.ts');

test('copied retrieval score beside an actual citation is rejected without disclosing the answer',()=>{
  for(const answer of ['PRIVATE_ANSWER 根据[1] (score: 0.9998)和[2] (score: 0.9923)可知。','事实[1,2]（score: 1.0000）。'])
    assert.throws(()=>assertGroundedAnswerPresentation(answer,2),e=>e.code==='RAG_ANSWER_PRESENTATION_INVALID'&&e.status===502&&!e.message.includes('PRIVATE_ANSWER'));
});

test('citation-only footer cannot masquerade as inline attribution',()=>{
  for(const answer of ['事实正文。\n\n引用：[1]','事实正文。\n\n**参考资料：** [1] [2]','Facts.\n\nSources: [1,2]',
    '事实正文。\n\n参考资料：\n- [1]\n- [2]','事实正文。\n\n1. [1]\n2. [2]','事实正文。\n\n> 引用：[1]','Facts.\n\n### Sources: [1]'])
    assert.throws(()=>assertGroundedAnswerPresentation(answer,2),e=>e.code==='RAG_ANSWER_PRESENTATION_INVALID',JSON.stringify(answer));
});

test('inline citations, real score facts, code and links are preserved without rewriting',()=>{
  for(const answer of ['事实正文[1]。','根据[1]和[2]可知事实。','原文记载 score: 0.9998[1]。',
    '算法返回 (score: 0.9998)。[1]','事实[1]。\n\n引用：[1]',
    '示例：`[1] (score: 0.9998)`；实证事实[1]。','链接：[1](https://example.test)；实证事实[1]。',
    '- 第一项事实[1]。\n- 第二项事实[2]。','根据当前知识库无法回答该问题。'])
    assert.doesNotThrow(()=>assertGroundedAnswerPresentation(answer,2));
  assert.doesNotThrow(()=>assertGroundedAnswerPresentation('无证据的普通聊天。',0));
});
