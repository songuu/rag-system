import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
registerHooks({ resolve(s,c,n) { try { return n(s,c); } catch(e) { if(e.code==='ERR_MODULE_NOT_FOUND' && s.startsWith('.')) return n(s+'.ts',c); throw e; } } });
const { normalizeDoclingDocument, createDoclingParser } = await import('./layout-parser.ts');
const raw = { body: { children: [{ $ref:'#/texts/0' },{$ref:'#/texts/1'},{$ref:'#/tables/0'},{$ref:'#/texts/2'}] },
  texts: [{label:'section_header',text:'费用',level:1,prov:[{page_no:1,bbox:{l:0,t:10,r:20,b:0,coord_origin:'BOTTOMLEFT'}}]},
    {label:'text',text:'规则正文',prov:[{page_no:1}]},{label:'page_footer',text:'保密页脚'}],
  tables:[{label:'table',data:{num_rows:2,num_cols:2,table_cells:[
    {start_row_offset_idx:0,start_col_offset_idx:0,text:'项目'}, {start_row_offset_idx:0,start_col_offset_idx:1,text:'金额'},
    {start_row_offset_idx:1,start_col_offset_idx:0,text:'差旅'},{start_row_offset_idx:1,start_col_offset_idx:1,text:'100'}]},prov:[{page_no:1}]}] };

test('a requested OCR pass with no usable text differs from a scan that still needs OCR', async () => {
  for (const ocrEnabled of [false, true]) {
    const parser = createDoclingParser({ endpoint: 'http://127.0.0.1:5001', revision: 'sha256:' + 'a'.repeat(64), ocrEnabled,
      fetch: async () => Response.json({ status: 'success', document: { json_content: { body: { children: [] } } } }) });
    await assert.rejects(parser.parse({ fileName: 'blank.pdf', bytes: new Uint8Array([1]), signal: new AbortController().signal }), error =>
      error.code === (ocrEnabled ? 'DOCUMENT_OCR_NO_TEXT' : 'DOCUMENT_OCR_REQUIRED')
      && error.ocrState === (ocrEnabled ? 'requested' : 'required') && error.status === 422 && error.retryable === false);
  }
});
test('normalizes reading order, table rows, source offsets and furniture exclusion',()=>{
  const doc=normalizeDoclingDocument(raw,'sha256:'+'a'.repeat(64));
  assert.equal(doc.content,'费用\n\n规则正文\n\n项目\t金额\n\n差旅\t100');
  assert.equal(doc.blocks.length,4);
  assert.equal(doc.blocks[3].blockType,'table');
  assert.deepEqual(doc.blocks[1].headingPath,['费用']);
  for(const b of doc.blocks) assert.equal(doc.content.slice(b.sourceStartOffset,b.sourceEndOffset),b.text);
  assert.equal(doc.blocks[0].coordinateOrigin,'BOTTOMLEFT');
  assert.throws(()=>normalizeDoclingDocument({...raw,body:{children:[{$ref:'#/body'}]}},'v1'),/reference|revision/);
});
test('sidecar rejects partial conversion, redirects, unbounded response and cancellation',async()=>{
  const options={endpoint:'http://127.0.0.1:5001',revision:'sha256:'+'a'.repeat(64)};
  const input={fileName:'a.pdf',bytes:new Uint8Array([1]),signal:new AbortController().signal};
  for(const response of [new Response(JSON.stringify({status:'partial_success'})),new Response('x',{status:302}),new Response('x'.repeat(101))]) {
    const parser=createDoclingParser({...options,maxResponseBytes:100,fetch:async()=>response});
    await assert.rejects(parser.parse(input));
  }
  let calls=0; const controller=new AbortController(); controller.abort();
  await assert.rejects(createDoclingParser({...options,fetch:async()=>{calls++;return new Response();}}).parse({...input,signal:controller.signal}));
  assert.equal(calls,0);
});
test('cross-page text and tables reject ambiguous provenance instead of assigning the first page',()=>{
  for(const collection of ['texts','tables']) {
    const changed=structuredClone(raw);
    changed[collection][0].prov=[{page_no:1},{page_no:2}];
    assert.throws(()=>normalizeDoclingDocument(changed,'sha256:'+'a'.repeat(64)),/provenance/);
  }
});

test('retains page dimensions for coordinate normalization and rejects malformed sizes',()=>{
  const document={...structuredClone(raw),pages:{'1':{page_no:1,size:{width:600,height:800}}}};
  const parsed=normalizeDoclingDocument(document,'sha256:'+'a'.repeat(64));
  assert.deepEqual(parsed.blocks[0].pageSize,[600,800]);
  assert.equal(parsed.pageCount,1);
  for(const size of [{width:0,height:800},{width:600,height:Infinity}])
    assert.throws(()=>normalizeDoclingDocument({...document,pages:{'1':{page_no:1,size}}},'sha256:'+'a'.repeat(64)),/page/);
});

test('OCR is explicitly disabled by default and an opt-in is reported only as requested',async()=>{
  for(const ocrEnabled of [undefined,false,true]){
    const parser=createDoclingParser({endpoint:'http://127.0.0.1:5001',revision:'sha256:'+'a'.repeat(64),ocrEnabled,
      fetch:async(_url,options)=>{assert.equal(options.body.get('do_ocr'),String(ocrEnabled??false));return Response.json({status:'success',document:{json_content:raw}});}});
    const parsed=await parser.parse({fileName:'a.pdf',bytes:new Uint8Array([1]),signal:new AbortController().signal});
    assert.equal(parsed.ocrState,ocrEnabled?'requested':'not-requested');
  }
});

test('sidecar errors preserve safe transient versus invalid-source classification',async()=>{
  const options={endpoint:'http://127.0.0.1:5001',revision:'sha256:'+'a'.repeat(64)};
  const input={fileName:'a.pdf',bytes:new Uint8Array([1]),signal:new AbortController().signal};
  for(const status of [400,500,503])await assert.rejects(createDoclingParser({...options,fetch:async()=>new Response('PRIVATE_BODY',{status})}).parse(input),
    error=>error.status===(status>=500?503:422)&&!error.message.includes('PRIVATE_BODY'));
  await assert.rejects(createDoclingParser({...options,fetch:async()=>{throw new Error('PRIVATE_ENDPOINT');}}).parse(input),error=>error.code==='DOCUMENT_PARSER_UNAVAILABLE'&&!error.message.includes('PRIVATE_ENDPOINT'));
  await assert.rejects(createDoclingParser({...options,fetch:async()=>Response.json({status:'success',document:{json_content:{body:{children:[]}}}})}).parse(input),error=>error.code==='DOCUMENT_OCR_REQUIRED'&&error.ocrState==='required');
});

test('cancellation bounds noncooperative fetch and response stream cleanup',async()=>{
  const options={endpoint:'http://127.0.0.1:5001',revision:'sha256:'+'a'.repeat(64)};
  for(const stage of ['fetch','body']){
    const controller=new AbortController();let cancelled=0;
    const parser=createDoclingParser({...options,fetch:async()=>stage==='fetch'?new Promise(()=>{}):new Response(new ReadableStream({cancel(){cancelled++;return new Promise(()=>{});}}))});
    const timer=setTimeout(()=>controller.abort(),5);
    try{await assert.rejects(parser.parse({fileName:'a.pdf',bytes:new Uint8Array([1]),signal:controller.signal}),error=>error.name==='AbortError');}
    finally{clearTimeout(timer);}
    if(stage==='body')assert.equal(cancelled,1);
  }
});


test('table header analysis is linear in cells rather than repeated for every row',()=>{
  let headerReads=0;const rows=200,cols=20;
  const cells=Array.from({length:rows*cols},(_,index)=>({start_row_offset_idx:Math.floor(index/cols),start_col_offset_idx:index%cols,text:'v',get column_header(){headerReads++;return false;}}));
  const doc=normalizeDoclingDocument({body:{children:[{$ref:'#/tables/0'}]},tables:[{label:'table',data:{num_rows:rows,num_cols:cols,table_cells:cells}}]},'sha256:'+'a'.repeat(64));
  assert.equal(doc.blocks.length,rows);assert.ok(headerReads<=cells.length,'header work must stay within a single cell pass');
});

test('Docling heading labels share the 4096 character publication preview budget',()=>{
  const source={body:{children:[{$ref:'#/texts/0'}]},texts:[{label:'section_header',text:'H'.repeat(4096)}]};
  assert.equal(normalizeDoclingDocument(source,'sha256:'+'a'.repeat(64)).blocks[0].headingPath[0].length,4096);
  source.texts[0].text+='H';assert.throws(()=>normalizeDoclingDocument(source,'sha256:'+'a'.repeat(64)),/heading.*budget/i);
});
