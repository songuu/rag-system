import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const { chunkParsedDocument }=await import('./chunking-profile.ts');
const content='标题\n\n甲'.repeat(100)+'\n\n乙';
const boundary=content.length-3;
const doc={parserId:'test',parserVersion:'1',content,blocks:[
  {blockType:'text',text:content.slice(0,boundary),headingPath:['A'],pageNumber:1,sourceStartOffset:0,sourceEndOffset:boundary},
  {blockType:'text',text:content.slice(boundary),headingPath:['B'],pageNumber:2,sourceStartOffset:boundary,sourceEndOffset:content.length}]};
test('all profiles are deterministic source slices with bounded chunks',async()=>{
  for(const profile of ['general','heading','table-row','page','one']) {
    const a=await chunkParsedDocument(doc,{profile,chunkSize:500,chunkOverlap:50});
    const b=await chunkParsedDocument(doc,{profile,chunkSize:500,chunkOverlap:50});
    assert.deepEqual(a,b);
    for(const chunk of a.chunks) assert.equal(content.slice(chunk.startOffset,chunk.endOffset),chunk.content);
    assert.ok(a.chunks.length>0);
    if(profile==='page'||profile==='heading') assert.ok(a.chunks.some(x=>x.content==='\n\n乙'));
    assert.notEqual(a.configurationDigest,(await chunkParsedDocument({...doc,parserVersion:'2'},{profile})).configurationDigest);
  }
});
test('invalid offsets, unsupported profiles, excessive one-chunks and budgets fail closed',async()=>{
  for(const config of [{profile:'qa'},{chunkSize:0},{chunkOverlap:500},{maxChunks:0}]) await assert.rejects(chunkParsedDocument(doc,config));
  await assert.rejects(chunkParsedDocument({...doc,blocks:[{...doc.blocks[0],text:'forged'}]},{}),/source/);
  await assert.rejects(chunkParsedDocument({...doc,content:'a'.repeat(65001),blocks:[]},{profile:'one'}));
});

const defaults=['\n\n','\n','。','！','？','.','!','?','；',';',' ',''];
const plain=text=>({parserId:'fixture',parserVersion:'v1',content:text,blocks:[{
  blockType:'text',text,headingPath:[],sourceStartOffset:0,sourceEndOffset:text.length,
}]});

test('default separators preserve the recorded v1 digest, chunks and output shape',async()=>{
  const result=await chunkParsedDocument(doc);
  assert.equal(result.configurationDigest,'sha256:3eb18d0543997ab9b0173bce87c92f60df1db1909d1ef1e116a95482da641466');
  assert.equal(result.chunkHash,'sha256:8879e09db568cd4f5ca8eb883a23f858dcfc9224f208df0bc21cb10d528c11d7');
  assert.deepEqual(result.chunks.map(c=>[c.startOffset,c.endOffset]),[[0,500],[454,503]]);
  assert.deepEqual(await chunkParsedDocument(doc,{separators:defaults}),result);
  assert.equal(result.chunks.some(c=>'parentId'in c||'embeddingContent'in c),false);
});

test('custom separators change executed boundaries and bind the effective fallback order',async()=>{
  const source=plain(('alpha '.repeat(14)+'|||beta '.repeat(9)).repeat(4));
  const custom=await chunkParsedDocument(source,{chunkSize:100,chunkOverlap:0,separators:['|||']});
  const ordinary=await chunkParsedDocument(source,{chunkSize:100,chunkOverlap:0});
  assert.notDeepEqual(custom.chunks.map(c=>[c.startOffset,c.endOffset]),ordinary.chunks.map(c=>[c.startOffset,c.endOffset]));
  assert.notEqual(custom.configurationDigest,ordinary.configurationDigest);
  assert.deepEqual(custom,await chunkParsedDocument(source,{chunkSize:100,chunkOverlap:0,separators:['|||','']}));
  for(const chunk of custom.chunks)assert.equal(source.content.slice(chunk.startOffset,chunk.endOffset),chunk.content);
  const unbroken=await chunkParsedDocument(plain('x'.repeat(1500)),{chunkSize:100,chunkOverlap:0,separators:['|||']});
  assert.equal(unbroken.chunks.length,15);
});

test('separator and child recipes reject unsupported, ambiguous and unbounded inputs',async()=>{
  for(const separators of [[],['x','x'],['x'.repeat(257)],Array.from({length:33},(_,i)=>String(i)),['\u0000'],'not-an-array']){
    await assert.rejects(chunkParsedDocument(doc,{separators}),/Invalid/);
  }
  for(const parentChild of [undefined,{childSizeChars:15,childOverlapChars:0},{childSizeChars:501,childOverlapChars:0},{childSizeChars:50,childOverlapChars:26}]){
    await assert.rejects(chunkParsedDocument(doc,{profile:'parent-child',parentChild}),/Invalid/);
  }
  await assert.rejects(chunkParsedDocument(doc,{parentChild:{childSizeChars:50,childOverlapChars:0}}),/Invalid/);
});

test('parent-child vectors bind exact children while evidence carries their shared parent',async()=>{
  const source=plain('开头 evidence '.repeat(65));
  const options={profile:'parent-child',chunkSize:300,chunkOverlap:30,parentChild:{childSizeChars:60,childOverlapChars:10}};
  const before=structuredClone(source),configBefore=structuredClone(options);
  const result=await chunkParsedDocument(source,options);
  assert.deepEqual(result,await chunkParsedDocument(source,options));
  assert.deepEqual(source,before);assert.deepEqual(options,configBefore);
  assert.ok(result.chunks.length>3);
  const groups=new Map();
  for(const chunk of result.chunks){
    assert.match(chunk.parentId,/^parent-[a-f0-9]{64}$/);
    assert.equal(chunk.content,source.content.slice(chunk.startOffset,chunk.endOffset));
    assert.equal(chunk.embeddingContent,source.content.slice(chunk.childStartOffset,chunk.childEndOffset));
    assert.ok(chunk.childStartOffset>=chunk.startOffset&&chunk.childEndOffset<=chunk.endOffset);
    const siblings=groups.get(chunk.parentId)??[];siblings.push(chunk);groups.set(chunk.parentId,siblings);
  }
  assert.ok([...groups.values()].some(group=>group.length>1));
  for(const group of groups.values()){
    assert.deepEqual(group.map(c=>c.childIndex),group.map((_,i)=>i));
    assert.ok(group.every(c=>c.content===group[0].content));
  }
  assert.notEqual(result.configurationDigest,(await chunkParsedDocument(source,{...options,parentChild:{childSizeChars:70,childOverlapChars:10}})).configurationDigest);
});

test('parent-child parents do not cross page or heading groups',async()=>{
  const sections=[['A',1,'甲'.repeat(140)],['A',2,'乙'.repeat(140)],['B',2,'丙'.repeat(140)]];
  let text='';const blocks=[];
  for(const[heading,page,body]of sections){if(text)text+='\n\n';const start=text.length;text+=body;blocks.push({blockType:'text',text:body,headingPath:[heading],pageNumber:page,sourceStartOffset:start,sourceEndOffset:text.length});}
  const result=await chunkParsedDocument({parserId:'fixture',parserVersion:'1',content:text,blocks},{profile:'parent-child',chunkSize:500,chunkOverlap:0,parentChild:{childSizeChars:50,childOverlapChars:0}});
  assert.equal(new Set(result.chunks.map(c=>c.parentId)).size,3);
  for(const chunk of result.chunks){
    const intersecting=blocks.filter(b=>b.sourceEndOffset>chunk.startOffset&&b.sourceStartOffset<chunk.endOffset);
    assert.equal(intersecting.length,1);assert.equal(chunk.pageNumber,intersecting[0].pageNumber);assert.deepEqual(chunk.headingPath,intersecting[0].headingPath);
  }
});

test('UTF-16 boundaries preserve emoji and budgets count every child',async()=>{
  const source=plain('😀'.repeat(250));
  for(const options of [{chunkSize:101,chunkOverlap:0,separators:['|']},{profile:'parent-child',chunkSize:101,chunkOverlap:0,parentChild:{childSizeChars:17,childOverlapChars:0}}]){
    const result=await chunkParsedDocument(source,options);
    for(const chunk of result.chunks){assert.ok(chunk.content.isWellFormed());if(chunk.embeddingContent)assert.ok(chunk.embeddingContent.isWellFormed());}
  }
  await assert.rejects(chunkParsedDocument(plain('x'.repeat(300)),{profile:'parent-child',chunkSize:100,chunkOverlap:0,parentChild:{childSizeChars:20,childOverlapChars:0},maxChunks:3}),/budget/);
});

test('well-formed sources are fully covered and overlarge one chunks never truncate',async()=>{
  const source=plain('😀 repeated 中文 value\n'.repeat(80));
  for(const options of [{chunkSize:101,chunkOverlap:0,separators:['value']},{profile:'parent-child',chunkSize:201,chunkOverlap:0,parentChild:{childSizeChars:35,childOverlapChars:4}}]){
    const result=await chunkParsedDocument(source,options),covered=new Uint8Array(source.content.length);
    for(const chunk of result.chunks){
      const start=chunk.childStartOffset??chunk.startOffset,end=chunk.childEndOffset??chunk.endOffset;
      for(let i=start;i<end;i++)covered[i]=1;
    }
    for(let i=0;i<covered.length;i++)if(source.content[i].trim())assert.equal(covered[i],1,'Non-whitespace source must remain indexable.');
  }
  await assert.rejects(chunkParsedDocument(plain('a'.repeat(65001)),{profile:'one'}),/budget/);
  await assert.rejects(chunkParsedDocument(plain('a\ud800b')),/source/);
});

test('child recipes must be a plain supported object, not an array or ignored fields',async()=>{
  const disguised=[];disguised.childSizeChars=50;disguised.childOverlapChars=0;
  for(const parentChild of [disguised,{childSizeChars:50,childOverlapChars:0,unexecuted:true}]){
    await assert.rejects(chunkParsedDocument(doc,{profile:'parent-child',parentChild}),/Invalid/);
  }
});
