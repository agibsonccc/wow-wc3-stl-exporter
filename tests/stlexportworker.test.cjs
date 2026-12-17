const assert = require('node:assert/strict');
const test = require('node:test');
const { buildDetailedPosedStl, buildPosedStl } = require('../dist/cjs/utils/mdlx/posedstl');
const { executeStlExportPayload } = require('../dist/cjs/utils/mdlx/stlexportexecute');
const { createStlExportPayload } = require('../dist/cjs/utils/mdlx/stlexportpayload');

function fixture() {
  const geoset = {
    faceTypeGroups: new Uint32Array([4]),
    faces: new Uint16Array([0, 1, 2, 0, 2, 3]),
    lod: 0,
    materialId: 0,
    matrixGroups: new Uint32Array(),
    matrixIndices: new Uint32Array(),
    normals: new Float32Array([
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
    ]),
    skin: new Uint8Array(),
    uvSets: [new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])],
    vertexGroups: new Uint8Array(),
    vertices: new Float32Array([
      0, 0, 0,
      1, 0, 0,
      1, 1, 0,
      0, 1, 0,
    ]),
  };
  const parser = { geosets: [geoset] };
  const worldMatrix = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    4, 5, 6, 1,
  ]);
  const instance = {
    geosetColors: [new Float32Array([1, 1, 1, 1])],
    layerAlphas: [],
    model: { batches: [], bones: [] },
    worldMatrices: null,
    worldMatrix,
  };

  return { instance, parser };
}

function bytes(buffer) {
  return Buffer.from(buffer);
}

test('structured-cloned worker payload preserves the exact posed STL', () => {
  const { instance, parser } = fixture();
  const expected = buildPosedStl(parser, instance, 'worker fixture');
  const payload = createStlExportPayload(parser, instance, null, 'worker fixture');

  // The live instance can continue changing after the click; the worker must
  // retain the frozen matrix captured in the payload.
  instance.worldMatrix[12] = 100;

  const actual = executeStlExportPayload(structuredClone(payload));

  assert.equal(actual.triangleCount, expected.triangleCount);
  assert.deepEqual(bytes(actual.buffer), bytes(expected.buffer));
});

test('structured-cloned worker payload preserves detailed subdivision output', () => {
  const { instance, parser } = fixture();
  const options = {
    baseSubdivisionPasses: 2,
    materialDetails: new Map(),
    maximumTriangles: 1000,
    printMinimumThicknessMm: 0,
    refinementMaximumTriangles: 1000,
    reliefDepth: 0,
    smoothFactor: 1,
    smoothingPasses: 0,
  };
  const expected = buildDetailedPosedStl(parser, instance, options, 'worker detailed fixture');
  const payload = createStlExportPayload(parser, instance, options, 'worker detailed fixture');
  const actual = executeStlExportPayload(structuredClone(payload));

  assert.equal(actual.baseSubdivisionPasses, expected.baseSubdivisionPasses);
  assert.equal(actual.triangleCount, expected.triangleCount);
  assert.deepEqual(bytes(actual.buffer), bytes(expected.buffer));
});

test('structured-cloned worker payload preserves physical resin defaults', () => {
  const { instance, parser } = fixture();
  const options = {
    baseSubdivisionPasses: 0,
    materialDetails: new Map(),
    maximumTriangles: 1000,
    printFinalHeightMm: 75,
    printBroadSheetThicknessMm: 0.5,
    printMinimumThicknessMm: 0.4,
    printSheetThicknessMm: 0.4,
    refinementMaximumTriangles: 1000,
    reliefDepth: 0,
    smoothFactor: 0,
    smoothingPasses: 0,
  };
  const expected = buildDetailedPosedStl(parser, instance, options, 'worker resin fixture');
  const payload = createStlExportPayload(parser, instance, options, 'worker resin fixture');
  const actual = executeStlExportPayload(structuredClone(payload));

  assert.equal(actual.printFinalHeightMm, 75);
  assert.equal(actual.printBroadSheetThicknessMm, 0.5);
  assert.equal(actual.printMinimumThicknessMm, 0.4);
  assert.equal(actual.printSheetThicknessMm, 0.4);
  assert.equal(actual.printScale, expected.printScale);
  assert.equal(actual.triangleCount, expected.triangleCount);
  assert.deepEqual(bytes(actual.buffer), bytes(expected.buffer));
});
