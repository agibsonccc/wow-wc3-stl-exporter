const assert = require('node:assert/strict');
const test = require('node:test');
const { DdsImage, FOURCC_DXT1 } = require('../dist/cjs/parsers/dds/image');

function npotDxt1Fixture() {
  // 8x6 -> 4x3 -> 2x1 uses 32, 8, and 8 bytes of BC1 blocks.
  const buffer = new ArrayBuffer(128 + 48);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  view.setUint32(0, 0x20534444, true);
  view.setUint32(8, 0x20000, true);
  view.setUint32(12, 6, true);
  view.setUint32(16, 8, true);
  view.setUint32(28, 3, true);
  view.setUint32(80, 0x4, true);
  view.setUint32(84, FOURCC_DXT1, true);
  bytes.fill(0x11, 128, 160);
  bytes.fill(0x22, 160, 168);
  bytes.fill(0x33, 168, 176);

  return buffer;
}

test('NPOT DDS mipmaps use block-rounded sizes and integer dimensions', () => {
  const image = new DdsImage();

  image.load(npotDxt1Fixture());

  assert.deepEqual(image.mipmapWidths, [8, 4, 2]);
  assert.deepEqual(image.mipmapHeights, [6, 3, 1]);
  assert.deepEqual(image.mipmapDatas.map((data) => data.byteLength), [32, 8, 8]);
  assert.deepEqual(image.mipmapDatas.map((data) => data[0]), [0x11, 0x22, 0x33]);
});
