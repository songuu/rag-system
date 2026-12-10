import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
import {RecursiveCharacterTextSplitter} from '@langchain/textsplitters';
import {createHash} from 'node:crypto';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {PublicationTextSplitter,splitSeparatorFreeText}=await import('./separator-free-chunking.ts');
const defaults=['\n\n','\n','。','！','？','.','!','?','；',';',' ',''];

test('separator-free BMP windows exactly match the installed recursive splitter at boundary lengths',async()=>{
  for(const [chunkSize,chunkOverlap] of [[100,0],[100,50],[500,50],[4000,2000]]){
    const splitter=new RecursiveCharacterTextSplitter({chunkSize,chunkOverlap,separators:defaults});
    for(const length of [1,chunkSize-1,chunkSize,chunkSize+1,2*chunkSize-chunkOverlap,2*chunkSize-chunkOverlap+1,12003]){
      const text='甲乙abc123漢字Ωé'.repeat(Math.ceil(length/12)).slice(0,length);
      const actual=splitSeparatorFreeText(text,{chunkSize,chunkOverlap,separators:defaults});
      assert.ok(actual);assert.deepEqual(actual,await splitter.splitText(text));
    }
  }
});

test('custom literal separator recipes and seeded BMP sources retain exact overlap and final chunks',async()=>{
  let state=71;
  for(let sample=0;sample<45;sample++){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    const chunkSize=100+state%250,chunkOverlap=state%Math.floor(chunkSize/2),length=1+state%1800;
    const text=Array.from({length},(_,i)=>'a中Ω9é漢'[(i+state)%6]).join(''),separators=['::','XYZ',''];
    assert.deepEqual(splitSeparatorFreeText(text,{chunkSize,chunkOverlap,separators}),
      await new RecursiveCharacterTextSplitter({chunkSize,chunkOverlap,separators}).splitText(text));
  }
});

test('whitespace, surrogate pairs, matching separators and unsupported recipes defer to the original splitter',()=>{
  const config={chunkSize:500,chunkOverlap:50,separators:defaults};
  for(const text of ['', 'a b','a.b','甲。乙','x\ty','x\ny','x\ry','x\u00a0y','x\uFEFFy','x😀y','x\ud800y','x\udc00y',
    'x'.repeat(499)+'😀'+'y'.repeat(500),'x'.repeat(450)+'😀'.repeat(500)])
    assert.equal(splitSeparatorFreeText(text,config),undefined);
  for(const invalid of [{chunkSize:0},{chunkSize:1},{chunkSize:1.5},{chunkOverlap:-1},{chunkOverlap:500},
    {separators:['x']},{separators:['','x','']}])
    assert.equal(splitSeparatorFreeText('abc',{...config,...invalid}),undefined);
});

test('real publication preparation avoids per-character splitting while preserving the recorded identity',async(t)=>{
  const saved=Object.fromEntries(['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'].map(k=>[k,process.env[k]]));
  Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});
  try{
    const {preparePublicationDocument}=await import('./publication-preparation.ts');
    t.mock.method(RecursiveCharacterTextSplitter.prototype,'splitText',()=>{throw new Error('UNEXPECTED_CHARACTER_SPLIT');});
    const prepared=await preparePublicationDocument(Buffer.from('x'.repeat(50000)),'probe.txt',{},new AbortController().signal);
    assert.equal(prepared.chunkHash,'sha256:727f20c00454266319d37c976c2ef4832632fcccb2ac9dae86048711f2a3723f');
    assert.equal(prepared.configurationDigest,'sha256:836ede77988fba909ff507ebd07421efb3fce1dd41e09ecf18d0f1cc31605fe6');
    assert.equal(prepared.chunks.length,111);
    for(const chunk of prepared.chunks)assert.equal(prepared.document.content.slice(chunk.metadata.startOffset,chunk.metadata.endOffset),chunk.content);
  }finally{
    t.mock.restoreAll();for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});

test('prefixed long source avoids awaited character merging and preserves its complete legacy identity', async t => {
  const saved=Object.fromEntries(['RAG_DOCUMENT_PARSER','RAG_CHUNK_PROFILE','RAG_PUBLICATION_LEXICAL_PROFILE','PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'].map(k=>[k,process.env[k]]));
  Object.assign(process.env,{RAG_DOCUMENT_PARSER:'builtin',RAG_CHUNK_PROFILE:'general',RAG_PUBLICATION_LEXICAL_PROFILE:'cjk',PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});
  try {
    const {preparePublicationDocument}=await import('./publication-preparation.ts');
    const merge=RecursiveCharacterTextSplitter.prototype.mergeSplits;
    t.mock.method(RecursiveCharacterTextSplitter.prototype,'mergeSplits',function(splits,separator){
      if(separator===''&&splits.length>10000&&splits.every(part=>part.length===1))
        throw new Error('UNEXPECTED_AWAITED_CHARACTER_MERGE');
      return merge.call(this,splits,separator);
    });
    const source='Projection: plain-text\nPage: 1\n\n'+'x'.repeat(50000);
    const prepared=await preparePublicationDocument(Buffer.from(source),'prefixed.txt',{},new AbortController().signal);
    assert.equal(prepared.chunkHash,'sha256:983b4549b2a8faf6bafb4f42138bb0569f67ee3759f86ab60864333d417fdbe1');
    assert.equal(prepared.configurationDigest,'sha256:836ede77988fba909ff507ebd07421efb3fce1dd41e09ecf18d0f1cc31605fe6');
    assert.equal(prepared.documentVersion,'sha256:d94e4938537c25bc343a94c876ad9960408c9d96e72e7104f971cde5c4afc9ec');
    assert.equal(prepared.chunks.length,113);
    const stableChunks=prepared.chunks.map(({metadata,...chunk})=>{
      const {createdAt,...stable}=metadata;assert.equal(typeof createdAt,'string');
      return {...chunk,metadata:stable};
    });
    assert.equal(createHash('sha256').update(JSON.stringify(stableChunks)).digest('hex'),
      'e2593ddad8090c358900756fcf06b325d81f28f74df6840ae4983d9af3dd97a9');
    for(const chunk of prepared.chunks) assert.equal(source.slice(chunk.metadata.startOffset,chunk.metadata.endOffset),chunk.content);
  } finally {
    t.mock.restoreAll();for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});

test('character merging preserves native whitespace, Unicode, overlap and custom separator boundaries',async()=>{
  const sources=['',' \t\n\r\uFEFF'.repeat(30),'prefix\n'+'x'.repeat(1203),
    '甲::乙\n'+'汉字'.repeat(501),'a😀b'.repeat(311),'x'.repeat(99)+'😀'+'y'.repeat(203),
    '\n\ud800\udc00\ud800 x\udc00\n'.repeat(31)];
  for(const [chunkSize,chunkOverlap] of [[2,1],[100,0],[100,50],[500,50]]){
    for(const separators of [defaults,['::',' ',''],['']]){
      const config={chunkSize,chunkOverlap,separators};
      for(const source of sources) assert.deepEqual(await new PublicationTextSplitter(config).splitText(source),
        await new RecursiveCharacterTextSplitter(config).splitText(source));
    }
  }
});

test('unit merge windows match the native oracle and custom length functions always retain native behavior',async()=>{
  let state=97;
  for(let sample=0;sample<40;sample++){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    const chunkSize=2+state%53,chunkOverlap=state%chunkSize;
    const splits=Array.from({length:state%300},(_,i)=>'x \n\t甲\uD800\uDC00'[(state+i)%7]);
    const config={chunkSize,chunkOverlap};
    assert.deepEqual(await new PublicationTextSplitter(config).mergeSplits(splits,''),
      await new RecursiveCharacterTextSplitter(config).mergeSplits(splits,''));
  }
  for(const lengthFunction of [text=>text.length*2,async text=>text.length*2]){
    const config={chunkSize:12,chunkOverlap:4,lengthFunction};
    for(const [splits,separator] of [[['x',' ','y','z','甲','a','b','c','d'],''],[['ab','cd','e'],''],[['x','y','z'],'::']])
      assert.deepEqual(await new PublicationTextSplitter(config).mergeSplits(splits,separator),
        await new RecursiveCharacterTextSplitter(config).mergeSplits(splits,separator));
  }
  const optimized=new PublicationTextSplitter({chunkSize:12,chunkOverlap:4});
  const original=new RecursiveCharacterTextSplitter({chunkSize:12,chunkOverlap:4});
  optimized.lengthFunction=original.lengthFunction=text=>text.length*2;
  assert.deepEqual(await optimized.mergeSplits(Array(12).fill('x'),''),await original.mergeSplits(Array(12).fill('x'),''));
});

for(const kind of ['own getter','inherited getter','proxy']){
  test(`changing constructor metrics from an ${kind} keep the original function and read count`,async()=>{
    function options(){
      let reads=0;const metric=()=>++reads===1?text=>text.length*2:undefined;
      const config={chunkSize:4,chunkOverlap:1};
      if(kind==='own getter')Object.defineProperty(config,'lengthFunction',{get:metric,enumerable:true});
      else if(kind==='inherited getter')Object.setPrototypeOf(config,Object.create(null,{lengthFunction:{get:metric}}));
      else return {config:new Proxy(config,{get(target,key,receiver){return key==='lengthFunction'?metric():Reflect.get(target,key,receiver);}}),reads:()=>reads};
      return {config,reads:()=>reads};
    }
    const actual=options(),expected=options(),pieces=[...'abcdefgh'];
    assert.deepEqual(await new PublicationTextSplitter(actual.config).mergeSplits(pieces,''),
      await new RecursiveCharacterTextSplitter(expected.config).mergeSplits(pieces,''));
    assert.equal(actual.reads(),expected.reads());assert.equal(actual.reads(),1);
  });
}

test('inherited descriptor values cannot disguise an accessor that installs a custom metric',async()=>{
  const saved=Object.getOwnPropertyDescriptor(Object.prototype,'value');
  function options(){
    const config={chunkOverlap:1};
    Object.defineProperty(config,'chunkSize',{enumerable:true,get(){
      config.lengthFunction=text=>text.length*2;return 4;
    }});
    return config;
  }
  const actualOptions=options(),expectedOptions=options();let actual,expected;
  Object.defineProperty(Object.prototype,'value',{configurable:true,value:0});
  try {
    actual=new PublicationTextSplitter(actualOptions).mergeSplits([...'abcdefgh'],'');
    expected=new RecursiveCharacterTextSplitter(expectedOptions).mergeSplits([...'abcdefgh'],'');
  } finally {
    delete Object.prototype.value;if(saved)Object.defineProperty(Object.prototype,'value',saved);
  }
  assert.deepEqual(await actual,await expected);
  assert.deepEqual(await expected,['ab','cd','ef','gh']);
});
