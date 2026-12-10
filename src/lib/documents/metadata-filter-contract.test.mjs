import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {parseBuiltinMetadataFilter} from './metadata-filter-contract.ts';

test('the evaluation client bundle has the filter contract without Node builtin imports',async()=>{
  const result=await build({entryPoints:['src/components/RagEvaluationPanel.tsx'],bundle:true,platform:'browser',write:false,metafile:true,logLevel:'error'});
  assert.ok(Object.keys(result.metafile.inputs).some(file=>file.endsWith('metadata-filter-contract.ts')));
  for(const output of Object.values(result.metafile.outputs))assert.deepEqual(output.imports.filter(item=>item.path.startsWith('node:')),[]);
});

test('pure contract rejects accessors without invoking them',()=>{
  let reads=0;
  const value={field:'filename',operator:'eq'};
  Object.defineProperty(value,'value',{enumerable:true,get(){reads++;return 'private';}});
  assert.throws(()=>parseBuiltinMetadataFilter([value]));assert.equal(reads,0);
});
