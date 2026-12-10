import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {isSingleJudgmentQuestion,resolveGroundedJudgmentAnswer}=await import('./judgment-answer.ts');
const {parseCitationReferences}=await import('../citations/reference-parser.ts');
const question='该部族当时是否活动于甲城东北数百里范围内？';
const fact='该部族当时始终活动于甲城东北数百里范围内，靠近乙地。';
const input=(decision,overrides={})=>({question,evidence:[{content:fact,startOffset:0}],selectDecision:async()=>decision,
  generateAnswer:async()=>{throw new Error('must not freely generate a single judgment');},...overrides});

test('only a single explicit judgment enters structured selection',()=>{
  assert.equal(isSingleJudgmentQuestion(question),true);
  assert.equal(isSingleJudgmentQuestion('该部族当时是不是没有在甲城附近活动？'),true);
  for(const other of ['两地影响是否有差异？','是否在甲城？发生于哪年？','该部族是否在甲城，具体发生在哪年？',
    '“是否”是什么意思？','能否介绍一下相关资料？','该部族当时活动在哪里？','是否在甲城；请说明年份？',
    '是否在甲城活动，并说明原因？','是否在甲城，人口有多大？'])assert.equal(isSingleJudgmentQuestion(other),false,other);
});

test('model selects only server-owned sentence IDs; server renders literal proof and citation',async()=>{
  let calls=0;
  const answer=await resolveGroundedJudgmentAnswer(input(null,{selectDecision:async request=>{
    calls++;assert.deepEqual(request.schema.properties.sentences.items.enum,['1:1']);
    const data=JSON.parse(request.messages[1].content);assert.equal(data.question,question);
    assert.equal(data.sources[0].parts[0].text,fact);assert.equal(data.sources[0].parts[0].sentence,'1:1');
    assert.ok(!request.messages[0].content.includes(fact));return {verdict:'yes',sentences:['1:1']};
  }}));
  assert.equal(calls,1);assert.equal(answer,'是。\n\n原文：“'+fact+'”[1]');
  assert.equal(parseCitationReferences(answer,1).citationCount,1);
});

test('refutation preserves source negation and unknown never fabricates attribution',async()=>{
  const negative='该部族当时并未在甲城附近活动，而是在乙地。';
  const answer=await resolveGroundedJudgmentAnswer(input({verdict:'no',sentences:['1:1']},{evidence:[{content:negative,startOffset:0}]}));
  assert.match(answer,/^否。/);assert.ok(answer.includes(negative));
  const unknown=await resolveGroundedJudgmentAnswer(input({verdict:'unknown',sentences:[]}));
  assert.match(unknown,/^现有资料无法判断/);assert.equal(parseCitationReferences(unknown,1).citationCount,0);
});

test('unknown IDs, duplicates, invented quotes and extra explanation fail without disclosure',async()=>{
  for(const decision of [null,{verdict:'yes',sentences:[]},{verdict:'yes',sentences:['2:1']},
    {verdict:'yes',sentences:['PRIVATE_INVENTED']},{verdict:'yes',sentences:['1:1','1:1']},
    {verdict:'unknown',sentences:['1:1']},{verdict:'yes',sentences:['1:1'],explanation:'PRIVATE_EXTRA'},
    {verdict:'yes',sources:[{number:1,quote:fact}]}])await assert.rejects(resolveGroundedJudgmentAnswer(input(decision)),
      e=>e.code==='RAG_JUDGMENT_DECISION_INVALID'&&e.status===502&&!e.message.includes('PRIVATE_'));
});

test('soft line breaks, colon, semicolon, decimal and quoted claims cannot become cropped selectable proof',async()=>{
  for(const [content,cropped] of [
    ['不成立的说法是：该部族活动于甲城。','该部族活动于甲城。'],
    ['该部族早期并未\n在甲城附近活动。','在甲城附近活动。'],
    ['该部族在甲城活动；但那是迁居后，而非早期。','该部族在甲城活动；'],
    ['该部族活动于甲城以北100.5里。','该部族活动于甲城以北100.'],
    ['旧说认为“该部族在甲城活动。”但此说并未证实。','该部族在甲城活动。'],
    ["不成立的旧说称'这是事实。该部族在甲城活动。'但此说未经证实。",'该部族在甲城活动。'],
  ]){
    const answer=await resolveGroundedJudgmentAnswer(input(null,{evidence:[{content,startOffset:0}],selectDecision:async request=>{
      const data=JSON.parse(request.messages[1].content);const parts=data.sources[0].parts;
      assert.equal(parts.map(part=>part.text).join(''),content);
      assert.ok(parts.filter(part=>part.sentence).every(part=>part.text.trim()!==cropped));
      return {verdict:'unknown',sentences:[]};
    }}));assert.match(answer,/^现有资料无法判断/);
  }
});

test('word-internal apostrophes preserve complete source statements',async()=>{
  for(const quote of ["作者O'Neil记载该部族在甲城活动。",'作者O’Neil记载该部族在甲城活动。'])
    assert.ok((await resolveGroundedJudgmentAnswer(input({verdict:'yes',sentences:['1:1']},{evidence:[{content:quote,startOffset:0}]}))).includes(quote));
});

test('unknown chunk starts and unfinished tails do not acquire selectable sentence IDs',async()=>{
  for(const source of [{content:fact,startOffset:100},{content:'该部族早期并未',startOffset:0},{content:'字'.repeat(241)+'。',startOffset:0}]){
    let calls=0;const answer=await resolveGroundedJudgmentAnswer(input(null,{evidence:[source],selectDecision:async()=>{calls++;throw new Error('no complete proof');}}));
    assert.equal(calls,0);assert.match(answer,/^现有资料无法判断/);
  }
});

test('context and sentence count limits fail; repeated maximum text scans once',async()=>{
  for(const content of ['a'.repeat(65537),'甲。'.repeat(129)])await assert.rejects(resolveGroundedJudgmentAnswer(input(null,{evidence:[{content,startOffset:0}]})),e=>e.code==='RAG_JUDGMENT_DECISION_INVALID');
  assert.match(await resolveGroundedJudgmentAnswer(input(null,{evidence:[{content:'a'.repeat(65536),startOffset:0}]})),/^现有资料无法判断/);
});

test('source-internal references and code cannot hide or fabricate an issued citation',async()=>{
  const source='原文记载 `地点` [99]。';
  const answer=await resolveGroundedJudgmentAnswer(input({verdict:'yes',sentences:['1:1']},{evidence:[{content:source,startOffset:0}]}));
  assert.ok(answer.includes('［99］'));assert.ok(!answer.includes('`'));
  const parsed=parseCitationReferences(answer,1);assert.equal(parsed.citationCount,1);assert.equal(parsed.invalidCitationCount,0);
});

test('source proofs are owned before await and provider errors never fall back',async()=>{
  const evidence=[{content:fact,startOffset:0}];let finish;
  const work=resolveGroundedJudgmentAnswer(input(null,{evidence,selectDecision:()=>new Promise(resolve=>finish=resolve)}));
  evidence[0].content='PRIVATE_MUTATION';finish({verdict:'yes',sentences:['1:1']});assert.ok((await work).includes(fact));
  await assert.rejects(resolveGroundedJudgmentAnswer(input(null,{selectDecision:async()=>{throw new Error('provider unavailable');}})),/provider unavailable/);
});

test('comparisons and compound questions retain normal generation; no evidence skips model',async()=>{
  for(const question of ['是否有差异？','是否在甲城？具体在哪年？','请介绍相关史料。']){
    let calls=0;const answer=await resolveGroundedJudgmentAnswer(input(null,{question,generateAnswer:async()=>{calls++;return 'ordinary answer';},selectDecision:async()=>{throw new Error('not single judgment');}}));
    assert.equal(answer,'ordinary answer');assert.equal(calls,1);
  }
  assert.match(await resolveGroundedJudgmentAnswer(input(null,{evidence:[],selectDecision:async()=>{throw new Error('no evidence');}})),/^现有资料无法判断/);
});

test('unverified negative or ambiguous forms report a capability limit without rewriting or invoking a model',async()=>{
  for(const question of ['该部族是否从未在甲城附近活动？','该部族是不是从未在甲城附近活动？',
    '这笔费用是否从未成年人账户扣除？','该物品是否从未开封的箱子取出？','该部族是否不在甲城活动？',
    '该部族是否未在甲城活动？','该部族是否没在甲城活动？']){
    let calls=0;const answer=await resolveGroundedJudgmentAnswer(input(null,{question,selectDecision:async()=>{calls++;throw new Error('unsupported semantics');}}));
    assert.equal(calls,0);assert.match(answer,/^当前系统暂不能可靠核验/);
    assert.doesNotMatch(answer,/^是。|^否。|^现有资料无法判断/);
  }
});

test('requested literal quantities must be covered without substring or unit conversion assumptions',async()=>{
  const question='该地是否精确位于甲城东北250公里处？';
  for(const text of [fact,'该地距离甲城1250公里。','该地距离甲城250米。','该地距离甲城1,250公里。',
    '该地距离甲城1, 250公里。','该地距离甲城1/250公里。','该地距离甲城√250公里。','车辆时速为250公里/小时。',
    '车辆时速为250公里每小时。']){
    let calls=0;const answer=await resolveGroundedJudgmentAnswer(input(null,{question,evidence:[{content:text,startOffset:0}],selectDecision:async()=>{calls++;return {verdict:'yes',sentences:['1:1']};}}));
    assert.equal(calls,0);assert.match(answer,/^现有资料无法判断/);
  }
  const text='该地精确位于甲城东北250公里处。';
  assert.match(await resolveGroundedJudgmentAnswer(input({verdict:'yes',sentences:['1:1']},{question,evidence:[{content:text,startOffset:0}]})),/^是。/);
  const answer=await resolveGroundedJudgmentAnswer(input({verdict:'yes',sentences:['1:1']},{question,evidence:[{content:fact,startOffset:0},{content:text,startOffset:0}]}));
  assert.match(answer,/^现有资料无法判断/);
  for(const [question,text] of [['该地海拔是否为250米？','该地海拔为-250米。'],['该地海拔是否为250米？','该地海拔为负250米。'],
    ['该物品是否为2千克？','该物品为2吨。'],['该物品是否为2kg？','该物品为2吨。'],
    ['车辆时速是否为250公里/小时？','距离为250公里。'],['价格是否为2元？','该包包含2元件。']]){
    let calls=0;const answer=await resolveGroundedJudgmentAnswer(input(null,{question,evidence:[{content:text,startOffset:0}],selectDecision:async()=>{calls++;return {verdict:'yes',sentences:['1:1']};}}));
    assert.equal(calls,0);assert.match(answer,/^(?:现有资料无法判断|当前系统暂不能可靠核验)/);
  }
});
