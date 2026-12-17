const assert = require('node:assert/strict');
const test = require('node:test');
const {
  buildHdSkinBonePalette,
  resolveHdSkinBoneIndex,
} = require('../dist/cjs/utils/mdlx/hdskin');
const { buildHdSkinData } = require('../dist/cjs/viewer/handlers/mdx/setupgeosets');
const ViewerGeoset = require('../dist/cjs/viewer/handlers/mdx/geoset').default;
const { buildPosedStl } = require('../dist/cjs/utils/mdlx/posedstl');

function identityMatrices(count) {
  const matrices = new Float32Array(count * 16);

  for (let matrix = 0; matrix < count; matrix++) {
    const offset = matrix * 16;

    matrices[offset] = 1;
    matrices[offset + 5] = 1;
    matrices[offset + 10] = 1;
    matrices[offset + 15] = 1;
  }

  return matrices;
}

function hdGeoset(skin, matrixGroups, matrixIndices) {
  return {
    faceTypeGroups: new Uint32Array([4]),
    faces: new Uint16Array([0, 1, 2]),
    lod: 0,
    materialId: 0,
    matrixGroups: new Uint32Array(matrixGroups),
    matrixIndices: new Uint32Array(matrixIndices),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    skin: new Uint8Array(skin),
    tangents: new Float32Array(),
    uvSets: [],
    vertexGroups: new Uint8Array(),
    vertices: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
  };
}

test('HD SKIN indices resolve through each geoset matrix palette', () => {
  const geoset = hdGeoset(
    [
      0, 1, 0, 0, 128, 127, 0, 0,
      1, 0, 0, 0, 255, 0, 0, 0,
      0, 0, 0, 0, 255, 0, 0, 0,
    ],
    [1, 1],
    [48, 256],
  );
  const palette = buildHdSkinBonePalette(geoset);
  const skin = buildHdSkinData(geoset, true);

  assert.deepEqual(Array.from(palette), [48, 256]);
  assert.equal(resolveHdSkinBoneIndex(palette, 0), 48);
  assert.equal(resolveHdSkinBoneIndex(palette, 1), 256);
  assert.equal(resolveHdSkinBoneIndex(palette, 9), 9);
  assert.ok(skin instanceof Uint16Array);
  assert.deepEqual(Array.from(skin.slice(0, 8)), [48, 256, 48, 48, 128 * 257, 127 * 257, 0, 0]);
  assert.equal(skin[8], 256);
  assert.equal(skin[12], 65535);
});

test('wide HD skin attributes retain 16-bit bones and exactly normalized weights', () => {
  const calls = [];
  const gl = {
    vertexAttribPointer(...args) {
      calls.push(args);
    },
  };
  const model = {
    bytesPerSkinElement: 2,
    geosetAnimations: [],
    skinDataType: 0x1403,
    viewer: { gl },
  };
  const geoset = new ViewerGeoset(model, 0, 0, 0, 0, 0, 128, 0, 3, 3, 4);

  geoset.bindSkin(gl, { a_bones: 3, a_weights: 4 });

  assert.deepEqual(calls, [
    [3, 4, 0x1403, false, 16, 128],
    [4, 4, 0x1403, true, 16, 136],
  ]);
  assert.equal((128 * 257) / 65535, 128 / 255);
});

test('posed STL skinning uses the same global palette bone as the viewport', () => {
  const geoset = hdGeoset(
    [
      0, 0, 0, 0, 255, 0, 0, 0,
      0, 0, 0, 0, 255, 0, 0, 0,
      0, 0, 0, 0, 255, 0, 0, 0,
    ],
    [1],
    [256],
  );
  const matrices = identityMatrices(300);

  matrices[256 * 16 + 12] = 10;

  const result = buildPosedStl(
    { geosets: [geoset] },
    {
      geosetColors: [],
      layerAlphas: [],
      model: { batches: [], bones: new Array(300) },
      worldMatrices: matrices,
      worldMatrix: identityMatrices(1),
    },
  );
  const view = new DataView(result.buffer);
  const positions = [];

  for (let vertex = 0; vertex < 3; vertex++) {
    const offset = 84 + 12 + vertex * 12;

    positions.push([
      view.getFloat32(offset, true),
      view.getFloat32(offset + 4, true),
      view.getFloat32(offset + 8, true),
    ]);
  }

  assert.equal(result.invalidSkinVertices, 0);
  assert.deepEqual(positions, [[10, 0, 0], [11, 0, 0], [10, 1, 0]]);
});
