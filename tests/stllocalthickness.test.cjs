const assert = require('node:assert/strict');
const test = require('node:test');
const { reinforceLocalWallThickness } = require('../dist/cjs/utils/mdlx/stllocalthickness');

function inputMesh(vertices, faces, normals, weldIds) {
  const vertexCount = Math.floor(vertices.length / 3);
  const safeNormals = normals || Array.from({ length: vertexCount }, () => [0, 0, 1]).flat();
  const safeWeldIds = weldIds || Array.from({ length: vertexCount }, (_, index) => index);

  return {
    faces: new Uint32Array(faces),
    normals: new Float32Array(safeNormals),
    vertices: new Float32Array(vertices),
    weldIds: new Uint32Array(safeWeldIds),
  };
}

function boxMesh(length, width, height) {
  const vertices = [
    0, 0, 0,
    length, 0, 0,
    length, width, 0,
    0, width, 0,
    0, 0, height,
    length, 0, height,
    length, width, height,
    0, width, height,
  ];
  const faces = [
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ];
  const normals = [];

  for (let vertex = 0; vertex < vertices.length / 3; vertex++) {
    const x = vertices[vertex * 3] - length * 0.5;
    const y = vertices[vertex * 3 + 1] - width * 0.5;
    const z = vertices[vertex * 3 + 2] - height * 0.5;
    const magnitude = Math.hypot(x, y, z);

    normals.push(x / magnitude, y / magnitude, z / magnitude);
  }

  return inputMesh(vertices, faces, normals);
}

function gridSheet(size, divisions) {
  const vertices = [];
  const faces = [];

  for (let y = 0; y <= divisions; y++) {
    for (let x = 0; x <= divisions; x++) {
      vertices.push(size * x / divisions, size * y / divisions, 0);
    }
  }

  const row = divisions + 1;

  for (let y = 0; y < divisions; y++) {
    for (let x = 0; x < divisions; x++) {
      const lowerLeft = y * row + x;
      const lowerRight = lowerLeft + 1;
      const upperLeft = lowerLeft + row;
      const upperRight = upperLeft + 1;

      faces.push(lowerLeft, lowerRight, upperRight, lowerLeft, upperRight, upperLeft);
    }
  }

  return inputMesh(vertices, faces);
}

function axisSpan(mesh, axis) {
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;

  for (let offset = axis; offset < mesh.vertices.length; offset += 3) {
    minimum = Math.min(minimum, mesh.vertices[offset]);
    maximum = Math.max(maximum, mesh.vertices[offset]);
  }

  return maximum - minimum;
}

function sortedPositions(mesh) {
  const positions = [];

  for (let offset = 0; offset + 2 < mesh.vertices.length; offset += 3) {
    positions.push(`${mesh.vertices[offset]},${mesh.vertices[offset + 1]},${mesh.vertices[offset + 2]}`);
  }

  return positions.sort();
}

function assertFiniteNondegenerate(mesh) {
  for (const value of mesh.vertices) assert.ok(Number.isFinite(value));
  for (const value of mesh.normals) assert.ok(Number.isFinite(value));

  for (let face = 0; face + 2 < mesh.faces.length; face += 3) {
    const a = mesh.faces[face] * 3;
    const b = mesh.faces[face + 1] * 3;
    const c = mesh.faces[face + 2] * 3;
    const abx = mesh.vertices[b] - mesh.vertices[a];
    const aby = mesh.vertices[b + 1] - mesh.vertices[a + 1];
    const abz = mesh.vertices[b + 2] - mesh.vertices[a + 2];
    const acx = mesh.vertices[c] - mesh.vertices[a];
    const acy = mesh.vertices[c + 1] - mesh.vertices[a + 1];
    const acz = mesh.vertices[c + 2] - mesh.vertices[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;

    assert.ok(nx * nx + ny * ny + nz * nz > 1e-20);
  }
}

function weldedEdgeCounts(mesh) {
  const counts = new Map();

  for (let face = 0; face + 2 < mesh.faces.length; face += 3) {
    const vertices = [mesh.faces[face], mesh.faces[face + 1], mesh.faces[face + 2]];

    for (let edge = 0; edge < 3; edge++) {
      const a = mesh.weldIds[vertices[edge]];
      const b = mesh.weldIds[vertices[(edge + 1) % 3]];
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;

      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }

  return counts;
}

function assertOrientedClosed(mesh) {
  const edges = new Map();

  for (let face = 0; face + 2 < mesh.faces.length; face += 3) {
    const vertices = [mesh.faces[face], mesh.faces[face + 1], mesh.faces[face + 2]];

    for (let edge = 0; edge < 3; edge++) {
      const a = mesh.weldIds[vertices[edge]];
      const b = mesh.weldIds[vertices[(edge + 1) % 3]];
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      const record = edges.get(key) || { count: 0, direction: 0 };

      record.count += 1;
      record.direction += a < b ? 1 : -1;
      edges.set(key, record);
    }
  }

  for (const [edge, record] of edges) {
    assert.equal(record.count, 2, `edge ${edge} must have exactly two incident faces`);
    assert.equal(record.direction, 0, `edge ${edge} faces must traverse in opposite directions`);
  }
}

function signedVolume(mesh) {
  let volume6 = 0;

  for (let face = 0; face + 2 < mesh.faces.length; face += 3) {
    const a = mesh.faces[face] * 3;
    const b = mesh.faces[face + 1] * 3;
    const c = mesh.faces[face + 2] * 3;
    volume6 += mesh.vertices[a] * (mesh.vertices[b + 1] * mesh.vertices[c + 2]
      - mesh.vertices[b + 2] * mesh.vertices[c + 1])
      + mesh.vertices[a + 1] * (mesh.vertices[b + 2] * mesh.vertices[c]
        - mesh.vertices[b] * mesh.vertices[c + 2])
      + mesh.vertices[a + 2] * (mesh.vertices[b] * mesh.vertices[c + 1]
        - mesh.vertices[b + 1] * mesh.vertices[c]);
  }

  return volume6 / 6;
}

function openLPrism() {
  const polygon = [
    [0, 0], [3, 0], [3, 1], [1, 1], [1, 3], [0, 3],
  ];
  const vertices = polygon.flatMap(([x, y]) => [x, y, 0]).concat(
    polygon.flatMap(([x, y]) => [x, y, 2]),
  );
  const faces = [
    // Bottom cap, wound downwards.
    0, 2, 1, 0, 3, 2, 0, 4, 3, 0, 5, 4,
  ];

  for (let edge = 0; edge < polygon.length; edge++) {
    const next = (edge + 1) % polygon.length;
    const top = polygon.length;

    faces.push(
      edge, next, top + next,
      edge, top + next, top + edge,
    );
  }

  return inputMesh(vertices, faces);
}

function foldedSheet(turnRadians) {
  return inputMesh(
    [
      -1, 0, 0,
      0, 0, 0,
      0, 1, 0,
      Math.cos(turnRadians), 0, -Math.sin(turnRadians),
    ],
    [0, 1, 2, 1, 3, 2],
  );
}

function taperedSpearTip(segments = 8) {
  const vertices = [];
  const faces = [];
  const radius = 1.5;

  for (const z of [0, 1]) {
    for (let segment = 0; segment < segments; segment++) {
      const angle = segment * Math.PI * 2 / segments;

      vertices.push(Math.cos(angle) * radius, Math.sin(angle) * radius, z);
    }
  }

  const apex = vertices.length / 3;
  vertices.push(0, 0, 4);
  const bottom = vertices.length / 3;
  vertices.push(0, 0, 0);

  for (let segment = 0; segment < segments; segment++) {
    const next = (segment + 1) % segments;
    const upper = segments + segment;
    const upperNext = segments + next;

    faces.push(
      segment, next, upperNext,
      segment, upperNext, upper,
      upper, upperNext, apex,
      bottom, next, segment,
    );
  }

  return inputMesh(vertices, faces);
}

function faceNormal(mesh, faceIndex) {
  const offset = faceIndex * 3;
  const a = mesh.faces[offset] * 3;
  const b = mesh.faces[offset + 1] * 3;
  const c = mesh.faces[offset + 2] * 3;
  const ab = [
    mesh.vertices[b] - mesh.vertices[a],
    mesh.vertices[b + 1] - mesh.vertices[a + 1],
    mesh.vertices[b + 2] - mesh.vertices[a + 2],
  ];
  const ac = [
    mesh.vertices[c] - mesh.vertices[a],
    mesh.vertices[c + 1] - mesh.vertices[a + 1],
    mesh.vertices[c + 2] - mesh.vertices[a + 2],
  ];
  const normal = [
    ab[1] * ac[2] - ab[2] * ac[1],
    ab[2] * ac[0] - ab[0] * ac[2],
    ab[0] * ac[1] - ab[1] * ac[0],
  ];
  const magnitude = Math.hypot(...normal);

  return normal.map((value) => value / magnitude);
}

function assertFoldFacePlaneOffsets(source, output, target) {
  const halfTarget = target * 0.5;
  const tolerance = Math.max(1e-7, target * 1e-5);

  for (let face = 0; face < source.faces.length / 3; face++) {
    const normal = faceNormal(source, face);

    for (let corner = 0; corner < 3; corner++) {
      const sourceVertex = source.faces[face * 3 + corner];
      const sourceOffset = sourceVertex * 3;
      // This fixture introduces welds in numeric order. The shell appends each
      // weld's front and back vertex consecutively.
      const frontOffset = sourceVertex * 6;
      const backOffset = frontOffset + 3;
      let frontDistance = 0;
      let backDistance = 0;

      for (let axis = 0; axis < 3; axis++) {
        frontDistance += (output.vertices[frontOffset + axis] - source.vertices[sourceOffset + axis]) * normal[axis];
        backDistance += (source.vertices[sourceOffset + axis] - output.vertices[backOffset + axis]) * normal[axis];
      }

      assert.ok(frontDistance >= halfTarget - tolerance);
      assert.ok(backDistance >= halfTarget - tolerance);
    }
  }
}

test('thin closed box reaches the local target without lengthening long axes', () => {
  const source = boxMesh(10, 2, 0.2);
  const result = reinforceLocalWallThickness([source], 1, 100);
  const output = result.meshes[0];

  assert.equal(result.metadata.outputTriangleCount, 12);
  assert.equal(result.metadata.addedTriangles, 0);
  assert.equal(result.metadata.solidifiedOpenComponents, 0);
  assert.ok(result.metadata.localThinFacePairs > 0);
  assert.equal(result.metadata.adjustedLocalComponents, 1);
  assert.equal(result.metadata.adjustedThinFacePairs, result.metadata.localThinFacePairs);
  assert.equal(result.metadata.failedLocalRepairComponents, 0);
  assert.ok(result.metadata.movedWeldVertices > 0);
  assert.ok(Math.abs(axisSpan(output, 0) - 10) < 1e-6);
  assert.ok(Math.abs(axisSpan(output, 1) - 2) < 1e-6);
  assert.ok(axisSpan(output, 2) >= 0.9999);
  assert.ok(axisSpan(output, 2) <= 1.0001);
  assert.ok(result.metadata.maximumDisplacement <= 0.500001);
  assertFiniteNondegenerate(output);
});

test('tapered spear tip is checked near its apex without lengthening the brittle point', () => {
  const source = taperedSpearTip();
  const target = 1;
  const result = reinforceLocalWallThickness([source], target, 1000);
  const output = result.meshes[0];
  let apexCount = 0;

  for (let offset = 0; offset + 2 < output.vertices.length; offset += 3) {
    if (Math.abs(output.vertices[offset]) < 1e-7
      && Math.abs(output.vertices[offset + 1]) < 1e-7
      && Math.abs(output.vertices[offset + 2] - 4) < 1e-7) {
      apexCount += 1;
    }
  }

  assert.ok(result.metadata.testedSamples > source.faces.length / 3 * 4,
    'target-sized tip triangles should receive edge and corner probes');
  assert.ok(result.metadata.localThinFacePairs > 0,
    `opposite tip faces sharing only the apex must still be measured: ${JSON.stringify(result.metadata)}`);
  assert.equal(result.metadata.adjustedThinFacePairs, result.metadata.localThinFacePairs);
  assert.equal(result.metadata.failedLocalRepairComponents, 0);
  assert.ok(axisSpan(output, 0) > axisSpan(source, 0),
    'the ring below the tip should widen locally');
  assert.equal(apexCount, 1, 'the apex should remain fixed instead of extending the thin taper');
  assertFiniteNondegenerate(output);
  assertOrientedClosed(output);
});

test('open volumetric body is capped as a filled solid instead of offset into a hollow membrane', () => {
  const closed = boxMesh(10, 8, 6);
  const source = inputMesh(
    Array.from(closed.vertices),
    Array.from(closed.faces).slice(0, -6),
    Array.from(closed.normals),
  );
  const result = reinforceLocalWallThickness([source], 1, 100);
  const output = result.meshes[0];
  const edges = weldedEdgeCounts(output);

  assert.equal(result.metadata.sealedOpenVolumeComponents, 1);
  assert.equal(result.metadata.thickenedOpenSheetComponents, 0);
  assert.equal(result.metadata.solidifiedOpenComponents, 1);
  assert.equal(result.metadata.sealedOpenVolumeCapTriangles, 2);
  assert.equal(output.faces.length / 3, source.faces.length / 3 + 2);
  assert.ok(Array.from(edges.values()).every((count) => count === 2));
  assertOrientedClosed(output);
  assert.ok(Math.abs(signedVolume(output)) > 10, 'the capped body should enclose its volume');
  assertFiniteNondegenerate(output);
});

test('complex-boundary body is cap-filled instead of becoming a hollow tube', () => {
  const closed = boxMesh(10, 8, 6);
  const source = inputMesh(
    Array.from(closed.vertices),
    // Remove the top and bottom. Eight boundary edges across two loops used
    // to trip the sheet heuristic and produce a double-walled hollow tube.
    Array.from(closed.faces).slice(12),
    Array.from(closed.normals),
  );
  const result = reinforceLocalWallThickness([source], 0.4, 100);
  const output = result.meshes[0];
  const edges = weldedEdgeCounts(output);

  assert.equal(result.metadata.sealedOpenVolumeComponents, 1);
  assert.equal(result.metadata.thickenedOpenSheetComponents, 0);
  assert.equal(result.metadata.sealedOpenVolumeCapTriangles, 4);
  assert.equal(output.faces.length / 3, 12);
  assert.ok(Array.from(edges.values()).every((count) => count === 2));
  assertOrientedClosed(output);
  assert.ok(Math.abs(signedVolume(output)) > 400);
  assertFiniteNondegenerate(output);
});

test('volume geometry overrides a contaminated broad-cloth hint', () => {
  const closed = boxMesh(10, 8, 6);
  const source = inputMesh(
    Array.from(closed.vertices),
    Array.from(closed.faces).slice(12),
    Array.from(closed.normals),
  );

  // Alpha-card provenance used to mark a connected body component as cloth,
  // duplicating its complete exterior into a thin inner/outer hollow shell.
  source.broadSheetFaces = new Uint8Array(source.faces.length / 3).fill(1);

  const result = reinforceLocalWallThickness([source], 0.4, 100, 0.4, 0.5);
  const output = result.meshes[0];

  assert.equal(result.metadata.sealedOpenVolumeComponents, 1);
  assert.equal(result.metadata.thickenedOpenSheetComponents, 0);
  assert.ok(Math.abs(signedVolume(output)) > 400);
  assert.ok(Array.from(weldedEdgeCounts(output).values()).every((count) => count === 2));
  assertOrientedClosed(output);
  assertFiniteNondegenerate(output);
});

test('nested inward shell is removed so a hollow source becomes a filled solid', () => {
  const outer = boxMesh(10, 8, 6);
  const inner = boxMesh(8, 6, 4);
  const vertices = Array.from(outer.vertices);
  const faces = Array.from(outer.faces);

  for (let vertex = 0; vertex < inner.vertices.length / 3; vertex++) {
    vertices.push(
      inner.vertices[vertex * 3] + 1,
      inner.vertices[vertex * 3 + 1] + 1,
      inner.vertices[vertex * 3 + 2] + 1,
    );
  }

  const innerVertexOffset = outer.vertices.length / 3;

  for (let face = 0; face + 2 < inner.faces.length; face += 3) {
    faces.push(
      inner.faces[face] + innerVertexOffset,
      inner.faces[face + 2] + innerVertexOffset,
      inner.faces[face + 1] + innerVertexOffset,
    );
  }

  const result = reinforceLocalWallThickness([inputMesh(vertices, faces)], 0.4, 1000);
  const output = result.meshes[0];
  const edges = weldedEdgeCounts(output);

  assert.equal(result.metadata.removedNestedInteriorComponents, 1);
  assert.equal(result.metadata.removedNestedInteriorTriangles, 12);
  assert.equal(output.faces.length / 3, 12);
  assert.ok(Array.from(edges.values()).every((count) => count === 2));
  assertOrientedClosed(output);
  assert.ok(Math.abs(signedVolume(output)) > 400);
  assertFiniteNondegenerate(output);
});

test('concave open volumetric body receives a valid triangulated boundary cap', () => {
  const source = openLPrism();
  const result = reinforceLocalWallThickness([source], 0.4, 100);
  const output = result.meshes[0];
  const edges = weldedEdgeCounts(output);

  assert.equal(result.metadata.sealedOpenVolumeComponents, 1);
  assert.equal(result.metadata.thickenedOpenSheetComponents, 0);
  assert.equal(result.metadata.sealedOpenVolumeCapTriangles, 4);
  assert.equal(output.faces.length / 3, source.faces.length / 3 + 4);
  assert.ok(Array.from(edges.values()).every((count) => count === 2));
  assert.ok(Math.abs(signedVolume(output)) > 5);
  assertFiniteNondegenerate(output);
});

test('already-thick closed box is unchanged', () => {
  const source = boxMesh(10, 3, 2);
  const result = reinforceLocalWallThickness([source], 1, 100);

  assert.equal(result.metadata.localThinFacePairs, 0);
  assert.equal(result.metadata.movedWeldVertices, 0);
  assert.deepEqual(sortedPositions(result.meshes[0]), sortedPositions(source));
  assertFiniteNondegenerate(result.meshes[0]);
});

test('only broad open sheets receive the cloth margin', () => {
  const broadCloth = inputMesh(
    [0, 0, 0, 25, 0, 0, 25, 25, 0, 0, 25, 0],
    [0, 1, 2, 0, 2, 3],
  );
  const smallAccessory = inputMesh(
    [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0],
    [0, 1, 2, 0, 2, 3],
  );
  const closed = boxMesh(10, 2, 0.2);
  const result = reinforceLocalWallThickness([broadCloth, smallAccessory, closed], 0.4, 100, 0.4, 0.5);

  assert.equal(result.metadata.solidifiedOpenComponents, 2);
  assert.equal(result.metadata.thickenedOpenSheetComponents, 2);
  assert.equal(result.metadata.sealedOpenVolumeComponents, 0);
  assert.equal(result.metadata.broadOpenComponents, 1);
  assert.ok(axisSpan(result.meshes[0], 2) >= 0.5);
  assert.ok(axisSpan(result.meshes[0], 2) <= 0.5 * 1.002);
  assert.ok(axisSpan(result.meshes[1], 2) >= 0.4);
  assert.ok(axisSpan(result.meshes[1], 2) <= 0.4 * 1.002);
  assert.ok(axisSpan(result.meshes[2], 2) >= 0.3999);
  assert.ok(axisSpan(result.meshes[2], 2) <= 0.4001);
});

test('broad-sheet classification survives dense smoothing subdivision', () => {
  // At this density boundaryEdges / faces is only 0.0625, reproducing the
  // Resin x64 export which used to lose the 0.5 mm cloth target.
  const subdividedCloth = gridSheet(25, 32);
  const result = reinforceLocalWallThickness([subdividedCloth], 0.4, 10000, 0.4, 0.5);

  assert.equal(result.metadata.solidifiedOpenComponents, 1);
  assert.equal(result.metadata.broadOpenComponents, 1);
  assert.ok(axisSpan(result.meshes[0], 2) >= 0.5);
  assert.ok(axisSpan(result.meshes[0], 2) <= 0.5 * 1.002);
});

test('reversed closed-box winding is normalized before inward thickness rays', () => {
  const source = boxMesh(10, 2, 0.2);
  const reversedFaces = [];

  for (let face = 0; face + 2 < source.faces.length; face += 3) {
    reversedFaces.push(source.faces[face], source.faces[face + 2], source.faces[face + 1]);
  }

  const reversed = inputMesh(source.vertices, reversedFaces, source.normals, source.weldIds);
  const result = reinforceLocalWallThickness([reversed], 1, 100);

  assert.ok(result.metadata.localThinFacePairs > 0);
  assert.equal(result.metadata.adjustedThinFacePairs, result.metadata.localThinFacePairs);
  assert.ok(axisSpan(result.meshes[0], 2) >= 0.9999);
  assert.ok(axisSpan(result.meshes[0], 2) <= 1.0001);
  assertFiniteNondegenerate(result.meshes[0]);
});

test('open sheets are never mistaken for a closed local wall', () => {
  const quad = (z) => inputMesh(
    [0, 0, z, 2, 0, z, 2, 2, z, 0, 2, z],
    [0, 1, 2, 0, 2, 3],
  );
  // The cap deliberately preserves the sheets so this isolates the normal filter.
  const result = reinforceLocalWallThickness([quad(0), quad(0.1)], 0.5, 4);

  assert.equal(result.metadata.capLimitedComponents, 2);
  assert.equal(result.metadata.testedSamples, 0);
  assert.equal(result.metadata.hitSamples, 0);
  assert.equal(result.metadata.localThinFacePairs, 0);
  assert.equal(result.metadata.movedWeldVertices, 0);
  result.meshes.forEach(assertFiniteNondegenerate);
});

test('disconnected opposing sheets are not paired across components or meshes', () => {
  const lower = inputMesh(
    [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0],
    [0, 1, 2, 0, 2, 3],
  );
  const upper = inputMesh(
    [0, 0, 0.1, 2, 0, 0.1, 2, 2, 0.1, 0, 2, 0.1],
    [0, 2, 1, 0, 3, 2],
    [0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1],
  );
  const result = reinforceLocalWallThickness([lower, upper], 0.5, 4);

  assert.equal(result.metadata.capLimitedComponents, 2);
  assert.equal(result.metadata.testedSamples, 0);
  assert.equal(result.metadata.localThinFacePairs, 0);
  assert.equal(result.metadata.movedWeldVertices, 0);
  assert.deepEqual(sortedPositions(result.meshes[0]), sortedPositions(lower));
  assert.deepEqual(sortedPositions(result.meshes[1]), sortedPositions(upper));
});

test('triangle cap is atomic and nonmanifold input passes through safely', () => {
  const quad = inputMesh(
    [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0],
    [0, 1, 2, 0, 2, 3],
  );
  const capped = reinforceLocalWallThickness([quad], 1, 11);

  assert.equal(capped.metadata.limited, true);
  assert.equal(capped.metadata.capLimitedComponents, 1);
  assert.equal(capped.metadata.solidifiedOpenComponents, 0);
  assert.equal(capped.metadata.outputTriangleCount, 2);
  assert.ok(capped.metadata.outputTriangleCount <= 11);
  assertFiniteNondegenerate(capped.meshes[0]);

  const nonmanifold = inputMesh(
    [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1],
    [0, 1, 2, 1, 0, 3, 0, 1, 4],
  );
  const safe = reinforceLocalWallThickness([nonmanifold], 1, 100);

  assert.equal(safe.metadata.nonManifoldComponents, 1);
  assert.equal(safe.metadata.solidifiedOpenComponents, 0);
  assert.equal(safe.metadata.movedWeldVertices, 0);
  assert.deepEqual(Array.from(safe.meshes[0].vertices), Array.from(nonmanifold.vertices));
  assertFiniteNondegenerate(safe.meshes[0]);
});

test('open banner sharing a three-use edge is split from its closed body and solidified once', () => {
  const body = boxMesh(2, 2, 2);
  const vertices = [
    ...body.vertices,
    0, -1, 1,
    2, -1, 1,
  ];
  const faces = [
    ...body.faces,
    4, 5, 9,
    4, 9, 8,
  ];
  const source = inputMesh(vertices, faces);
  const result = reinforceLocalWallThickness([source], 0.4, 100);
  const output = result.meshes[0];

  // The 12-triangle closed body is copied once. The two-face banner becomes
  // four front/back faces plus eight boundary-wall faces.
  assert.equal(result.metadata.componentCount, 2);
  assert.equal(result.metadata.nonManifoldComponents, 0);
  assert.equal(result.metadata.ambiguousOpenComponents, 0);
  assert.equal(result.metadata.solidifiedOpenComponents, 1);
  assert.equal(result.metadata.outputTriangleCount, 24);
  const bodyTriangles = (meshVertices, values) => {
    const triangles = [];

    for (let offset = 0; offset < values.length; offset += 3) {
      const positions = Array.from(values.slice(offset, offset + 3), (vertex) => {
        const vertexOffset = vertex * 3;

        return `${meshVertices[vertexOffset]},${meshVertices[vertexOffset + 1]},${meshVertices[vertexOffset + 2]}`;
      });

      triangles.push(positions.sort().join('|'));
    }

    return triangles.sort();
  };

  assert.deepEqual(
    bodyTriangles(output.vertices, output.faces.slice(0, body.faces.length)),
    bodyTriangles(body.vertices, body.faces),
  );
  assert.ok(Array.from(weldedEdgeCounts(output).values()).every((count) => count === 2));
  assertFiniteNondegenerate(output);
});

test('two reconverging edge-fan choices recover the closed body without duplicating it', () => {
  const body = boxMesh(2, 2, 2);
  const source = inputMesh(
    [
      ...body.vertices,
      0, 0, 3,
      2, 0, 3,
      2, 2, 3,
      0, 2, 3,
    ],
    [
      ...body.faces,
      // Each vertical fin is smoother with the adjacent vertical body face
      // than that face is with the top. The first normal-only partition thus
      // reconnects all three occurrences; the bounded topology retry restores
      // the already-connected body pair at both edges.
      4, 5, 9, 4, 9, 8,
      6, 7, 11, 6, 11, 10,
    ],
  );
  const result = reinforceLocalWallThickness([source], 0.4, 100);
  const output = result.meshes[0];

  assert.equal(result.metadata.recoveredEdgeFans, 2);
  assert.equal(result.metadata.componentCount, 3);
  assert.equal(result.metadata.nonManifoldComponents, 0);
  assert.equal(result.metadata.solidifiedOpenComponents, 2);
  assert.equal(result.metadata.outputTriangleCount, 36);
  assert.ok(Array.from(weldedEdgeCounts(output).values()).every((count) => count === 2));
  assertFiniteNondegenerate(output);
});

test('orientable open sheet with mixed face winding is normalized and solidified', () => {
  const source = inputMesh(
    [
      0, 0, 0,
      2, 0, 0,
      2, 2, 0,
      0, 2, 0,
    ],
    // Both triangles traverse their shared 0-2 edge as 2 -> 0. Reversing the
    // second triangle yields the ordinary consistently oriented quad.
    [0, 1, 2, 0, 3, 2],
  );
  const result = reinforceLocalWallThickness([source], 0.05, 100);
  const output = result.meshes[0];

  assert.equal(result.metadata.reorientedOpenComponents, 1);
  assert.equal(result.metadata.reorientedOpenFaces, 1);
  assert.equal(result.metadata.ambiguousOpenComponents, 0);
  assert.equal(result.metadata.nonManifoldComponents, 0);
  assert.equal(result.metadata.solidifiedOpenComponents, 1);
  assert.equal(result.metadata.outputTriangleCount, 12);
  assert.ok(Array.from(weldedEdgeCounts(output).values()).every((count) => count === 2));
  assertFiniteNondegenerate(output);
});

test('Float32 shell serialization retains the requested minimum thickness', () => {
  const target = 0.05;
  const source = inputMesh(
    [
      0, 0, 150,
      2, 0, 150,
      2, 2, 150,
      0, 2, 150,
    ],
    [0, 1, 2, 0, 2, 3],
  );
  const result = reinforceLocalWallThickness([source], target, 100);
  const output = result.meshes[0];

  assert.ok(output.vertices instanceof Float32Array);
  assert.equal(result.metadata.solidifiedOpenComponents, 1);

  // Every source weld is emitted as a consecutive front/back pair. At this
  // world coordinate an exact 0.050000 double shell rounds down in Float32;
  // the negligible shell-only safety allowance must keep the serialized pair
  // at or above the user's requested slicer threshold.
  for (let vertex = 0; vertex + 1 < output.vertices.length / 3; vertex += 2) {
    const front = vertex * 3;
    const back = (vertex + 1) * 3;
    const distance = Math.hypot(
      output.vertices[front] - output.vertices[back],
      output.vertices[front + 1] - output.vertices[back + 1],
      output.vertices[front + 2] - output.vertices[back + 2],
    );

    assert.ok(distance >= target);
    assert.ok(distance <= target * 1.002);
  }

  assertFiniteNondegenerate(output);
});

test('right-angle folded sheets use projection-safe miters at 0.03 and 0.05 targets', () => {
  for (const target of [0.03, 0.05]) {
    const source = foldedSheet(Math.PI / 2);
    const result = reinforceLocalWallThickness([source], target, 100);
    const output = result.meshes[0];
    const halfTarget = target * 0.5;

    assert.equal(result.metadata.solidifiedOpenComponents, 1);
    assert.equal(result.metadata.miterLimitedComponents, 0);
    assert.equal(result.metadata.miterLimitedFaces, 0);
    assert.equal(result.metadata.miterLimitedWeldVertices, 0);
    assert.equal(result.metadata.outputTriangleCount, 12);
    assert.equal(result.metadata.testedSamples, 0);
    assertFoldFacePlaneOffsets(source, output, target);

    for (const vertex of [0, 3]) {
      const sourceOffset = vertex * 3;
      const frontOffset = vertex * 6;
      const displacement = Math.hypot(
        output.vertices[frontOffset] - source.vertices[sourceOffset],
        output.vertices[frontOffset + 1] - source.vertices[sourceOffset + 1],
        output.vertices[frontOffset + 2] - source.vertices[sourceOffset + 2],
      );

      assert.ok(displacement >= halfTarget - 1e-7);
      assert.ok(displacement <= halfTarget * 1.002 + 1e-7);
    }

    for (const vertex of [1, 2]) {
      const sourceOffset = vertex * 3;
      const frontOffset = vertex * 6;
      const displacement = Math.hypot(
        output.vertices[frontOffset] - source.vertices[sourceOffset],
        output.vertices[frontOffset + 1] - source.vertices[sourceOffset + 1],
        output.vertices[frontOffset + 2] - source.vertices[sourceOffset + 2],
      );

      assert.ok(displacement >= halfTarget * Math.SQRT2 - 1e-7);
      assert.ok(displacement <= halfTarget * Math.SQRT2 * 1.002 + 1e-7);
    }

    assert.ok(Array.from(weldedEdgeCounts(output).values()).every((count) => count === 2));
    assertFiniteNondegenerate(output);
  }
});

test('near-backfold becomes overlapping safe shell patches instead of an unbounded miter', () => {
  const target = 0.05;
  const source = foldedSheet(160 * Math.PI / 180);
  const result = reinforceLocalWallThickness([source], target, 100);
  const output = result.meshes[0];

  assert.equal(result.metadata.componentCount, 2);
  assert.equal(result.metadata.creaseSplitComponents, 1);
  assert.equal(result.metadata.creaseSplitEdges, 1);
  assert.equal(result.metadata.creaseSplitPatches, 2);
  assert.equal(result.metadata.solidifiedOpenComponents, 2);
  assert.equal(result.metadata.ambiguousOpenComponents, 0);
  assert.equal(result.metadata.miterLimitedComponents, 0);
  assert.equal(result.metadata.miterLimitedFaces, 0);
  assert.equal(result.metadata.miterLimitedWeldVertices, 0);
  assert.equal(result.metadata.outputTriangleCount, 16);
  assert.equal(result.metadata.testedSamples, 40);
  assert.equal(result.metadata.localThinFacePairs, 0);

  for (let vertex = 0; vertex + 1 < output.vertices.length / 3; vertex += 2) {
    const frontOffset = vertex * 3;
    const displacement = Math.hypot(
      output.vertices[frontOffset] - output.vertices[frontOffset + 3],
      output.vertices[frontOffset + 1] - output.vertices[frontOffset + 4],
      output.vertices[frontOffset + 2] - output.vertices[frontOffset + 5],
    );

    assert.ok(displacement >= target - 1e-7);
    assert.ok(displacement <= target * 1.002 + 1e-7);
  }

  assert.ok(Array.from(weldedEdgeCounts(output).values()).every((count) => count === 2));
  assertFiniteNondegenerate(output);
});

test('curved orientable open strip becomes a target-thickness watertight shell', () => {
  const radius = 5;
  const height = 2;
  const target = 0.4;
  const angles = [0, Math.PI / 8, Math.PI / 4, Math.PI * 3 / 8, Math.PI / 2];
  const vertices = [];
  const normals = [];
  const faces = [];

  for (const angle of angles) {
    for (const z of [0, height]) {
      vertices.push(radius * Math.cos(angle), radius * Math.sin(angle), z);
      normals.push(Math.cos(angle), Math.sin(angle), 0);
    }
  }

  for (let segment = 0; segment + 1 < angles.length; segment++) {
    const a = segment * 2;
    const d = a + 1;
    const b = a + 2;
    const c = a + 3;

    faces.push(a, b, c, a, c, d);
  }

  const source = inputMesh(vertices, faces, normals);
  const result = reinforceLocalWallThickness([source], target, 100);
  const output = result.meshes[0];
  const sourceTriangles = faces.length / 3;
  const boundaryEdges = angles.length * 2;

  assert.equal(result.metadata.solidifiedOpenComponents, 1);
  assert.equal(result.metadata.outputTriangleCount, sourceTriangles * 2 + boundaryEdges * 2);
  assert.ok(Array.from(weldedEdgeCounts(output).values()).every((count) => count === 2));

  for (let vertex = 0; vertex + 1 < output.vertices.length / 3; vertex += 2) {
    const a = vertex * 3;
    const b = (vertex + 1) * 3;
    const distance = Math.hypot(
      output.vertices[a] - output.vertices[b],
      output.vertices[a + 1] - output.vertices[b + 1],
      output.vertices[a + 2] - output.vertices[b + 2],
    );

    assert.ok(distance >= target - 1e-4);
  }

  assertFiniteNondegenerate(output);
});
