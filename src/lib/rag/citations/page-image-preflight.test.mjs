import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {coordinatePdfFixture} from './fixtures/coordinate-pdf.mjs';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {renderCitationPageImage}=await import('./page-image.ts');
test('actual PDF viewport mismatch is rejected before native screenshot allocation', {timeout:30000},async()=>{
  await assert.rejects(renderCitationPageImage(coordinatePdfFixture(100,2000),1,{pageNumber:1,pageSize:[600,800],boxes:[]},new AbortController().signal),error=>{
    let cause=error;
    while(cause&&cause.code!=='geometry')cause=cause.cause;
    return cause?.code==='geometry'&&cause.rasterStarted===false;
  });
});
