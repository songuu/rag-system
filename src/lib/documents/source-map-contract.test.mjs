import assert from 'node:assert/strict';
import test from 'node:test';
const {parseChunkSourceMap,SourceMapContractError}=await import('./source-map-contract.ts');
function fixture(){return {version:'source-map/v1',flags:{normalizeWhitespace:false,removeUrls:true,removeEmails:false},
  recipeDigest:'sha256:'+'a'.repeat(64),originalTextHash:'sha256:'+'b'.repeat(64),processedTextHash:'sha256:'+'c'.repeat(64),
  originalTextLength:20,processedTextLength:5,processedStartOffset:0,processedEndOffset:5,sourceStartOffset:0,sourceEndOffset:20,
  spans:[{outputStart:0,outputEnd:1,sourceStart:0,sourceEnd:1,kind:'copy'},
    {outputStart:1,outputEnd:2,sourceStart:1,sourceEnd:17,kind:'replacement'},
    {outputStart:2,outputEnd:5,sourceStart:17,sourceEnd:20,kind:'copy'}]};}
test('browser contract accepts and copies a bounded numeric source projection',()=>{
  const input=fixture(),parsed=parseChunkSourceMap(input);assert.deepEqual(parsed,input);
  input.spans[0].sourceEnd=999;assert.equal(parsed.spans[0].sourceEnd,1);
});
test('browser contract rejects unknown fields, non-data properties and coercion without executing getters',()=>{
  let reads=0;
  for(const modify of [map=>{map.extra='private text';},map=>{map.flags.extra=true;},map=>{map.spans[0].extra='text';},
    map=>{map.originalTextHash={toString(){reads++;return 'sha256:'+'b'.repeat(64);}};},
    map=>{Object.defineProperty(map,'processedTextHash',{enumerable:true,get(){reads++;return 'sha256:'+'c'.repeat(64);}});},
  ]){const map=fixture();modify(map);assert.throws(()=>parseChunkSourceMap(map),e=>e instanceof SourceMapContractError&&e.code==='SOURCE_PROJECTION_INVALID'&&e.status===422);}
  assert.equal(reads,0);
});
test('browser contract enforces source bounds, complete output coverage and span semantics',()=>{
  for(const modify of [map=>{map.spans[0].outputStart=1;},map=>{map.spans[1].outputEnd=3;},map=>{map.spans[0].sourceEnd=2;},
    map=>{map.spans[2].sourceStart=16;},map=>{map.processedEndOffset=6;},map=>{map.sourceEndOffset=21;},
    map=>{map.originalTextLength=Infinity;},map=>{map.spans[0].sourceStart='0';},map=>{map.spans[0].kind='unknown';},
    map=>{map.originalTextLength=2_000_001;},map=>{map.processedTextLength=21;},
  ]){const map=fixture();modify(map);assert.throws(()=>parseChunkSourceMap(map),e=>e.code==='SOURCE_PROJECTION_INVALID');}
});
test('disabled recipes cannot claim transformed content or non-identity spans',()=>{
  const map=fixture();map.flags.removeUrls=false;assert.throws(()=>parseChunkSourceMap(map));
  const identity={...map,originalTextLength:5,sourceEndOffset:5,originalTextHash:map.processedTextHash,
    spans:[{outputStart:0,outputEnd:5,sourceStart:0,sourceEnd:5,kind:'copy'}]};
  assert.deepEqual(parseChunkSourceMap(identity),identity);
});
test('browser contract rejects metadata amplification before walking an unbounded span list',()=>{
  const map=fixture();map.spans=Array(4097).fill(map.spans[0]);assert.throws(()=>parseChunkSourceMap(map),e=>e.code==='SOURCE_PROJECTION_INVALID');
});
