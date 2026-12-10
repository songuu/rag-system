import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {selectCitationPageRegions}=await import('./page-regions.ts');
const region={startOffset:100,endOffset:140,pageNumber:2,pageSize:[600,800],boundingBox:[60,720,300,680],coordinateOrigin:'BOTTOMLEFT'};
test('projects only source-overlapping blocks into normalized top-left page coordinates',()=>{
  assert.deepEqual(selectCitationPageRegions([region],110,120),{pageNumber:2,pageSize:[600,800],boxes:[{left:0.1,top:0.1,width:0.4,height:0.05}]});
  assert.equal(selectCitationPageRegions([region],0,10),undefined);
  assert.deepEqual(selectCitationPageRegions([{...region,coordinateOrigin:'TOPLEFT',boundingBox:[60,80,300,120]}],110,120).boxes,[{left:0.1,top:0.1,width:0.4,height:0.05}]);
});
test('rejects invalid geometry and refuses incomplete or ambiguous provenance',()=>{
  for(const update of [{pageNumber:0},{pageSize:[0,800]},{boundingBox:[-1,720,300,680]},
    {boundingBox:[60,900,300,680]},{coordinateOrigin:'unknown'},{coordinateOrigin:{toString:'invalid'}},{pageSize:undefined},{boundingBox:[60,680,300,720]}])
    assert.equal(selectCitationPageRegions([{...region,...update}],110,120),undefined);
  assert.equal(selectCitationPageRegions([region,{...region,pageSize:[800,600]}],110,120),undefined);
  assert.equal(selectCitationPageRegions(Array(65).fill(region),110,120),undefined);
});
