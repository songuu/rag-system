import assert from 'node:assert/strict';
import test from 'node:test';
const {parseCitationPageImage}=await import('./page-preview-contract.ts');
const page={pageNumber:1,width:600,height:800,dataUrl:'data:image/png;base64,aGVsbG8=',boxes:[{left:0.1,top:0.1,width:0.4,height:0.05}]};
test('projects only safe page fields and refuses URLs, SVG and invalid coordinates',()=>{
  assert.deepEqual(parseCitationPageImage({...page,privateModel:'secret'}),page);
  assert.equal(parseCitationPageImage(undefined),undefined);
  for(const update of [{dataUrl:'https://private.example/page'},{dataUrl:'data:image/svg+xml;base64,aGVsbG8='},
    {dataUrl:'data:image/png;base64,'+'x'.repeat(1_400_000)},{width:10000},{pageNumber:0},
    {boxes:[{left:0.9,top:0,width:0.5,height:1}]},{boxes:[{...page.boxes[0],width:Infinity}]},{boxes:Array(65).fill(page.boxes[0])}])
    assert.throws(()=>parseCitationPageImage({...page,...update}));
});
