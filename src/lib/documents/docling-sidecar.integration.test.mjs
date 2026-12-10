import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { createDoclingParser } = await import('./layout-parser.ts');
const { chunkParsedDocument } = await import('./chunking-profile.ts');
const { selectCitationPageRegions } = await import('../rag/citations/page-regions.ts');
const endpoint = process.env.RAG_DOCLING_TEST_ENDPOINT;
const revision = process.env.RAG_DOCLING_TEST_REVISION;

test('real isolated Docling sidecar accepts synthetic layout and OCR fixtures', {
  skip: !endpoint, timeout: 180000,
}, async t => {
  const url = new URL(endpoint);
  assert.equal(url.protocol, 'http:');
  assert.ok(['127.0.0.1', '[::1]'].includes(url.hostname), 'Tests send synthetic fixtures only to an explicit loopback sidecar.');
  assert.equal(url.pathname, '/'); assert.equal(url.search, ''); assert.equal(url.hash, '');
  assert.equal(url.username, ''); assert.equal(url.password, '');
  assert.match(revision ?? '', /^sha256:[a-f0-9]{64}$/);
  const fixtureRoot = process.env.RAG_DOCLING_TEST_FIXTURE_ROOT
    ? pathToFileURL(path.resolve(process.env.RAG_DOCLING_TEST_FIXTURE_ROOT) + path.sep)
    : new URL('./fixtures/docling-smoke/', import.meta.url);
  const layout = await readFile(new URL('layout.pdf', fixtureRoot));
  const scan = await readFile(new URL('scan.pdf', fixtureRoot));
  const manifest = JSON.parse(await readFile(new URL('manifest.json', fixtureRoot), 'utf8'));
  for (const [name, bytes] of [['layout', layout], ['scan', scan]]) {
    assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest[name].sha256);
  }
  const parser = createDoclingParser({ endpoint, revision });
  const input = (fileName, bytes) => ({ fileName, bytes, signal: new AbortController().signal });
  let parsed;
  await t.test('real text/table conversion retains exact slices, page dimensions and usable bounding boxes', async () => {
    parsed = await parser.parse(input('layout.pdf', layout));
    assert.equal(parsed.parserVersion, revision); assert.equal(parsed.pageCount, 1);
    assert.equal(parsed.ocrState, 'not-requested');
    assert.match(parsed.content, /ALPHA evidence code is 7319/);
    assert.ok(parsed.blocks.some(block => block.blockType === 'table' && /8420/.test(block.text)));
    for (const block of parsed.blocks) {
      assert.equal(parsed.content.slice(block.sourceStartOffset, block.sourceEndOffset), block.text);
      assert.equal(block.pageNumber, 1); assert.deepEqual(block.pageSize, [612, 792]);
      assert.equal(block.boundingBox?.length, 4);
      assert.ok(['TOPLEFT', 'BOTTOMLEFT'].includes(block.coordinateOrigin));
    }
  });
  await t.test('all five layout chunk profiles are deterministic canonical source slices', async () => {
    assert.ok(parsed, 'Conversion must succeed before chunk validation.');
    const independent = await parser.parse(input('layout.pdf', layout));
    for (const profile of ['general', 'heading', 'table-row', 'page', 'one']) {
      const options = { profile, chunkSize: 300, chunkOverlap: 20 };
      const before = await chunkParsedDocument(parsed, options), after = await chunkParsedDocument(independent, options);
      assert.deepEqual(before, after);
      assert.ok(before.chunks.length > 0);
      for (const chunk of before.chunks) assert.equal(parsed.content.slice(chunk.startOffset, chunk.endOffset), chunk.content);
    }
  });
  await t.test('real bbox projects into the known marker area of the generated PDF', () => {
    const marker = parsed.blocks.find(block => block.text.includes('ALPHA evidence code is 7319'));
    assert.ok(marker);
    const region = selectCitationPageRegions([{ ...marker, startOffset: marker.sourceStartOffset, endOffset: marker.sourceEndOffset }],
      marker.sourceStartOffset, marker.sourceEndOffset);
    assert.equal(region?.pageNumber, 1); assert.equal(region.boxes.length, 1);
    const box = region.boxes[0];
    assert.ok(box.left * 612 >= 50 && box.left * 612 <= 60);
    assert.ok(box.top * 792 >= 80 && box.top * 792 <= 110);
    assert.ok(box.width > 0 && box.height > 0 && box.left + box.width <= 1 && box.top + box.height <= 1);
  });
  await t.test('image-only PDF explicitly requires OCR when disabled', async () => {
    await assert.rejects(parser.parse(input('scan.pdf', scan)), error => error.code === 'DOCUMENT_OCR_REQUIRED');
  });
  await t.test('opted-in real OCR reads the synthetic marker without inventing verified OCR state', async () => {
    const ocr = createDoclingParser({ endpoint, revision, ocrEnabled: true });
    const result = await ocr.parse(input('scan.pdf', scan));
    assert.equal(result.ocrState, 'requested'); assert.equal(result.pageCount, 1);
    assert.match(result.content, /7319/);
    assert.match(result.content, /SCANNED.*ALPHA/i);
    for (const block of result.blocks) assert.equal(result.content.slice(block.sourceStartOffset, block.sourceEndOffset), block.text);
  });
  await t.test('malformed PDF and caller cancellation fail without a successful document', async () => {
    await assert.rejects(parser.parse(input('broken.pdf', Buffer.from('%PDF-1.4\ninvalid document'))), error => error.code === 'DOCUMENT_SOURCE_INVALID');
    const controller = new AbortController(); controller.abort();
    await assert.rejects(parser.parse({ ...input('layout.pdf', layout), signal: controller.signal }));
  });
});
