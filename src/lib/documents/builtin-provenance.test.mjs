import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const {createBuiltinParsedDocument,DocumentPreparationError}=await import('./builtin-provenance.ts');
const {loadTextFile,loadMarkdownFile,loadDocxFile,loadExcelFile,loadJsonFile,loadPdfFile}=await import('../document-pipeline.ts');
const {coordinatePdfFixture,scanPdfFixture}=await import('../rag/citations/fixtures/coordinate-pdf.mjs');
const XLSX=createRequire(import.meta.url)('xlsx');
function verify(doc){let end=0;for(const b of doc.blocks){assert.equal(doc.content.slice(b.sourceStartOffset,b.sourceEndOffset),b.text);assert.equal(doc.content.slice(end,b.sourceStartOffset).trim(),'');end=b.sourceEndOffset;}assert.equal(doc.content.slice(end).trim(),'');}
test('PDF page provenance preserves the empty page sequence and original canonical text',()=>{
  const content='Page one\n\f\n\n\f\nPage three';
  const loaded={content,metadata:{source:'a.pdf',type:'pdf'},pdfParsed:{text:'Page one Page three',pages:3,pageTexts:[' Page one\r\n','','Page three '],parseMethod:'pdf-parse'}};
  const doc=createBuiltinParsedDocument(loaded,'revision','a.pdf');
  assert.equal(doc.content,content);assert.equal(doc.pageCount,3);assert.deepEqual(doc.blocks.map(b=>b.pageNumber),[1,3]);verify(doc);
  assert.throws(()=>createBuiltinParsedDocument({...loaded,content:'forged'},'revision','a.pdf'),e=>e.code==='DOCUMENT_SOURCE_INVALID');
});
test('whitespace-only pages report OCR_REQUIRED instead of publishing page separators as evidence',()=>{
  assert.throws(()=>createBuiltinParsedDocument({content:'\n\f\n',metadata:{source:'scan.pdf',type:'pdf'},pdfParsed:{text:'',pages:2,pageTexts:['',''],parseMethod:'pdf-parse'}},'revision','scan.pdf'),e=>e instanceof DocumentPreparationError&&e.code==='DOCUMENT_OCR_REQUIRED'&&e.status===422&&e.ocrState==='required');
});
test('text, Markdown and JSON keep their canonical source and honest non-page metadata',async()=>{
  for(const [loaded,name]of [[await loadTextFile('  Plain 😀 source  ','a.txt'),'a.txt'],[await loadMarkdownFile(Buffer.from('# Main\n\nBody\n\n## Child\n\nDetail'),'a.md'),'a.md'],[await loadJsonFile(Buffer.from('{"name":"资料"}'),'a.json'),'a.json']]){
    const doc=createBuiltinParsedDocument(loaded,'revision',name);assert.equal(doc.content,loaded.content);verify(doc);
    assert.ok(doc.blocks.every(b=>b.pageNumber===undefined));
    if(name==='a.md')assert.ok(doc.blocks.some(b=>b.headingPath.join('/')==='Main/Child'));
  }
});
test('Markdown code fences cannot fabricate heading provenance or the document title',async()=>{
  const loaded=await loadMarkdownFile(Buffer.from('~~~~\n# not a title\n```\n## still code\n~~~~\n\n  # Real title ###\n\nbody'),'fenced.md');
  const doc=createBuiltinParsedDocument(loaded,'revision','fenced.md');verify(doc);
  assert.equal(loaded.metadata.title,'Real title');assert.deepEqual(doc.blocks.filter(block=>block.blockType==='title').map(block=>block.headingPath),[['Real title']]);
});
test('real DOCX heading and table spans align to Mammoth text without invented physical pages',async t=>{
  const previous=globalThis.fetch;globalThis.fetch=()=>assert.fail('DOCX provenance must not fetch links or images');t.after(()=>{globalThis.fetch=previous;});
  const files={
    '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'word/styles.xml':'<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>',
    'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>资料标题</w:t></w:r></w:p><w:p><w:r><w:t>真实正文 😀</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>得分</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>10</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
  };
  const bytes=Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name,value])=>[name,strToU8(value)]))));
  const loaded=await loadDocxFile(bytes,'a.docx'),doc=createBuiltinParsedDocument(loaded,'revision','a.docx');verify(doc);
  assert.ok(doc.blocks.some(b=>b.blockType==='title'&&b.text==='资料标题'));assert.ok(doc.blocks.some(b=>b.blockType==='table'&&b.text.includes('甲')));
  assert.ok(doc.blocks.every(b=>b.pageNumber===undefined));assert.ok(doc.blocks.some(b=>b.headingPath.includes('资料标题')));
});
test('real XLSX and multiline CSV retain sheet and row provenance without changing rendered source',async()=>{
  const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['项目','金额'],['甲',10]]),'收入');
  for(const [bytes,name]of [[Buffer.from(XLSX.write(workbook,{bookType:'xlsx',type:'buffer'})),'a.xlsx'],[Buffer.from('name,value\n"two\nlines",7\n'),'a.csv']]){
    const loaded=await loadExcelFile(bytes,name),doc=createBuiltinParsedDocument(loaded,'revision',name);verify(doc);
    assert.equal(doc.content,loaded.content);assert.ok(doc.blocks.some(b=>b.blockType==='table'&&b.tableHeader));assert.ok(doc.blocks.some(b=>b.blockType==='title'));
  }
});
test('spreadsheet row 10001 is explicitly rejected instead of silently truncating XLSX or CSV',async()=>{
  const rows=Array.from({length:10001},(_,i)=>['row-'+i]);
  const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet(rows),'rows');
  for(const [bytes,name]of [[Buffer.from(XLSX.write(workbook,{bookType:'xlsx',type:'buffer'})),'too-many.xlsx'],[Buffer.from(rows.map(r=>r[0]).join('\n')),'too-many.csv']])await assert.rejects(loadExcelFile(bytes,name),e=>e.code==='DOCUMENT_BUDGET_EXCEEDED');
});
test('spreadsheet values beyond the header width are not silently discarded',async()=>{
  await assert.rejects(loadExcelFile(Buffer.from('header\nfirst,hidden\n'),'wide.csv'),e=>e.code==='DOCUMENT_SOURCE_INVALID');
});
test('spreadsheet sheet, sparse range and canonical text budgets reject explicitly',async()=>{
  const many=XLSX.utils.book_new();for(let i=0;i<51;i++)XLSX.utils.book_append_sheet(many,XLSX.utils.aoa_to_sheet([['header'],['value']]),'sheet'+i);
  const wide=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wide,{A1:{v:'header',t:'s'},XFD17:{v:'last',t:'s'},'!ref':'A1:XFD17'},'wide');
  for(const workbook of [many,wide])await assert.rejects(loadExcelFile(Buffer.from(XLSX.write(workbook,{bookType:'xlsx',type:'buffer'})),'budget.xlsx'),e=>e.code==='DOCUMENT_BUDGET_EXCEEDED');
  await assert.rejects(loadExcelFile(Buffer.from('header\n'+Array.from({length:120},(_,i)=>String(i)+'x'.repeat(17000)).join('\n')),'budget.csv'),e=>e.code==='DOCUMENT_BUDGET_EXCEEDED');
});
test('real text PDF and scan fixtures retain original bytes and report truthful OCR state',async()=>{
  const keys=['PDF_PARSE_PROVIDER','PDF_PARSE_OCR_ENABLED'],old=keys.map(key=>process.env[key]);
  Object.assign(process.env,{PDF_PARSE_PROVIDER:'pdf-parse',PDF_PARSE_OCR_ENABLED:'false'});
  try{
  const bytes=coordinatePdfFixture(),loaded=await loadPdfFile(bytes,'text.pdf');
  const parsed=createBuiltinParsedDocument(loaded,'revision','text.pdf');verify(parsed);assert.equal(parsed.blocks[0].pageNumber,1);assert.equal(parsed.ocrState,'not-needed');assert.deepEqual(Buffer.from(loaded.pdfAssetSource),bytes);
  await assert.rejects(loadPdfFile(scanPdfFixture(10),'scan.pdf'),e=>e.code==='DOCUMENT_OCR_REQUIRED'&&e.ocrState==='required');
  process.env.PDF_PARSE_OCR_ENABLED='true';await assert.rejects(loadPdfFile(bytes,'text.pdf'),e=>e.code==='DOCUMENT_OCR_UNSUPPORTED');
  }finally{keys.forEach((key,index)=>{if(old[index]===undefined)delete process.env[key];else process.env[key]=old[index];});}
});
test('real multi-page PDF keeps the empty middle page in page numbers and canonical offsets',async()=>{
  const previous=process.env.PDF_PARSE_PROVIDER,oldOcr=process.env.PDF_PARSE_OCR_ENABLED;
  process.env.PDF_PARSE_PROVIDER='pdf-parse';process.env.PDF_PARSE_OCR_ENABLED='false';
  try{
    const loaded=await loadPdfFile(pdfPages(['First page','','Third page']),'pages.pdf');
    const doc=createBuiltinParsedDocument(loaded,'revision','pages.pdf');verify(doc);
    assert.equal(doc.pageCount,3);assert.deepEqual(doc.blocks.map(b=>b.pageNumber),[1,3]);
    assert.ok(doc.blocks[1].sourceStartOffset>doc.blocks[0].sourceEndOffset);assert.equal(doc.blocks[1].text,'Third page');
  }finally{if(previous===undefined)delete process.env.PDF_PARSE_PROVIDER;else process.env.PDF_PARSE_PROVIDER=previous;if(oldOcr===undefined)delete process.env.PDF_PARSE_OCR_ENABLED;else process.env.PDF_PARSE_OCR_ENABLED=oldOcr;}
});

function pdfPages(texts){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',`<< /Type /Pages /Kids [${texts.map((_,i)=>`${4+i} 0 R`).join(' ')}] /Count ${texts.length} >>`,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for(let i=0;i<texts.length;i++)objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${4+texts.length+i} 0 R >>`);
  for(const text of texts){const stream=text?`BT /F1 18 Tf 60 720 Td (${text}) Tj ET`:'q Q';objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);}
  const parts=[Buffer.from('%PDF-1.4\n')],offsets=[];let length=parts[0].length;
  for(const [i,object]of objects.entries()){offsets.push(length);const part=Buffer.from(`${i+1} 0 obj\n${object}\nendobj\n`);parts.push(part);length+=part.length;}
  let tail=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  for(const offset of offsets)tail+=String(offset).padStart(10,'0')+' 00000 n \n';
  tail+=`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  return Buffer.concat([...parts,Buffer.from(tail)]);
}
