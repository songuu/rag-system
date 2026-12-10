import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import { buildSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
const code=buildSync({entryPoints:[fileURLToPath(new URL('./RetrievalCandidateStages.tsx',import.meta.url))],bundle:true,platform:'node',format:'cjs',packages:'external',write:false,outfile:'candidate-stage.cjs',jsx:'automatic',logLevel:'silent'}).outputFiles.find(f=>f.path.endsWith('.cjs')).text;
const moduleFixture={exports:{}};vm.runInNewContext(code,{module:moduleFixture,exports:moduleFixture.exports,require:createRequire(import.meta.url)});
const View=moduleFixture.exports.RetrievalCandidateStages;
const render=stages=>renderToStaticMarkup(React.createElement(View,{stages}));
const stage={stage:'fusion',status:'completed',scoreKind:'rrf',totalCount:75,retainedCount:10,omittedCount:25,candidates:[{documentId:'<img src=x onerror=alert(1)>',documentVersion:'version-a',generation:'1',chunkId:'chunk-a',score:.03,decision:'top-k',position:1}]};
test('read-only candidate view explains score kinds, decisions and omitted rows while escaping identities',()=>{
  const html=render([stage]);assert.match(html,/分阶段候选/);assert.match(html,/RRF 排名分/);assert.match(html,/数量上限剔除/);
  assert.match(html,/另有 25 项未展示/);assert.match(html,/保留 10/);assert.match(html,/0\.030000/);
  assert.ok(!html.includes('<img'));assert.ok(!html.includes('<button'));assert.ok(!html.includes('<input'));
});
test('empty and disabled stages stay distinct and context does not invent numerical scores',()=>{
  const html=render([{...stage,stage:'rerank',status:'disabled',candidates:[],totalCount:0,retainedCount:0,omittedCount:0},
    {...stage,stage:'dense',status:'empty',candidates:[],totalCount:0,retainedCount:0,omittedCount:0},
    {...stage,stage:'context',scoreKind:'context-selection',omittedCount:0,candidates:[{...stage.candidates[0],score:null,decision:'context-truncated'}]}]);
  assert.match(html,/未启用/);assert.match(html,/无候选/);assert.match(html,/截断后保留/);assert.match(html,/不适用/);
});
