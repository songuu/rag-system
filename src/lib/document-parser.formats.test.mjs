import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');

registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    throw error;
  }
} });

// Import the actual entry point: format libraries and ZIP safety remain real.
const { parseDocument } = await import('./document-parser.ts');
const { loadExcelFile, loadDocxFile } = await import('./document-pipeline.ts');

test('XLSX ingestion retains ordered sheets, Chinese text, raw numbers, dates and empty cells', async () => {
  const sheet = XLSX.utils.aoa_to_sheet([
    ['项目', '金额', '日期', '备注'],
    ['中文资料', 123.5, 46335],
    ['零值', 0, null, '保留空格'],
  ]);
  // Encode the calendar date as Excel does on disk, independent of the fixture
  // writer's local-time Date conversion; the production reader exposes raw values.
  sheet.C2.z = 'yyyy-mm-dd';
  const buffer = workbookBuffer([
    ['收入明细', sheet],
    ['空表', XLSX.utils.aoa_to_sheet([])],
    ['说明', XLSX.utils.aoa_to_sheet([['标签', '值'], ['资料', '第二个有效工作表']])],
  ]);
  const document = await parsed(buffer, '财务资料.xlsx');

  assert.equal(document.content, [
    '## 工作表: 收入明细\n',
    '| 项目 | 金额 | 日期 | 备注 |',
    '| --- | --- | --- | --- |',
    '| 中文资料 | 123.5 | 46335 |  |',
    '| 零值 | 0 |  | 保留空格 |',
    '\n',
    '## 工作表: 说明\n',
    '| 标签 | 值 |',
    '| --- | --- |',
    '| 资料 | 第二个有效工作表 |',
    '\n',
  ].join('\n'));
  assert.deepEqual(document.metadata, {
    filename: '财务资料.xlsx', extension: '.xlsx', size: buffer.length,
    sheets: ['收入明细', '空表', '说明'], parseMethod: 'xlsx',
  });
  await assertPipelineSpreadsheet(buffer, '财务资料.xlsx', document);
});

test('legacy XLS ingestion keeps BIFF8 Unicode and numeric cells', async () => {
  const buffer = workbookBuffer([
    ['旧表格', XLSX.utils.aoa_to_sheet([['名称', '数量'], ['库存资料', 12], ['零数量', 0]])],
  ], 'biff8');
  const document = await parsed(buffer, '历史资料.xls');

  assert.match(document.content, /## 工作表: 旧表格/);
  assert.match(document.content, /\| 库存资料 \| 12 \|/);
  assert.match(document.content, /\| 零数量 \| 0 \|/);
  assert.equal(document.metadata.extension, '.xls');
  assert.equal(document.metadata.parseMethod, 'xlsx');
  await assertPipelineSpreadsheet(buffer, '历史资料.xls', document);
});

test('CSV ingestion preserves quoted commas, embedded newlines, quotes and trailing blanks', async () => {
  const buffer = Buffer.from('\uFEFF名称,说明,数值\r\n'
    + '"第一行","逗号,保留",0\r\n'
    + '"第二行","两行\r\n文本",12.5\r\n'
    + '"引号","说""你好""",\r\n');
  const document = await parsed(buffer, '中文.csv');

  assert.match(document.content, /\| 第一行 \| 逗号,保留 \| 0 \|/);
  // SheetJS 0.20.3 retains embedded CRLF. Keep this explicit because extraction
  // text and historical chunk hashes change from the older LF-only result.
  assert.ok(document.content.includes('| 第二行 | 两行\r\n文本 | 12.5 |'));
  assert.ok(document.content.includes('| 引号 | 说"你好" |  |'));
  assert.deepEqual(document.metadata, {
    filename: '中文.csv', extension: '.csv', size: buffer.length,
    sheets: ['Sheet1'], parseMethod: 'xlsx',
  });
  await assertPipelineSpreadsheet(buffer, '中文.csv', document);
});

test('XLSX ingestion reads cached formula values without evaluating formulas or fetching hyperlinks', async (t) => {
  const network = forbidNetwork(t);
  const sheet = XLSX.utils.aoa_to_sheet([
    ['类型', '内容'], ['公式', 'cached result'], ['链接', '只提取单元格文本'],
  ]);
  sheet.B2.f = 'WEBSERVICE("http://127.0.0.1:9/never-fetch-formula")';
  sheet.B3.l = { Target: 'http://127.0.0.1:9/never-fetch-hyperlink' };
  const buffer = workbookBuffer([['外部引用', sheet]]);
  const document = await parsed(buffer, '外部引用.xlsx');

  assert.match(document.content, /\| 公式 \| cached result \|/);
  assert.match(document.content, /\| 链接 \| 只提取单元格文本 \|/);
  assert.doesNotMatch(document.content, /WEBSERVICE|never-fetch/);
  await assertPipelineSpreadsheet(buffer, '外部引用.xlsx', document);
  assert.deepEqual(network.calls, []);
});

test('DOCX ingestion extracts Unicode paragraphs and table text without dereferencing external relationships', async (t) => {
  const network = forbidNetwork(t);
  const buffer = docxBuffer();
  const document = await parsed(buffer, '知识库文档.docx');

  const paragraphs = ['知识库升级验证 😀', '前后空格  保留', '外部链接只保留文本', '姓名', '得分', '张三', '98.5'];
  const positions = paragraphs.map(value => document.content.indexOf(value));
  assert.ok(positions.every(position => position >= 0), 'all paragraph and cell text must survive real Mammoth extraction');
  assert.ok(positions.every((position, index) => index === 0 || position > positions[index - 1]), 'paragraph and table reading order must survive');
  assert.match(document.content, /知识库升级验证 😀\n\n前后空格  保留\n\n/);
  assert.doesNotMatch(document.content, /never-fetch|<w:/);
  assert.deepEqual(document.metadata, {
    filename: '知识库文档.docx', extension: '.docx', size: buffer.length, parseMethod: 'mammoth',
  });
  const loaded = await loadDocxFile(buffer, '知识库文档.docx');
  assert.equal(loaded.content, document.content.trim());
  const { createdAt, ...metadata } = loaded.metadata;
  assert.ok(Number.isFinite(Date.parse(createdAt)));
  assert.deepEqual(metadata, { source: '知识库文档.docx', type: 'docx', title: '知识库文档.docx' });
  assert.deepEqual(network.calls, []);
});

async function parsed(buffer, filename) {
  const result = await parseDocument(buffer, filename);
  assert.equal(result.success, true, result.error);
  assert.ok(result.document);
  return result.document;
}

async function assertPipelineSpreadsheet(buffer, filename, document) {
  const loaded = await loadExcelFile(buffer, filename);
  assert.equal(loaded.content, document.content);
  const { createdAt, ...metadata } = loaded.metadata;
  assert.ok(Number.isFinite(Date.parse(createdAt)));
  assert.deepEqual(metadata, { source: filename, type: 'xlsx', title: filename, sheets: document.metadata.sheets });
}

function workbookBuffer(sheets, bookType = 'xlsx') {
  const workbook = XLSX.utils.book_new();
  for (const [name, sheet] of sheets) XLSX.utils.book_append_sheet(workbook, sheet, name);
  return XLSX.write(workbook, { type: 'buffer', bookType });
}

function forbidNetwork(t) {
  const calls = [];
  const forbidden = name => () => {
    calls.push(name);
    throw new Error('Document extraction must not make network requests.');
  };
  t.mock.method(globalThis, 'fetch', forbidden('fetch'));
  for (const protocol of ['http', 'https']) {
    const transport = require(`node:${protocol}`);
    for (const operation of ['request', 'get']) t.mock.method(transport, operation, forbidden(`${protocol}.${operation}`));
  }
  return { calls };
}

function docxBuffer() {
  const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const p = text => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  const row = values => `<w:tr>${values.map(value => `<w:tc>${p(value)}</w:tc>`).join('')}</w:tr>`;
  const entries = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '</Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + `<Relationship Id="rIdDocument" Type="${r}/officeDocument" Target="word/document.xml"/>`
      + '</Relationships>',
    'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?>'
      + `<w:document xmlns:w="${w}" xmlns:r="${r}"><w:body>`
      + p('知识库升级验证 😀') + p('前后空格  保留')
      + '<w:p><w:hyperlink r:id="rIdExternal"><w:r><w:t>外部链接只保留文本</w:t></w:r></w:hyperlink></w:p>'
      + '<w:tbl>' + row(['姓名', '得分']) + row(['张三', '98.5']) + '</w:tbl>'
      + '</w:body></w:document>',
    'word/_rels/document.xml.rels': '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + `<Relationship Id="rIdExternal" Type="${r}/hyperlink" Target="http://127.0.0.1:9/never-fetch-docx" TargetMode="External"/>`
      + '</Relationships>',
  };
  // Store entries without compression: this fixture tests format compatibility,
  // while the existing security suite owns compression-budget rejection cases.
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, text]) => [name, strToU8(text)])), { level: 0 }));
}
