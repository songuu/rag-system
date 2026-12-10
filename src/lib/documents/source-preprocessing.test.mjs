import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const { preprocessParsedSource, projectProcessedRange, mapProcessedSelection, preprocessTextField,
  validatePreparedProjection }=await import('./source-preprocessing.ts');
const none={normalizeWhitespace:false,removeUrls:false,removeEmails:false};
function document(content,blocks){return {parserId:'fixture',parserVersion:'1',content,
  blocks:blocks??[{blockType:'text',text:content,headingPath:[],sourceStartOffset:0,sourceEndOffset:content.length}]};}
function chunk(result,start=0,end=result.parsed.content.length){
  const projection=projectProcessedRange(result,start,end);
  return {content:result.parsed.content.slice(start,end),metadata:{startOffset:projection.startOffset,endOffset:projection.endOffset,sourceMap:projection.sourceMap}};
}
test('disabled preprocessing preserves the original document and exact content',()=>{
  const raw=document('中文 😀  source\r\n');const result=preprocessParsedSource(raw,none);
  assert.equal(result.enabled,false);assert.equal(result.parsed,raw);assert.equal(result.parsed.content,raw.content);
  const projected=chunk(result);assert.doesNotThrow(()=>validatePreparedProjection(raw.content,projected,none,result));
  raw.content='forged '+raw.content.slice(7);
  assert.throws(()=>validatePreparedProjection('中文 😀  source\r\n',{...projected,content:raw.content},none,result));
});
test('URLs and emails are removed from body, headings and headers without concatenating neighbors',()=>{
  const text='联系 user@example.com，参见 https://example.test/path?q=1。中文😀结束';
  const raw=document(text,[{blockType:'table',text,headingPath:['资料 https://example.test'],tableHeader:'邮箱 user@example.com',
    pageNumber:3,boundingBox:[1,2,3,4],coordinateOrigin:'TOPLEFT',pageSize:[600,800],sourceStartOffset:0,sourceEndOffset:text.length}]);
  const before=structuredClone(raw),flags={...none,removeUrls:true,removeEmails:true};
  const result=preprocessParsedSource(raw,flags);
  assert.equal(result.parsed.content,'联系  ，参见  。中文😀结束');
  assert.doesNotMatch(JSON.stringify(result.parsed),/example/);
  assert.deepEqual(result.parsed.blocks[0].headingPath,['资料  ']);
  assert.equal(result.parsed.blocks[0].tableHeader,'邮箱  ');
  assert.equal(result.parsed.blocks[0].pageNumber,3);assert.deepEqual(raw,before);
  const projected=chunk(result);assert.doesNotMatch(JSON.stringify(projected.metadata),/user@example|https:/);
  validatePreparedProjection(raw.content,projected,flags,result);
  assert.equal(preprocessTextField('前https://x.test 后',flags),'前  后');
});
test('normalization preserves paragraphs and formfeeds while normalizing CRLF and horizontal whitespace',()=>{
  const raw=document('中文\t  😀\r\n\r\nnext\n\f\nline\u00a0\u3000end');
  const flags={...none,normalizeWhitespace:true};const result=preprocessParsedSource(raw,flags);
  assert.equal(result.parsed.content,'中文 😀\n\nnext\n\f\nline end');
  const projected=chunk(result);validatePreparedProjection(raw.content,projected,flags,result);
  const emoji=result.parsed.content.indexOf('😀');
  const selection=mapProcessedSelection(projected.metadata.sourceMap,emoji,emoji+2);
  assert.equal(raw.content.slice(selection.startOffset,selection.endOffset),'😀');
});
test('selection maps repeated text and spans crossing removed text to the correct raw range',()=>{
  const raw=document('same https://x.test same user@example.com same');
  const flags={...none,removeUrls:true,removeEmails:true,normalizeWhitespace:true};
  const result=preprocessParsedSource(raw,flags);assert.equal(result.parsed.content,'same same same');
  const second=result.parsed.content.indexOf('same',1),projected=chunk(result,second,result.parsed.content.length);
  const selected=mapProcessedSelection(projected.metadata.sourceMap,0,4);
  assert.equal(selected.startOffset,raw.content.indexOf('same',1));assert.equal(raw.content.slice(selected.startOffset,selected.endOffset),'same');
  const crossed=mapProcessedSelection(chunk(result).metadata.sourceMap,0,result.parsed.content.length);
  assert.equal(crossed.startOffset,0);assert.equal(crossed.endOffset,raw.content.length);
  validatePreparedProjection(raw.content,projected,flags,result);
});
test('projected blocks remain exact nonoverlapping processed slices across whitespace joins',()=>{
  const text='A  \r\n\r\n  B https://example.test';
  const raw=document(text,[
    {blockType:'title',text:'A  ',headingPath:['A'],pageNumber:1,sourceStartOffset:0,sourceEndOffset:3},
    {blockType:'text',text:'  B https://example.test',headingPath:['A'],pageNumber:2,sourceStartOffset:7,sourceEndOffset:text.length},
  ]);
  const result=preprocessParsedSource(raw,{...none,normalizeWhitespace:true,removeUrls:true});
  let end=0;for(const block of result.parsed.blocks){assert.ok(block.sourceStartOffset>=end);assert.equal(result.parsed.content.slice(block.sourceStartOffset,block.sourceEndOffset),block.text);assert.equal(result.parsed.content.slice(end,block.sourceStartOffset).trim(),'');end=block.sourceEndOffset;}
  assert.equal(result.parsed.blocks[1].pageNumber,2);assert.equal(result.parsed.content.slice(end).trim(),'');
});
test('malformed maps, offsets and forged projection data fail closed',()=>{
  const raw=document('a https://example.test b'),flags={...none,removeUrls:true};
  const result=preprocessParsedSource(raw,flags),valid=chunk(result);
  for(const mutate of [
    map=>{map.spans[0].outputStart=1;},map=>{map.spans[0].sourceEnd=2000001;},
    map=>{map.recipeDigest='sha256:'+'0'.repeat(64);},map=>{map.spans[0].kind='unknown';},
    map=>{map.sourceStartOffset++;},map=>{map.extra='raw source';},
  ]){const forged=structuredClone(valid.metadata.sourceMap);mutate(forged);assert.throws(()=>mapProcessedSelection(forged,0,1),e=>e.code==='SOURCE_PROJECTION_INVALID');}
  for(const range of [[-1,1],[0,0],[0,100],[0.5,1]])assert.throws(()=>mapProcessedSelection(valid.metadata.sourceMap,...range));
  const tampered=structuredClone(valid);tampered.content='forged';assert.throws(()=>validatePreparedProjection(raw.content,tampered,flags,result));
  assert.throws(()=>validatePreparedProjection(raw.content+'different',valid,flags,result));
  const coercion=structuredClone(valid.metadata.sourceMap);coercion.originalTextHash={toString:()=>valid.metadata.sourceMap.originalTextHash};
  assert.throws(()=>mapProcessedSelection(coercion,0,1),e=>e.code==='SOURCE_PROJECTION_INVALID');
});
test('empty cleaned content, malformed blocks and excessive mapping amplification are explicit errors',()=>{
  assert.throws(()=>preprocessParsedSource(document('https://example.test'),{...none,removeUrls:true}),e=>e.code==='SOURCE_PREPROCESSING_EMPTY');
  assert.throws(()=>preprocessParsedSource(document('abc',[{blockType:'text',text:'forged',headingPath:[],sourceStartOffset:0,sourceEndOffset:3}]),none),e=>e.code==='SOURCE_PREPROCESSING_INVALID');
  assert.throws(()=>preprocessParsedSource(document('a\t '.repeat(65537)),{...none,normalizeWhitespace:true}),e=>e.code==='SOURCE_PREPROCESSING_BUDGET');
  const result=preprocessParsedSource(document('a  '.repeat(3000)),{...none,normalizeWhitespace:true});
  assert.throws(()=>projectProcessedRange(result,0,result.parsed.content.length),e=>e.code==='SOURCE_PREPROCESSING_BUDGET');
});
