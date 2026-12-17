const assert = require('node:assert/strict');
const test = require('node:test');
const BinaryStream = require('../dist/cjs/common/binarystream').default;
const Light = require('../dist/cjs/parsers/mdlx/light').default;
const Model = require('../dist/cjs/parsers/mdlx/model').default;

function lightFixture(version, shadowIntensity = 0.25) {
  const byteLength = version >= 1200 ? 148 : 144;
  const buffer = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const name = Buffer.from('FixtureLight');

  view.setUint32(0, byteLength, true);
  view.setUint32(4, 96, true);
  bytes.set(name, 8);
  view.setInt32(88, 7, true);
  view.setInt32(92, -1, true);
  view.setUint32(96, 0x200, true);
  view.setUint32(100, 1, true);
  view.setFloat32(104, 80, true);
  view.setFloat32(108, 200, true);
  view.setFloat32(112, 0.5, true);
  view.setFloat32(116, 0.75, true);
  view.setFloat32(120, 1, true);
  view.setFloat32(124, 2, true);
  view.setFloat32(128, 1, true);
  view.setFloat32(132, 1, true);
  view.setFloat32(136, 1, true);
  view.setFloat32(140, 0, true);

  if (version >= 1200) {
    view.setFloat32(144, shadowIntensity, true);
  }

  return buffer;
}

test('v1200 light reads the shadow intensity before animation data', () => {
  const stream = new BinaryStream(lightFixture(1200, 0.4));
  const light = new Light();

  light.readMdx(stream, 1200);

  assert.equal(stream.index, 148);
  assert.equal(light.name, 'FixtureLight');
  assert.ok(Math.abs(light.shadowIntensity - 0.4) < 1e-6);
  assert.equal(light.animations.length, 0);
});

test('pre-v1200 light keeps its default without consuming another float', () => {
  const stream = new BinaryStream(lightFixture(1000));
  const light = new Light();

  light.readMdx(stream, 1000);

  assert.equal(stream.index, 144);
  assert.equal(light.shadowIntensity, 0.4);
});

test('v1200 light survives MDX and MDL model round trips', () => {
  const source = new Model();
  const light = new Light();

  source.version = 1200;
  light.name = 'RoundTripLight';
  light.shadowIntensity = 0.25;
  source.lights.push(light);

  const legacy = new Model();
  const legacyLight = new Light();

  legacy.version = 1000;
  legacyLight.name = light.name;
  legacyLight.shadowIntensity = light.shadowIntensity;
  legacy.lights.push(legacyLight);

  const mdx = source.saveMdx();
  const legacyMdx = legacy.saveMdx();
  const fromMdx = new Model();

  assert.equal(mdx.byteLength, legacyMdx.byteLength + 4);
  fromMdx.load(mdx);
  assert.equal(fromMdx.version, 1200);
  assert.ok(Math.abs(fromMdx.lights[0].shadowIntensity - 0.25) < 1e-6);

  const mdl = source.saveMdl();
  const fromMdl = new Model();

  assert.match(mdl, /ShadowIntensity 0\.25/);
  fromMdl.load(mdl);
  assert.equal(fromMdl.version, 1200);
  assert.equal(fromMdl.lights[0].shadowIntensity, 0.25);
});
