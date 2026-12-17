import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Writable } from 'node:stream';
import test from 'node:test';
import { AutoTokenizer } from '../rag/local-tokenizer.ts';

const requireProject = createRequire(import.meta.url);

test('Sharp encodes, decodes, resizes, and crops PNG images offline through the installed native binding', { timeout: 20_000 }, async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('In-memory image processing must not download models or images.'); });
  const sharp = requireProject('sharp');
  const pixels = Uint8Array.from({ length: 4 * 4 * 4 }, (_, index) => {
    const pixel = Math.floor(index / 4);
    const x = pixel % 4, y = Math.floor(pixel / 4);
    return [40 + x * 50, 30 + y * 50, 10 + (x + y) * 20, 255][index % 4];
  });
  const png = await sharp(pixels, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer();
  const decoded = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  assert.equal(decoded.info.width, 4);
  assert.equal(decoded.info.height, 4);
  assert.equal(decoded.info.channels, 4);
  assert.deepEqual([...decoded.data], [...pixels]);

  const resized = await sharp(png).resize(8, 6, { kernel: 'lanczos3' }).raw().toBuffer({ resolveWithObject: true });
  assert.equal(resized.info.width, 8);
  assert.equal(resized.info.height, 6);

  const cropped = await sharp(png).extract({ left: 1, top: 1, width: 2, height: 2 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(cropped.info.width, 2);
  assert.equal(cropped.info.height, 2);
  assert.deepEqual([...cropped.data], [
    90, 80, 50, 255, 140, 80, 70, 255,
    90, 130, 70, 255, 140, 130, 90, 255,
  ]);
});

test('Local offline tokenizer operates without @xenova/transformers or ONNX runtime downloads', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Local tokenizer must never touch the network.'); });
  const tokenizer = await AutoTokenizer.from_pretrained('Xenova/bert-base-multilingual-cased');
  const ids = tokenizer.encode('知识库测试 test', { add_special_tokens: true });
  assert.equal(ids[0], 101);
  assert.equal(ids.at(-1), 102);
  const decoded = tokenizer.decode(ids, { skip_special_tokens: true });
  assert.match(decoded, /知识库测试/);
});

test('Milvus Parquet dependency writes and reads UTF8, null and INT64 through its actual thrift runtime', async (t) => {
  const requireParquet = parquetDependency();
  const { ParquetSchema, ParquetWriter, ParquetReader } = requireParquet('./parquet.js');
  const chunks = [];
  const output = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  t.after(() => output.destroy());
  const schema = new ParquetSchema({
    name: { type: 'UTF8' }, note: { type: 'UTF8', optional: true }, count: { type: 'INT64' },
  });
  const writer = await ParquetWriter.openStream(schema, output, { rowGroupSize: 2, pageSize: 2 });
  try {
    await writer.appendRow({ name: '中文 😀', note: '第一行', count: 9007199254740993n });
    await writer.appendRow({ name: '空值', note: null, count: -5n });
    await writer.appendRow({ name: '零', note: '', count: 0n });
  } finally { await writer.close(); }
  const buffer = Buffer.concat(chunks);
  assert.equal(buffer.subarray(0, 4).toString(), 'PAR1');
  assert.equal(buffer.subarray(-4).toString(), 'PAR1');
  const reader = await ParquetReader.openBuffer(buffer);
  try {
    const cursor = reader.getCursor();
    const rows = [];
    for (let index = 0; index < 3; index++) rows.push(await cursor.next());
    assert.equal(await cursor.next(), null, 'the cursor must end after the three fixture records');
    assert.deepEqual(rows, [
      { name: '中文 😀', note: '第一行', count: 9007199254740993n },
      { name: '空值', note: null, count: -5n },
      { name: '零', note: '', count: 0n },
    ]);
  } finally { await reader.close(); }
});

test('Parquet compact PageLocation serialization consumes the exact payload at a nonzero offset', () => {
  const requireParquet = parquetDependency();
  const { serializeThrift, decodeThrift } = requireParquet('./lib/util');
  const { PageLocation } = requireParquet('./gen-nodejs/parquet_types');
  const thrift = requireParquet('thrift');
  const original = new PageLocation({
    offset: new thrift.Int64(4294967333), compressed_page_size: 321,
    first_row_index: new thrift.Int64(2147483651),
  });
  const payload = serializeThrift(original);
  const prefix = Buffer.from([0xff, 0x00, 0x7f]);
  const framed = Buffer.concat([prefix, payload, Buffer.from([0xaa, 0xbb])]);
  const decoded = new PageLocation();
  const consumed = decodeThrift(decoded, framed, prefix.length);

  assert.equal(consumed, payload.length);
  assert.equal(decoded.offset.toString(), '4294967333');
  assert.equal(decoded.compressed_page_size, 321);
  assert.equal(decoded.first_row_index.toString(), '2147483651');
  assert.deepEqual(serializeThrift(decoded), payload);
  assert.deepEqual(framed.subarray(0, prefix.length), prefix);
});

function parquetDependency() {
  const requireMilvus = createRequire(requireProject.resolve('@zilliz/milvus2-sdk-node'));
  for (const pkg of ['@shanghaikid/parquetjs', '@dsnp/parquetjs']) {
    try {
      return createRequire(requireMilvus.resolve(pkg));
    } catch {
      // Try next parquet package name across Milvus SDK versions.
    }
  }
  throw new Error('Unable to resolve Milvus Parquet dependency.');
}
