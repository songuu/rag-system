import assert from 'node:assert/strict';
import {registerHooks,createRequire,syncBuiltinESMExports} from 'node:module';
import childProcess from 'node:child_process';
import {coordinatePdfFixture,scanPdfFixture} from './fixtures/coordinate-pdf.mjs';
import test from 'node:test';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {renderCitationPageImage}=await import('./page-image.ts');
const regions={pageNumber:1,pageSize:[600,800],boxes:[{left:0.1,top:0.1,width:0.4,height:0.05}]};
function png(width,height){const b=Buffer.alloc(24);Buffer.from([137,80,78,71,13,10,26,10]).copy(b);b.write('IHDR',12);b.writeUInt32BE(width,16);b.writeUInt32BE(height,20);return b;}
test('renders a bounded single page and refuses mismatched aspect ratios or page counts',async()=>{
  const calls=[];let destroyed=0;
  const factory=()=>({getScreenshot:async params=>{calls.push(params);return {total:1,pages:[{pageNumber:1,width:600,height:800,data:png(600,800),mimeType:'image/png'}]};},destroy(){destroyed++;}});
  const result=await renderCitationPageImage(Buffer.from('%PDF-fixture'),1,regions,new AbortController().signal,factory);
  assert.equal(result.pageNumber,1);assert.equal(calls.length,1);assert.deepEqual(calls[0].partial,[1]);assert.equal(destroyed,1);
  assert.match(result.dataUrl,/^data:image\/png;base64,/);assert.deepEqual(result.boxes,regions.boxes);
  await assert.rejects(renderCitationPageImage(Buffer.from('%PDF-fixture'),1,{...regions,pageSize:[800,600]},new AbortController().signal,factory),/geometry/);
  await assert.rejects(renderCitationPageImage(Buffer.from('%PDF-fixture'),2,regions,new AbortController().signal,factory),/total count/);
  await assert.rejects(renderCitationPageImage(Buffer.alloc(8*1024*1024+1),1,regions,new AbortController().signal,factory),/limits/);
  const controller=new AbortController();controller.abort();
  await assert.rejects(renderCitationPageImage(Buffer.from('%PDF-fixture'),1,regions,controller.signal,factory));
});

test('native PDF renderer places known synthetic text inside the normalized highlight', {timeout:30000},async()=>{
  const region={pageNumber:1,pageSize:[600,800],boxes:[{left:0.1,top:0.08,width:0.45,height:0.05}]};
  const result=await renderCitationPageImage(coordinatePdfFixture(),1,region,new AbortController().signal);
  assert.equal(result.width,960);assert.equal(result.height,1280);
  const require=createRequire(import.meta.url),pdfRequire=createRequire(require.resolve('pdf-parse'));
  const {loadImage,createCanvas}=pdfRequire('@napi-rs/canvas');
  const image=await loadImage(Buffer.from(result.dataUrl.split(',')[1],'base64'));
  const canvas=createCanvas(result.width,result.height),context=canvas.getContext('2d');context.drawImage(image,0,0);
  const pixels=context.getImageData(0,0,result.width,result.height).data;
  let inside=0,outside=0;
  for(let y=0;y<result.height;y++)for(let x=0;x<result.width;x++){
    const offset=(y*result.width+x)*4;
    if(pixels[offset]<100&&pixels[offset+1]<100&&pixels[offset+2]<100){
      if(x>=96&&x<=528&&y>=102&&y<=167)inside++;else outside++;
    }
  }
  assert.ok(inside>100,'Expected native-rendered text pixels in the known citation box.');
  assert.equal(outside,0,'Synthetic text must not drift outside the selected page region.');
});

test('native tall pages are scaled below the pixel budget and spoofed page dimensions fail preflight', {timeout:30000},async()=>{
  const source=coordinatePdfFixture(100,2000);
  const result=await renderCitationPageImage(source,1,{...regions,pageSize:[100,2000]},new AbortController().signal);
  assert.ok(result.width<=76);assert.ok(result.height<=1536);assert.ok(result.width*result.height<=1_474_560);
  await assert.rejects(renderCitationPageImage(source,1,regions,new AbortController().signal));
});

test('oversized embedded scans fail instead of returning a successful blank page image', {timeout:30000},async()=>{
  const result=await renderCitationPageImage(scanPdfFixture(1000),1,regions,new AbortController().signal);
  const require=createRequire(import.meta.url),pdfRequire=createRequire(require.resolve('pdf-parse'));
  const {loadImage,createCanvas}=pdfRequire('@napi-rs/canvas');
  const image=await loadImage(Buffer.from(result.dataUrl.split(',')[1],'base64'));
  const canvas=createCanvas(1,1),context=canvas.getContext('2d');context.drawImage(image,-480,-640);
  const pixel=context.getImageData(0,0,1,1).data;
  assert.ok(pixel[0]>=180&&pixel[0]<=220,'The bounded scan must retain its gray image, not become white.');
  await assert.rejects(renderCitationPageImage(scanPdfFixture(),1,regions,new AbortController().signal),error=>{
    let cause=error;while(cause&&cause.code!=='incomplete')cause=cause.cause;
    return cause?.code==='incomplete'&&cause.rasterStarted===true;
  });
});

test('aborting a native worker render rejects promptly and permits the next render', {timeout:30000},async()=>{
  const controller=new AbortController();
  const pending=renderCitationPageImage(coordinatePdfFixture(),1,regions,controller.signal);
  await new Promise(resolve=>setImmediate(resolve));controller.abort();await assert.rejects(pending);
  assert.equal((await renderCitationPageImage(coordinatePdfFixture(),1,regions,new AbortController().signal)).pageNumber,1);
});

test('cancellation after native raster stage terminates only the isolated renderer process', {timeout:30000},async t=>{
  const controller=new AbortController(),original=childProcess.spawn;
  let child,started=false;
  const mocked=t.mock.method(childProcess,'spawn',(...args)=>{
    child=original(...args);
    child.on('message',message=>{if(message?.stage==='raster'){started=true;controller.abort();}});
    return child;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(renderCitationPageImage(scanPdfFixture(1200),1,regions,controller.signal));
    assert.equal(started,true,'Abort must happen after entering the native raster stage.');
    assert.ok(child.exitCode!==null||child.signalCode!==null,'The isolated child must be reaped before returning.');
  }finally{mocked.mock.restore();syncBuiltinESMExports();}
  assert.equal((await renderCitationPageImage(coordinatePdfFixture(),1,regions,new AbortController().signal)).pageNumber,1);
});

test('a child that sends a PNG then exits abnormally cannot return a successful preview', {timeout:30000},async t=>{
  const original=childProcess.spawn;
  const data=png(600,800).toString('base64');
  const program=`process.once('message',()=>process.send({ok:true,total:1,pages:[{pageNumber:1,width:600,height:800,mimeType:'image/png',data:Buffer.from('${data}','base64')}]},()=>process.exit(42)));`;
  const mocked=t.mock.method(childProcess,'spawn',(_executable,_args,options)=>original(process.execPath,['--eval',program],options));
  syncBuiltinESMExports();
  try {
    await assert.rejects(renderCitationPageImage(coordinatePdfFixture(),1,regions,new AbortController().signal),error=>{
      let cause=error;while(cause&&cause.exitCode!==42)cause=cause.cause;return cause?.exitCode===42;
    });
  }finally{mocked.mock.restore();syncBuiltinESMExports();}
});
