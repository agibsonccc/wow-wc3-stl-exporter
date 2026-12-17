const assert = require('node:assert/strict');
const test = require('node:test');
const {
  buildStlCoverageImportance,
  fuseStlSurfaceGuideSigned,
} = require('../dist/cjs/utils/mdlx/stldetail');
const { buildDetailedPosedStl } = require('../dist/cjs/utils/mdlx/posedstl');

const identity = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

const instance = {
  geosetColors: [],
  layerAlphas: [],
  model: { batches: [], bones: [] },
  worldMatrices: null,
  worldMatrix: identity,
};

test('coverage importance marks both sides of an alpha-cut boundary', () => {
  const pixels = new Float32Array([
    1, 1, 0, 0,
    1, 1, 0, 0,
  ]);
  const result = buildStlCoverageImportance(pixels, 4, 2, false, false);

  assert.equal(result.edgePixels, 4);
  assert.deepEqual(Array.from(result.importancePixels), [
    0, 255, 255, 0,
    0, 255, 255, 0,
  ]);
});

test('coverage importance honors repeated texture seams', () => {
  const pixels = new Float32Array([1, 1, 0, 0]);
  const clamped = buildStlCoverageImportance(pixels, 4, 1, false, false);
  const wrapped = buildStlCoverageImportance(pixels, 4, 1, true, false);

  assert.equal(clamped.edgePixels, 2);
  assert.deepEqual(Array.from(wrapped.importancePixels), [255, 255, 255, 255]);
});

test('surface detail favors directional fibers over isotropic skin-scale noise', () => {
  const width = 48;
  const height = 32;
  const pixelCount = width * height;
  const normalXYPixels = new Uint8Array(pixelCount * 2);
  const pixels = new Float32Array(pixelCount);
  const edgeMagnitude = new Float32Array(pixelCount);
  const broadEdgeMagnitude = new Float32Array(pixelCount);
  const directionX = new Int8Array(pixelCount);
  const directionY = new Int8Array(pixelCount);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      let nx;
      let ny;

      pixels[index] = (x + y) % 2 ? 1 : -1;

      if (x < 22) {
        // Sign changes across a fiber ridge, but its axis remains coherent.
        nx = x % 2 ? 0.6 : -0.6;
        ny = 0;
      } else {
        // Equal horizontal/vertical energy represents unstructured pores.
        nx = (x + y) % 2 ? 0.6 : 0;
        ny = (x + y) % 2 ? 0 : 0.6;
      }

      normalXYPixels[index * 2] = Math.round((nx + 1) * 0.5 * 255);
      normalXYPixels[index * 2 + 1] = Math.round((ny + 1) * 0.5 * 255);
      directionX[index] = 127;

      // Two confirmed vertical details make the diffuse guide valid without
      // influencing either measurement region below.
      if (x === 23 || x === 26) {
        edgeMagnitude[index] = 1;
        broadEdgeMagnitude[index] = 1;
        normalXYPixels[index * 2] = 230;
        normalXYPixels[index * 2 + 1] = 128;
      }
    }
  }

  const result = fuseStlSurfaceGuideSigned({
    height,
    normalXYPixels,
    normalYSign: 1,
    pixels,
    sourceHeight: height,
    sourceWidth: width,
    width,
    wrapS: false,
    wrapT: false,
  }, {
    broadEdgeMagnitude,
    directionX,
    directionY,
    edgeMagnitude,
    height,
    sourceHeight: height,
    sourceWidth: width,
    width,
    wrapS: false,
    wrapT: false,
  });
  let fiberMagnitude = 0;
  let noiseMagnitude = 0;
  let samples = 0;

  for (let y = 5; y + 5 < height; y++) {
    for (let offset = 0; offset < 10; offset++) {
      fiberMagnitude += Math.abs(result.pixels[y * width + 5 + offset]);
      noiseMagnitude += Math.abs(result.pixels[y * width + 33 + offset]);
      samples += 1;
    }
  }

  fiberMagnitude /= samples;
  noiseMagnitude /= samples;

  assert.ok(result.guidedEdgePixels > 0);
  assert.ok(fiberMagnitude > noiseMagnitude * 1.8,
    `directional ${fiberMagnitude} should remain stronger than isotropic ${noiseMagnitude}`);
  assert.ok(noiseMagnitude < 0.5, 'skin-scale noise should be materially attenuated');
});

test('surface detail rejects short locally aligned grain that changes direction regionally', () => {
  const width = 96;
  const height = 48;
  const pixelCount = width * height;
  const normalXYPixels = new Uint8Array(pixelCount * 2);
  const pixels = new Float32Array(pixelCount);
  const edgeMagnitude = new Float32Array(pixelCount);
  const broadEdgeMagnitude = new Float32Array(pixelCount);
  const directionX = new Int8Array(pixelCount);
  const directionY = new Int8Array(pixelCount);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      let nx = x % 2 ? 0.65 : -0.65;
      let ny = 0;

      pixels[index] = (x + y) % 2 ? 1 : -1;

      if (x > 52 && (Math.floor((x - 53) / 6) + Math.floor(y / 6)) % 2) {
        // Each small patch is coherent by itself, like the clustered scratches
        // in a bone/skin normal map, but adjacent patches rotate by 90 degrees.
        nx = 0;
        ny = y % 2 ? 0.65 : -0.65;
      }

      normalXYPixels[index * 2] = Math.round((nx + 1) * 0.5 * 255);
      normalXYPixels[index * 2 + 1] = Math.round((ny + 1) * 0.5 * 255);
      directionX[index] = 127;

      // Supply enough isolated confirmed guide pixels to enable fusion without
      // overlapping either measurement region.
      if (x === 47 || x === 50) {
        edgeMagnitude[index] = 1;
        broadEdgeMagnitude[index] = 1;
        normalXYPixels[index * 2] = 230;
        normalXYPixels[index * 2 + 1] = 128;
      }
    }
  }

  const result = fuseStlSurfaceGuideSigned({
    height,
    normalXYPixels,
    normalYSign: 1,
    pixels,
    sourceHeight: height,
    sourceWidth: width,
    width,
    wrapS: false,
    wrapT: false,
  }, {
    broadEdgeMagnitude,
    directionX,
    directionY,
    edgeMagnitude,
    height,
    sourceHeight: height,
    sourceWidth: width,
    width,
    wrapS: false,
    wrapT: false,
  });
  let longFiberMagnitude = 0;
  let clusteredGrainMagnitude = 0;
  let samples = 0;

  for (let y = 10; y < 38; y++) {
    for (let offset = 0; offset < 20; offset++) {
      longFiberMagnitude += Math.abs(result.pixels[y * width + 10 + offset]);
      clusteredGrainMagnitude += Math.abs(result.pixels[y * width + 64 + offset]);
      samples += 1;
    }
  }

  longFiberMagnitude /= samples;
  clusteredGrainMagnitude /= samples;

  assert.ok(result.guidedEdgePixels > 0);
  assert.ok(longFiberMagnitude > clusteredGrainMagnitude * 2,
    `long fibers ${longFiberMagnitude} should remain stronger than clustered grain ${clusteredGrainMagnitude}`);
  assert.ok(clusteredGrainMagnitude < 0.5,
    'regionally inconsistent bone/skin grain should be materially attenuated');
});

test('alpha-cut boundaries receive adaptive geometry without refining the opaque background', () => {
  const width = 32;
  const height = 32;
  const pixels = new Float32Array(width * height);

  // An opaque cloth panel ending in three narrow, tapered fur tufts.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let opaque = y < 16;

      for (const center of [5, 16, 26]) {
        const halfWidth = Math.max(0, 4 - Math.floor((y - 16) / 3));

        if (y >= 16 && y <= 27 && Math.abs(x - center) <= halfWidth) opaque = true;
      }

      pixels[y * width + x] = opaque ? 1 : 0;
    }
  }

  const importance = buildStlCoverageImportance(pixels, width, height, false, false);
  const coverage = {
    coverageEdgePixels: importance.edgePixels,
    coverageMaximum: 1,
    coverageMinimum: 0,
    height,
    importancePixels: importance.importancePixels,
    pixels,
    sourceHeight: height,
    sourceWidth: width,
    width,
    wrapS: false,
    wrapT: false,
  };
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
  const result = buildDetailedPosedStl({ geosets: [geoset] }, instance, {
    baseSubdivisionPasses: 0,
    materialDetails: new Map([[0, { coordId: 0, coverage }]]),
    maximumTriangles: 120000,
    refinementMaximumTriangles: 120000,
    reliefDepth: 0,
    smoothFactor: 0,
    smoothingPasses: 0,
  });

  assert.ok(result.alphaCutTriangles > 0);
  assert.ok(result.refinementPasses > 0);
  assert.ok(result.coreTexelPitch <= 1.5 + 1e-9);
  assert.equal(result.featureBudgetLimited, false);
  assert.ok(result.candidateTriangleCount < 120000,
    'coverage-only refinement should stop after resolving the cutout boundary');
});

test('physical print prep contour-clips alpha cards into a shellable surface', () => {
  const coverage = {
    height: 2,
    pixels: new Float32Array([
      1, 0,
      1, 0,
    ]),
    width: 2,
    wrapS: false,
    wrapT: false,
  };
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
      25, 0, 0,
      25, 25, 0,
      0, 25, 0,
    ]),
  };
  const result = buildDetailedPosedStl({ geosets: [geoset] }, instance, {
    baseSubdivisionPasses: 0,
    materialDetails: new Map([[0, { coordId: 0, coverage }]]),
    maximumTriangles: 1000,
    printBroadSheetThicknessMm: 0.5,
    printMinimumThicknessMm: 0.4,
    printSheetThicknessMm: 0.4,
    refinementMaximumTriangles: 1000,
    reliefDepth: 0,
    smoothFactor: 0,
    smoothingPasses: 0,
  });

  assert.ok(result.alphaCutTriangles > 0);
  assert.equal(result.printPrepSolidifiedOpenComponents, 1);
  assert.equal(result.printPrepBroadOpenComponents, 1,
    'the clipped half-card should inherit the intact broad-cloth classification');
  assert.equal(result.printPrepAmbiguousComponents, 0);
  assert.equal(result.printPrepNonManifoldComponents, 0);
});

test('physical print prep separates alpha tufts that meet at only one sample', () => {
  const coverage = {
    height: 1,
    pixels: new Float32Array([1]),
    width: 1,
    wrapS: false,
    wrapT: false,
  };
  const geoset = {
    faceTypeGroups: new Uint32Array([4]),
    faces: new Uint16Array([0, 1, 2, 3, 4, 5]),
    lod: 0,
    materialId: 0,
    matrixGroups: new Uint32Array(),
    matrixIndices: new Uint32Array(),
    normals: new Float32Array([
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
    ]),
    skin: new Uint8Array(),
    uvSets: [new Float32Array([
      0, 0,
      0, 0,
      0, 0,
      0, 0,
      0, 0,
      0, 0,
    ])],
    vertexGroups: new Uint8Array(),
    vertices: new Float32Array([
      0, 0, 0,
      25, 0, 0,
      0, 25, 0,
      0, 0, 0,
      -25, 0, 0,
      0, -25, 0,
    ]),
  };
  const result = buildDetailedPosedStl({ geosets: [geoset] }, instance, {
    baseSubdivisionPasses: 0,
    materialDetails: new Map([[0, { coordId: 0, coverage }]]),
    maximumTriangles: 1000,
    printBroadSheetThicknessMm: 0.5,
    printMinimumThicknessMm: 0.4,
    printSheetThicknessMm: 0.4,
    refinementMaximumTriangles: 4,
    reliefDepth: 0,
    smoothFactor: 0,
    smoothingPasses: 0,
  });

  assert.ok(result.alphaSplitBoundaryVertices > 0,
    'point-connected alpha tufts must be separated before shelling');
  assert.equal(result.printPrepAmbiguousComponents, 0);
  assert.equal(result.printPrepNonManifoldComponents, 0);
  assert.ok(result.printPrepSolidifiedOpenComponents > 1,
    'the separated tufts should become independent watertight shells');
});
