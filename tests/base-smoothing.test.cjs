const assert = require('node:assert/strict');
const test = require('node:test');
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

function geoset(vertices, normals, faces) {
  return {
    faceTypeGroups: new Uint32Array([4]),
    faces: new Uint16Array(faces),
    lod: 0,
    materialId: 0,
    matrixGroups: new Uint32Array(),
    matrixIndices: new Uint32Array(),
    normals: new Float32Array(normals),
    skin: new Uint8Array(),
    uvSets: [],
    vertexGroups: new Uint8Array(),
    vertices: new Float32Array(vertices),
  };
}

function exportShape(modelGeosets, passes, maximumTriangles = 100000, printMinimumThicknessMm = 0, printFinalHeightMm = 0) {
  return buildDetailedPosedStl({ geosets: modelGeosets }, instance, {
    baseSubdivisionPasses: passes,
    materialDetails: new Map(),
    maximumTriangles,
    printFinalHeightMm,
    printMinimumThicknessMm,
    reliefDepth: 0,
    smoothFactor: 1,
    smoothingPasses: 0,
  });
}

function stlPositions(result) {
  const view = new DataView(result.buffer);
  const positions = [];
  let offset = 84;

  for (let triangle = 0; triangle < result.triangleCount; triangle++, offset += 50) {
    for (let corner = 0; corner < 3; corner++) {
      positions.push([
        view.getFloat32(offset + 12 + corner * 12, true),
        view.getFloat32(offset + 16 + corner * 12, true),
        view.getFloat32(offset + 20 + corner * 12, true),
      ]);
    }
  }

  return positions;
}

function positionKey(point) {
  return point.join(',');
}

function edgeKey(a, b) {
  const keyA = positionKey(a);
  const keyB = positionKey(b);

  return keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
}

function stlFaces(result) {
  const view = new DataView(result.buffer);
  const faces = [];
  let offset = 84;

  for (let triangle = 0; triangle < result.triangleCount; triangle++, offset += 50) {
    const normal = [
      view.getFloat32(offset, true),
      view.getFloat32(offset + 4, true),
      view.getFloat32(offset + 8, true),
    ];
    const vertices = [];

    for (let corner = 0; corner < 3; corner++) {
      vertices.push([
        view.getFloat32(offset + 12 + corner * 12, true),
        view.getFloat32(offset + 16 + corner * 12, true),
        view.getFloat32(offset + 20 + corner * 12, true),
      ]);
    }

    faces.push({ normal, vertices });
  }

  return faces;
}

function stlEdgeAnalysis(result) {
  const edges = new Map();

  for (const face of stlFaces(result)) {
    for (let edge = 0; edge < 3; edge++) {
      const a = face.vertices[edge];
      const b = face.vertices[(edge + 1) % 3];
      const key = edgeKey(a, b);
      let record = edges.get(key);

      if (!record) {
        record = { a, b, normals: [] };
        edges.set(key, record);
      }

      record.normals.push(face.normal);
    }
  }

  const chordErrors = [];
  let boundaryEdges = 0;
  let nonManifoldEdges = 0;

  for (const record of edges.values()) {
    if (record.normals.length === 1) {
      boundaryEdges += 1;
    } else if (record.normals.length === 2) {
      const dot = Math.max(-1, Math.min(1,
        record.normals[0][0] * record.normals[1][0]
          + record.normals[0][1] * record.normals[1][1]
          + record.normals[0][2] * record.normals[1][2],
      ));
      const angle = Math.acos(dot);

      if (angle < Math.PI * 75 / 180) {
        const length = Math.hypot(
          record.b[0] - record.a[0],
          record.b[1] - record.a[1],
          record.b[2] - record.a[2],
        );

        chordErrors.push(length * 0.5 * Math.tan(angle * 0.25));
      }
    } else {
      nonManifoldEdges += 1;
    }
  }

  return { boundaryEdges, chordErrors, nonManifoldEdges };
}

function curvedCylinder(radius, halfHeight, segments = 6) {
  const vertices = [];
  const normals = [];
  const faces = [];

  for (const z of [-halfHeight, halfHeight]) {
    for (let segment = 0; segment < segments; segment++) {
      const angle = segment * Math.PI * 2 / segments;
      const x = Math.cos(angle);
      const y = Math.sin(angle);

      vertices.push(x * radius, y * radius, z);
      normals.push(x, y, 0);
    }
  }

  for (let segment = 0; segment < segments; segment++) {
    const next = (segment + 1) % segments;
    const a = segment;
    const b = next;
    const c = segments + next;
    const d = segments + segment;

    faces.push(a, b, c, a, c, d);
  }

  return geoset(vertices, normals, faces);
}

function curvedApron(radius = 80) {
  const angles = [0, 18, 36, 54, 72, 90].map((angle) => angle * Math.PI / 180);
  const rows = [-40, 0, 40];
  const vertices = [];
  const normals = [];
  const faces = [];

  for (const z of rows) {
    for (const angle of angles) {
      const x = Math.cos(angle);
      const y = Math.sin(angle);

      vertices.push(x * radius, y * radius, z);
      normals.push(x, y, 0);
    }
  }

  for (let row = 0; row + 1 < rows.length; row++) {
    for (let column = 0; column + 1 < angles.length; column++) {
      const a = row * angles.length + column;
      const b = a + 1;
      const d = (row + 1) * angles.length + column;
      const c = d + 1;

      faces.push(a, b, c, a, c, d);
    }
  }

  return geoset(vertices, normals, faces);
}

function planarGrid(size = 27, origin = 200) {
  const vertices = [];
  const normals = [];
  const faces = [];

  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      vertices.push(origin + column, 0, origin + row);
      normals.push(0, 1, 0);
    }
  }

  for (let row = 0; row + 1 < size; row++) {
    for (let column = 0; column + 1 < size; column++) {
      const a = row * size + column;
      const b = a + 1;
      const d = (row + 1) * size + column;
      const c = d + 1;

      faces.push(a, d, c, a, c, b);
    }
  }

  return geoset(vertices, normals, faces);
}

function broadOrganicCylinder(seed, segments = 8, rows = 6) {
  const vertices = [];
  const normals = [];
  const faces = [];
  let state = seed;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const radii = [];
  const twists = [];
  const heights = [];

  for (let row = 0; row < rows; row++) {
    radii.push(7 + random() * 5);
    twists.push((random() - 0.5) * 0.5);
    heights.push(row * 7 + (random() - 0.5) * 1.5);
  }

  for (let row = 0; row < rows; row++) {
    for (let segment = 0; segment < segments; segment++) {
      const angle = segment * Math.PI * 2 / segments + twists[row];
      const x = Math.cos(angle);
      const y = Math.sin(angle);
      const normalZ = (random() - 0.5) * 0.25;
      const normalScale = 1 / Math.hypot(x, y, normalZ);

      vertices.push(x * radii[row], y * radii[row], heights[row]);
      normals.push(x * normalScale, y * normalScale, normalZ * normalScale);
    }
  }

  for (let row = 0; row + 1 < rows; row++) {
    for (let segment = 0; segment < segments; segment++) {
      const next = (segment + 1) % segments;
      const a = row * segments + segment;
      const b = row * segments + next;
      const d = (row + 1) * segments + segment;
      const c = (row + 1) * segments + next;

      faces.push(a, b, c, a, c, d);
    }
  }

  return geoset(vertices, normals, faces);
}

test('shape smoothing is an exact planar refinement and retains source vertices', () => {
  const plane = geoset(
    [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 2, 0, 2, 3],
  );
  const result = exportShape([plane], 2);
  const positions = stlPositions(result);
  const keys = new Set(positions.map(positionKey));

  assert.equal(result.triangleCount, 32);
  assert.equal(result.baseSubdividedTriangleCount, 32);
  assert.equal(result.baseSubdivisionPasses, 2);
  assert.equal(result.skippedTriangles, 0);

  for (const point of positions) {
    assert.equal(point[2], 0);
  }

  for (const source of [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0]]) {
    assert.ok(keys.has(positionKey(source)));
  }
});

test('posed-degenerate source faces are removed before subdivision', () => {
  const mixed = geoset(
    [0, 0, 0, 2, 0, 0, 0, 2, 0, 1, 0, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 2, 0, 3, 1],
  );
  const result = exportShape([mixed], 3, 10000);
  const topology = stlEdgeAnalysis(result);

  assert.equal(result.baseTriangleCount, 2);
  assert.equal(result.sourceDegenerateTriangles, 1);
  assert.equal(result.baseSubdividedTriangleCount, 64);
  assert.equal(result.adaptiveCurvatureAddedTriangles, 0);
  assert.equal(result.triangleCount, 64);
  assert.equal(result.skippedTriangles, 1);
  assert.equal(topology.nonManifoldEdges, 0);
});

test('resin preparation collapses exact two-sided backfaces before subdivision', () => {
  const twoSidedSheet = geoset(
    [
      0, 0, 0, 2, 0, 0, 2, 0, 2, 0, 0, 2,
      0, 0, 0, 2, 0, 0, 2, 0, 2, 0, 0, 2,
    ],
    [
      0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
      0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
    ],
    [0, 1, 2, 0, 2, 3, 6, 5, 4, 7, 6, 4],
  );
  const result = exportShape([twoSidedSheet], 3, 10000, 0.4, 75);
  const topology = stlEdgeAnalysis(result);

  assert.equal(result.baseTriangleCount, 4);
  assert.equal(result.sourceCoincidentTriangles, 2);
  assert.equal(result.baseSubdividedTriangleCount, 128);
  assert.equal(result.printPrepNonManifoldComponents, 0);
  assert.equal(result.printPrepThickenedOpenSheetComponents, 1);
  assert.equal(topology.boundaryEdges, 0);
  assert.equal(topology.nonManifoldEdges, 0);
});

test('open hard-edged sheets remain linear even with curved vertex normals', () => {
  const sheet = geoset(
    [0, 0, 0, 2, 0, 0, 2, 0.1, 0, 0, 0.1, 0],
    [0, 0.7, 0.7, 0, 0.7, 0.7, 0, -0.7, 0.7, 0, -0.7, 0.7],
    [0, 1, 2, 0, 2, 3],
  );
  const positions = stlPositions(exportShape([sheet], 2));

  for (const point of positions) {
    assert.equal(point[2], 0);
    assert.ok(point[0] >= -1e-7 && point[0] <= 2 + 1e-7);
    assert.ok(point[1] >= -1e-7 && point[1] <= 0.1 + 1e-7);
  }
});

test('smooth authored normals curve a closed low-angle surface without overshoot', () => {
  const segments = 12;
  const rows = [-1, 0, 1];
  const vertices = [];
  const normals = [];
  const faces = [];

  for (const z of rows) {
    for (let segment = 0; segment < segments; segment++) {
      const angle = segment * Math.PI * 2 / segments;
      const x = Math.cos(angle);
      const y = Math.sin(angle);

      vertices.push(x, y, z);
      normals.push(x, y, 0);
    }
  }

  for (let row = 0; row + 1 < rows.length; row++) {
    for (let segment = 0; segment < segments; segment++) {
      const next = (segment + 1) % segments;
      const a = row * segments + segment;
      const b = row * segments + next;
      const c = (row + 1) * segments + next;
      const d = (row + 1) * segments + segment;

      faces.push(a, b, c, a, c, d);
    }
  }

  const result = exportShape([geoset(vertices, normals, faces)], 2);
  const positions = stlPositions(result);
  const middleRadii = positions
    .filter((point) => Math.abs(point[2]) < 0.75)
    .map((point) => Math.hypot(point[0], point[1]));

  assert.equal(result.triangleCount, faces.length / 3 * 16);
  assert.equal(result.skippedTriangles, 0);
  assert.ok(Math.max(...middleRadii) <= 1.000001);
  assert.ok(middleRadii.some((radius) => radius > Math.cos(Math.PI / segments) + 0.005));
});

function duplicatedSeamShape(duplicateNormalZ = 0.953939, oppositeZ = 0.2) {
  return geoset(
    [
      0, 0, 0,
      2, 0, 0,
      0, 1, 0,
      0, 0, 0,
      2, 0, 0,
      0, -1, oppositeZ,
      -1, 0, 0,
    ],
    [
      -0.3, 0, 0.953939,
      0.3, 0, 0.953939,
      0, 0, 1,
      -0.3, 0, duplicateNormalZ,
      0.3, 0, duplicateNormalZ,
      0, 0.2, 0.979796,
      0, 0, -1,
    ],
    [0, 1, 2, 4, 3, 5, 2, 0, 6],
  );
}

test('compatible duplicated UV seams share one curved midpoint position', () => {
  const positions = stlPositions(exportShape([duplicatedSeamShape()], 1));
  const seamMidpoints = positions.filter((point) => Math.abs(point[0] - 1) < 1e-7
    && Math.abs(point[1]) < 1e-7);
  const midpointPositions = new Set(seamMidpoints.map(positionKey));

  assert.ok(seamMidpoints.length > 1);
  assert.equal(midpointPositions.size, 1);
  assert.ok(seamMidpoints[0][2] > 0.05);
});

test('compatible authored normals curve across a geometric crease above 35 degrees', () => {
  const positions = stlPositions(exportShape([duplicatedSeamShape(0.953939, 1)], 1));
  const seamMidpoints = positions.filter((point) => Math.abs(point[0] - 1) < 1e-7
    && Math.abs(point[1]) < 1e-7);

  assert.ok(seamMidpoints.length > 1);
  assert.ok(seamMidpoints[0][2] > 0.05);
});

test('an extreme geometric crease above 75 degrees remains linear', () => {
  const positions = stlPositions(exportShape([duplicatedSeamShape(0.953939, 4)], 1));
  const seamMidpoints = positions.filter((point) => Math.abs(point[0] - 1) < 1e-7
    && Math.abs(point[1]) < 1e-7);

  assert.ok(seamMidpoints.length > 1);

  for (const midpoint of seamMidpoints) {
    assert.equal(midpoint[2], 0);
  }
});

test('divergent authored normals keep a duplicated seam linear', () => {
  const positions = stlPositions(exportShape([duplicatedSeamShape(-0.953939)], 1));
  const seamMidpoints = positions.filter((point) => Math.abs(point[0] - 1) < 1e-7
    && Math.abs(point[1]) < 1e-7);

  assert.ok(seamMidpoints.length > 1);

  for (const midpoint of seamMidpoints) {
    assert.equal(midpoint[2], 0);
  }
});

test('triangle cap applies only complete shape-smoothing levels', () => {
  const triangle = geoset(
    [0, 0, 0, 1, 0, 0, 0, 1, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 2],
  );
  const result = exportShape([triangle], 3, 20);

  assert.equal(result.triangleCount, 16);
  assert.equal(result.baseSubdivisionPasses, 2);
  assert.equal(result.baseSubdivisionLimited, true);
});

test('x64 curvature refinement targets only residual smooth manifold error and stays conforming', () => {
  const cylinder = curvedCylinder(10, 5);
  const baseTriangles = 12 * 64;
  const capped = exportShape([cylinder], 3, baseTriangles);
  const refined = exportShape([cylinder], 3, 4000);
  const cappedAnalysis = stlEdgeAnalysis(capped);
  const refinedAnalysis = stlEdgeAnalysis(refined);
  const cappedErrors = [...cappedAnalysis.chordErrors].sort((a, b) => a - b);
  const refinedErrors = [...refinedAnalysis.chordErrors].sort((a, b) => a - b);
  const sourcePositions = [
    [10, 0, -5],
    [10, 0, 5],
  ];
  const refinedPositionKeys = new Set(stlPositions(refined).map(positionKey));

  assert.equal(capped.baseSubdivisionPasses, 3);
  assert.equal(capped.baseSubdividedTriangleCount, baseTriangles);
  assert.equal(capped.adaptiveCurvatureAddedTriangles, 0);
  assert.equal(capped.adaptiveCurvatureLimited, true);
  assert.ok(refined.adaptiveCurvatureCandidateEdges > 0);
  assert.ok(refined.adaptiveCurvatureRefinedEdges > 0);
  assert.ok(refined.adaptiveCurvatureRefinedEdges < refined.adaptiveCurvatureCandidateEdges);
  assert.ok(refined.adaptiveCurvatureAddedTriangles > 0);
  assert.ok(refined.adaptiveCurvaturePasses > 0 && refined.adaptiveCurvaturePasses <= 2);
  assert.equal(
    refined.adaptiveCurvatureAddedTriangles,
    refined.adaptiveCurvatureRefinedEdges * 2,
  );
  assert.ok(refined.adaptiveCurvatureRefinedEdges <= 512 * refined.adaptiveCurvaturePasses);
  assert.ok(refined.adaptiveCurvatureAddedTriangles <= Math.ceil(
    baseTriangles * (1.05 ** refined.adaptiveCurvaturePasses - 1),
  ));
  assert.equal(refined.triangleCount, baseTriangles + refined.adaptiveCurvatureAddedTriangles);
  assert.ok(refined.triangleCount <= baseTriangles * 1.5);
  assert.equal(refinedAnalysis.boundaryEdges, cappedAnalysis.boundaryEdges);
  assert.equal(refinedAnalysis.nonManifoldEdges, 0);
  assert.ok(refinedErrors[Math.floor(refinedErrors.length * 0.9)]
    < cappedErrors[Math.floor(cappedErrors.length * 0.9)]);

  for (const source of sourcePositions) {
    assert.ok(refinedPositionKeys.has(positionKey(source)));
  }
});

test('adaptive curvature rolls a rejected fixed-neighborhood batch back exactly', () => {
  let state = 48;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const segments = 6;
  const rows = 4;
  const vertices = [];
  const normals = [];
  const faces = [];
  const radii = [];
  const twists = [];
  const zs = [];

  for (let row = 0; row < rows; row++) {
    radii.push(6 + random() * 8);
    twists.push((random() - 0.5) * 0.8);
    zs.push(row * 5 + (random() - 0.5) * 2);
  }

  for (let row = 0; row < rows; row++) {
    for (let segment = 0; segment < segments; segment++) {
      const angle = segment * Math.PI * 2 / segments + twists[row];
      const x = Math.cos(angle);
      const y = Math.sin(angle);

      vertices.push(x * radii[row], y * radii[row], zs[row]);
      normals.push(x, y, (random() - 0.5) * 0.8);
    }
  }

  for (let row = 0; row + 1 < rows; row++) {
    for (let segment = 0; segment < segments; segment++) {
      const next = (segment + 1) % segments;
      const a = row * segments + segment;
      const b = row * segments + next;
      const c = (row + 1) * segments + next;
      const d = (row + 1) * segments + segment;

      faces.push(a, b, c, a, c, d);
    }
  }

  const warped = geoset(vertices, normals, faces);
  const baseTriangles = faces.length / 3 * 64;
  const capped = exportShape([warped], 3, baseTriangles);
  const rejected = exportShape([warped], 3, 100000);
  const cappedAnalysis = stlEdgeAnalysis(capped);
  const rejectedAnalysis = stlEdgeAnalysis(rejected);

  assert.ok(rejected.adaptiveCurvatureCandidateEdges > 0);
  assert.equal(rejected.adaptiveCurvatureRefinedEdges, 0);
  assert.equal(rejected.adaptiveCurvatureAddedTriangles, 0);
  assert.equal(rejected.adaptiveCurvaturePasses, 0);
  assert.equal(rejected.adaptiveCurvatureLimited, true);
  assert.equal(rejected.triangleCount, baseTriangles);
  assert.deepEqual(Buffer.from(rejected.buffer), Buffer.from(capped.buffer));
  assert.equal(rejectedAnalysis.boundaryEdges, cappedAnalysis.boundaryEdges);
  assert.equal(rejectedAnalysis.nonManifoldEdges, cappedAnalysis.nonManifoldEdges);
});

test('adaptive curvature threshold is evaluated in final millimetres', () => {
  const cylinder = curvedCylinder(0.1, 0.1);
  const authoredScale = exportShape([cylinder], 3, 4000);
  const enlarged = exportShape([cylinder], 3, 4000, 0, 20);

  assert.equal(authoredScale.adaptiveCurvatureCandidateEdges, 0);
  assert.equal(authoredScale.adaptiveCurvatureAddedTriangles, 0);
  assert.ok(enlarged.adaptiveCurvatureCandidateEdges > 0);
  assert.ok(enlarged.adaptiveCurvatureAddedTriangles > 0);
  assert.equal(enlarged.printFinalHeightMm, 20);
  assert.ok(Math.abs(enlarged.printScale - 100) < 1e-4);
});

test('adaptive curvature leaves protected boundaries and hard creases linear', () => {
  const hardFold = geoset(
    [0, 0, 0, 20, 0, 0, 0, 20, 0, 0, 0, 20],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0],
    [0, 1, 2, 1, 0, 3],
  );
  const result = exportShape([hardFold], 3, 10000);
  const positions = stlPositions(result);

  assert.equal(result.baseSubdivisionPasses, 3);
  assert.equal(result.baseSubdividedTriangleCount, 128);
  assert.equal(result.adaptiveCurvatureCandidateEdges, 0);
  assert.equal(result.adaptiveCurvatureAddedTriangles, 0);
  assert.equal(result.triangleCount, 128);

  for (const point of positions) {
    assert.ok(Math.abs(point[2]) < 1e-7 || Math.abs(point[1]) < 1e-7);
  }
});

test('component fairness atomically refines and relaxes a qualifying open character patch', () => {
  const apron = curvedApron();
  const ballast = planarGrid();
  const accepted = exportShape([apron, ballast], 3, 91968);
  const oneShort = exportShape([apron, ballast], 3, 91967);
  const capped = exportShape([apron, ballast], 3, 87888);

  assert.equal(capped.triangleCount, 87888);
  assert.equal(capped.componentFairnessAddedTriangles, 0);
  assert.equal(accepted.componentFairnessCandidateComponents, 1);
  assert.equal(accepted.componentFairnessRefinedComponents, 1);
  assert.equal(accepted.componentFairnessAddedTriangles, 4080);
  assert.equal(accepted.triangleCount, 91968);
  assert.equal(accepted.geosetTriangleCounts[0], 5440);
  assert.equal(accepted.geosetTriangleCounts[1], 86528);
  assert.ok(accepted.componentFairnessMovedVertices > 0);
  assert.ok(accepted.componentFairnessMaximumDisplacement > 0);
  assert.ok(accepted.componentFairnessMaximumDisplacement <= 0.025 + 1e-12);
  assert.ok(accepted.componentFairnessBendingEnergyAfter
    < accepted.componentFairnessBendingEnergyBefore);
  assert.equal(oneShort.componentFairnessRefinedComponents, 0);
  assert.equal(oneShort.componentFairnessAddedTriangles, 0);
  assert.equal(oneShort.componentFairnessLimited, true);
  assert.deepEqual(Buffer.from(oneShort.buffer), Buffer.from(capped.buffer));
});

test('resin smoothing relaxes broad curved surfaces without adding polygons', () => {
  const baseTriangles = 80 * 64;
  const result = exportShape([broadOrganicCylinder(2)], 3, baseTriangles);

  assert.equal(result.baseSubdividedTriangleCount, baseTriangles);
  assert.equal(result.triangleCount, baseTriangles);
  assert.ok(result.largeSurfaceFairnessCandidatePatches > 0);
  assert.ok(result.largeSurfaceFairnessRelaxedPatches > 0);
  assert.ok(result.largeSurfaceFairnessMovedVertices > 0);
  // The stronger organic preset must actually get beyond the former 0.10 mm
  // ceiling on a safe rounded patch, rather than always falling back to it.
  assert.ok(result.largeSurfaceFairnessMaximumDisplacementMm > 0.10);
  assert.ok(result.largeSurfaceFairnessMaximumDisplacementMm <= 0.15 + 1e-12);
  assert.ok(result.largeSurfaceFairnessBendingEnergyAfter
    < result.largeSurfaceFairnessBendingEnergyBefore);
});

test('very large organic surfaces receive a guarded extra fairness pass', () => {
  const baseTriangles = 640 * 64;
  const organic = broadOrganicCylinder(10, 64, 6);
  const result = exportShape([organic], 3, baseTriangles);

  assert.equal(result.baseSubdividedTriangleCount, baseTriangles);
  assert.equal(result.triangleCount, baseTriangles);
  assert.ok(result.largeSurfaceFairnessRelaxedPatches > 0);
  assert.ok(
    result.largeSurfaceFairnessMaximumDisplacementMm > 0.15,
    `measured ${result.largeSurfaceFairnessMaximumDisplacementMm}`,
  );
  assert.ok(result.largeSurfaceFairnessMaximumDisplacementMm <= 0.18 + 1e-12);
  assert.ok(result.largeSurfaceFairnessBendingEnergyAfter
    < result.largeSurfaceFairnessBendingEnergyBefore);
});

test('resin pipeline smooths then shells a flat character part to its millimetre target', () => {
  const plane = geoset(
    [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 2, 0, 2, 3],
  );
  const result = exportShape([plane], 2, 100000, 0.3);
  const positions = stlPositions(result);
  const zs = positions.map((point) => point[2]);

  assert.equal(result.baseSubdivisionPasses, 2);
  assert.equal(result.printMinimumThicknessMm, 0.3);
  assert.equal(result.printPrepSolidifiedOpenComponents, 1);
  assert.equal(result.printPrepLocalThinFacePairs, 0);
  assert.equal(result.triangleCount, 96);
  assert.equal(result.skippedTriangles, 0);
  assert.ok(Math.abs(result.posedHeight - 2) < 1e-7);
  assert.ok(Math.abs(result.printMinimumThickness - 0.3) < 1e-7);
  const shellSpan = Math.max(...zs) - Math.min(...zs);

  assert.ok(shellSpan >= 0.3);
  assert.ok(shellSpan <= 0.3 * 1.002);
});

test('physical output scaling works with and without a wall target', () => {
  const plane = geoset(
    [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 2, 0, 2, 3],
  );
  const scaledOnly = exportShape([plane], 0, 100000, 0, 32);
  const scaledAndShelled = exportShape([plane], 0, 100000, 0.8, 32);
  const scaledOnlyPositions = stlPositions(scaledOnly);
  const shelledPositions = stlPositions(scaledAndShelled);
  const xSpan = Math.max(...scaledOnlyPositions.map((point) => point[0]))
    - Math.min(...scaledOnlyPositions.map((point) => point[0]));
  const zSpan = Math.max(...shelledPositions.map((point) => point[2]))
    - Math.min(...shelledPositions.map((point) => point[2]));

  assert.equal(scaledOnly.printScale, 16);
  assert.equal(scaledOnly.printFinalHeightMm, 32);
  assert.equal(scaledOnly.printMinimumThicknessMm, 0);
  assert.ok(Math.abs(xSpan - 32) < 1e-6);
  assert.equal(scaledAndShelled.printScale, 16);
  assert.equal(scaledAndShelled.printFinalHeightMm, 32);
  assert.equal(scaledAndShelled.printMinimumThicknessMm, 0.8);
  assert.ok(Math.abs(scaledAndShelled.printMinimumThickness - 0.05) < 1e-7);
  assert.ok(zSpan >= 0.8);
  assert.ok(zSpan <= 0.8 * 1.002);
});

test('normal relief keeps duplicated UV seams physically welded', () => {
  const diagonal = 1 / Math.sqrt(3);
  const vertices = [
    0, 0, 0, 0, 1, 0, 1, 0, 0,
    0, 0, 0, 1, 0, 0, 0, 0, 1,
    0, 0, 0, 0, 0, 1, 0, 1, 0,
    1, 0, 0, 0, 1, 0, 0, 0, 1,
  ];
  const normals = [
    0, 0, -1, 0, 0, -1, 0, 0, -1,
    0, -1, 0, 0, -1, 0, 0, -1, 0,
    -1, 0, 0, -1, 0, 0, -1, 0, 0,
    diagonal, diagonal, diagonal,
    diagonal, diagonal, diagonal,
    diagonal, diagonal, diagonal,
  ];
  const tetrahedron = {
    faceTypeGroups: new Uint32Array([4]),
    faces: new Uint16Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    lod: 0,
    materialId: 0,
    matrixGroups: new Uint32Array(),
    matrixIndices: new Uint32Array(),
    normals: new Float32Array(normals),
    skin: new Uint8Array(),
    uvSets: [new Float32Array([
      0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1,
    ])],
    vertexGroups: new Uint8Array(),
    vertices: new Float32Array(vertices),
  };
  const relief = {
    height: 2,
    pixels: new Float32Array([-1, 1, 0.5, -0.5]),
    sourceHeight: 2,
    sourceWidth: 2,
    width: 2,
    wrapS: false,
    wrapT: false,
  };
  const result = buildDetailedPosedStl({ geosets: [tetrahedron] }, instance, {
    baseSubdivisionPasses: 0,
    materialDetails: new Map([[0, { coordId: 0, relief }]]),
    maximumTriangles: 4,
    refinementMaximumTriangles: 4,
    reliefDepth: 0.2,
    smoothFactor: 0,
    smoothingPasses: 0,
  });
  const topology = stlEdgeAnalysis(result);

  assert.equal(result.triangleCount, 4);
  assert.equal(topology.boundaryEdges, 0,
    'a relief-displaced UV seam must not become an STL crack');
  assert.equal(topology.nonManifoldEdges, 0);
});
