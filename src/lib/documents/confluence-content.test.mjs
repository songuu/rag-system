import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {projectConfluencePage,CONFLUENCE_TEXT_PROFILE}=await import('./confluence-content.ts');
const {observeConfluenceSpace,resolveConfluenceConnector}=await import('./confluence-connector.ts');
const text=value=>({type:'text',text:value});
const paragraph=value=>({type:'paragraph',content:[text(value)]});
async function fixture(content=[paragraph('中文与 emoji 😀。')],version=1){
  const page={id:'1',spaceId:'123',status:'current',title:'Source title',version:{number:version},body:{atlas_doc_format:{representation:'atlas_doc_format',value:JSON.stringify({type:'doc',version:1,content})}}};
  const config=resolveConfluenceConnector({RAG_CONFLUENCE_ORIGIN:'https://fixture.atlassian.net',RAG_CONFLUENCE_SPACE_ID:'123',RAG_CONFLUENCE_CONNECTOR_ID:'reader',RAG_CONFLUENCE_READER_ID:'r1',RAG_TENANT_ID:'t',RAG_CORPUS_ID:'c',CONFLUENCE_EMAIL:'fixture@example.test',CONFLUENCE_API_TOKEN:'fixture-token'});
  const observation=await observeConfluenceSpace(config,{fetch:async()=>Response.json({results:[page]})});
  return {page,observation,config};
}
test('text projection binds source/body/version and preserves paragraph, heading, lists and table cells',async()=>{
  const f=await fixture([{type:'heading',attrs:{level:2},content:[text('标题')]},paragraph('正文'),
    {type:'bulletList',content:[{type:'listItem',content:[paragraph('项目')]}]},
    {type:'table',content:[{type:'tableRow',content:[{type:'tableHeader',content:[paragraph('列A')]},{type:'tableHeader',content:[paragraph('列B')]}]},
      {type:'tableRow',content:[{type:'tableCell',content:[paragraph('值|A')]},{type:'tableCell',content:[paragraph('值B')]}]}]}]);
  const result=projectConfluencePage(f.observation,f.page);
  assert.equal(result.profile,CONFLUENCE_TEXT_PROFILE);assert.equal(result.filename,'confluence-123-1.txt');
  assert.match(result.text,/#.*标题/);assert.match(result.text,/- 项目/);assert.match(result.text,/列A.*列B/);assert.match(result.text,/值\\\|A/);
  assert.match(result.bindingDigest,/^sha256:[a-f0-9]{64}$/);assert.ok(Object.isFrozen(result));
  assert.equal(projectConfluencePage(f.observation,f.page).projectionDigest,result.projectionDigest);
});
test('visual marks and link targets are reported as omitted, unknown semantic nodes fail without partial text',async()=>{
  const f=await fixture([{type:'paragraph',content:[{...text('可见标签'),marks:[{type:'strong'},{type:'link',attrs:{href:'https://example.test/private'}}]}]}]);
  const result=projectConfluencePage(f.observation,f.page);assert.match(result.text,/可见标签/);assert.ok(!result.text.includes('example.test'));
  assert.deepEqual(result.omissions,['link-targets','visual-marks']);
  for(const type of ['extension','mediaSingle','inlineCard','mention']){
    const other=await fixture([{type,attrs:{text:'PRIVATE_INPUT'}}]);
    assert.throws(()=>projectConfluencePage(other.observation,other.page),e=>e.code==='CONFLUENCE_ADF_UNSUPPORTED'&&!e.message.includes('PRIVATE_INPUT'));
  }
});
test('mismatched payload, unsupported merged cells and excessive nesting cannot be prepared',async()=>{
  const f=await fixture();const tampered=structuredClone(f.page);tampered.version.number=2;
  assert.throws(()=>projectConfluencePage(f.observation,tampered));
  const merged=await fixture([{type:'table',content:[{type:'tableRow',content:[{type:'tableCell',attrs:{colspan:2},content:[paragraph('merged')]}]}]}]);
  assert.throws(()=>projectConfluencePage(merged.observation,merged.page),e=>e.code==='CONFLUENCE_ADF_UNSUPPORTED');
  let block=paragraph('nested');for(let i=0;i<20;i++)block={type:'blockquote',content:[block]};
  const deep=await fixture([block]);assert.throws(()=>projectConfluencePage(deep.observation,deep.page),e=>e.code==='CONFLUENCE_ADF_LIMIT');
});
test('same displayed text with a new source version receives a new per-page binding',async()=>{
  const first=await fixture(undefined,1),second=await fixture(undefined,2);
  const a=projectConfluencePage(first.observation,first.page),b=projectConfluencePage(second.observation,second.page);
  assert.notEqual(a.bindingDigest,b.bindingDigest);assert.notEqual(a.textDigest,b.textDigest);
});

test('code indentation, hard breaks and zero-based ordered lists preserve source text',async()=>{
  const f=await fixture([{type:'codeBlock',attrs:{language:'text'},content:[text('  first\r\n    second')]},
    {type:'paragraph',content:[text('before'),{type:'hardBreak'},text('after')]},
    {type:'orderedList',attrs:{order:0},content:[{type:'listItem',content:[paragraph('zero')]}]}]);
  const result=projectConfluencePage(f.observation,f.page);
  assert.ok(result.text.includes('\n\n  first\n    second'));assert.ok(result.text.includes('before\nafter'));assert.ok(result.text.includes('0. zero'));
});

test('empty or marker-only sources are not evidence; semantic marks cannot be silently dropped',async()=>{
  for(const content of [[],[{type:'rule'}],[{type:'heading',attrs:{level:1},content:[text('   ')]}]]){
    const f=await fixture(content);assert.throws(()=>projectConfluencePage(f.observation,f.page),e=>e.code==='CONFLUENCE_ADF_EMPTY');
  }
  const annotation=await fixture([{type:'paragraph',content:[{...text('private'),marks:[{type:'annotation',attrs:{id:'PRIVATE_ID'}}]}]}]);
  assert.throws(()=>projectConfluencePage(annotation.observation,annotation.page),e=>e.code==='CONFLUENCE_ADF_UNSUPPORTED'&&!e.message.includes('PRIVATE_ID'));
});

test('unrelated observed pages do not invalidate an unchanged page projection',async()=>{
  const f=await fixture(),other=structuredClone(f.page);other.id='2';other.title='Other page';
  const expanded=await observeConfluenceSpace(f.config,{fetch:async()=>Response.json({results:[f.page,other]})});
  const first=projectConfluencePage(f.observation,f.page),second=projectConfluencePage(expanded,f.page);
  assert.notEqual(first.observationDigest,second.observationDigest);assert.equal(first.projectionDigest,second.projectionDigest);
});

test('node and expanded-text budgets reject bounded but excessive source shapes',async()=>{
  const many=await fixture([{type:'paragraph',content:[text('visible'),...Array.from({length:10000},()=>({type:'hardBreak'}))]}]);
  assert.throws(()=>projectConfluencePage(many.observation,many.page),e=>e.code==='CONFLUENCE_ADF_LIMIT');
  const expanded=await fixture([{type:'table',content:[{type:'tableRow',content:[{type:'tableCell',content:[paragraph('|'.repeat(140000))]}]}]}]);
  assert.throws(()=>projectConfluencePage(expanded.observation,expanded.page),e=>e.code==='CONFLUENCE_ADF_LIMIT');
});
