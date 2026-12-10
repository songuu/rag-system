import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const requireProject = createRequire(import.meta.url);

test('Transformers RawImage decodes a PNG and preserves image operations through its own sharp dependency', { timeout: 20_000 }, async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('In-memory image processing must not download models or images.'); });
  const transformersEntry = requireProject.resolve('@xenova/transformers');
  const requireTransformers = createRequire(transformersEntry);
  const sharp = requireTransformers('sharp');
  const { RawImage } = await import(pathToFileURL(path.join(path.dirname(transformersEntry), 'utils/image.js')).href);
  const pixels = Uint8Array.from({ length: 4 * 4 * 4 }, (_, index) => {
    const pixel = Math.floor(index / 4);
    const x = pixel % 4, y = Math.floor(pixel / 4);
    return [40 + x * 50, 30 + y * 50, 10 + (x + y) * 20, 255][index % 4];
  });
  const png = await sharp(pixels, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer();
  const original = await RawImage.fromBlob(new Blob([png], { type: 'image/png' }));

  assertImage(original, 4, 4, 4);
  assert.deepEqual([...original.data], [...pixels]);
  const bilinear = await original.resize(8, 6, { resample: 'bilinear' });
  const lanczos = await original.resize(2, 3, { resample: 'lanczos' });
  assertImage(bilinear, 8, 6, 4);
  assertImage(lanczos, 2, 3, 4);
  const cropped = await original.crop([1, 1, 2, 2]);
  assertImage(cropped, 2, 2, 4);
  assert.deepEqual([...cropped.data], [
    90, 80, 50, 255, 140, 80, 70, 255,
    90, 130, 70, 255, 140, 130, 90, 255,
  ]);
  assertImage(original, 4, 4, 4);
});

test('ONNX generated ModelProto and TensorProto roundtrip using the protobuf runtime resolved by onnxruntime-web', () => {
  const requireTransformers = createRequire(requireProject.resolve('@xenova/transformers'));
  const requireOrtWeb = createRequire(requireTransformers.resolve('onnxruntime-web'));
  const onnxEntry = requireOrtWeb.resolve('onnx-proto');
  const requireOnnx = createRequire(onnxEntry);
  const { onnx } = requireOrtWeb('onnx-proto');
  const protobuf = requireOnnx('protobufjs/minimal');
  const tensor = onnx.TensorProto.fromObject({
    name: '权重', dataType: onnx.TensorProto.DataType.FLOAT,
    dims: ['2', '2'], floatData: [1.25, -2.5, 0, 9.75],
  });
  const model = onnx.ModelProto.fromObject({
    irVersion: '8', producerName: 'local-runtime-compatibility-test',
    modelVersion: '4294967333', opsetImport: [{ domain: '', version: '13' }],
    metadataProps: [{ key: '用途', value: '内存编解码，不运行模型' }],
    graph: {
      name: '内存兼容图', initializer: [tensor],
      node: [{ input: ['权重'], output: ['prediction'], opType: 'Identity' }],
      output: [{ name: 'prediction', type: { tensorType: { elemType: 1, shape: { dim: [{ dimValue: '2' }, { dimValue: '2' }] } } } }],
    },
  });

  assert.equal(onnx.TensorProto.verify(tensor), null);
  assert.equal(onnx.ModelProto.verify(model), null);
  const writer = onnx.ModelProto.encode(model);
  assert.ok(writer instanceof protobuf.Writer, 'the generated schema must use its real upstream protobuf runtime');
  const decoded = onnx.ModelProto.decode(writer.finish());
  assert.equal(decoded.irVersion.toString(), '8');
  assert.equal(decoded.modelVersion.toString(), '4294967333');
  assert.equal(decoded.graph.name, '内存兼容图');
  assert.deepEqual(decoded.graph.node[0].input, ['权重']);
  assert.deepEqual(decoded.graph.node[0].output, ['prediction']);
  assert.equal(decoded.graph.node[0].opType, 'Identity');
  assert.deepEqual(decoded.graph.initializer[0].floatData, [1.25, -2.5, 0, 9.75]);
  assert.deepEqual(decoded.graph.initializer[0].dims.map(value => value.toString()), ['2', '2']);
  assert.equal(decoded.metadataProps[0].value, '内存编解码，不运行模型');
  const decodedTensor = onnx.TensorProto.decode(onnx.TensorProto.encode(tensor).finish());
  assert.equal(decodedTensor.name, '权重');
  assert.equal(decodedTensor.dataType, onnx.TensorProto.DataType.FLOAT);
  assert.deepEqual(decodedTensor.floatData, [1.25, -2.5, 0, 9.75]);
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

function assertImage(image, width, height, channels) {
  assert.deepEqual(image.size, [width, height]);
  assert.equal(image.channels, channels);
  assert.equal(image.data.length, width * height * channels);
  assert.ok([...image.data].every(value => Number.isInteger(value) && value >= 0 && value <= 255));
}

function parquetDependency() {
  const requireMilvus = createRequire(requireProject.resolve('@zilliz/milvus2-sdk-node'));
  return createRequire(requireMilvus.resolve('@dsnp/parquetjs'));
}
