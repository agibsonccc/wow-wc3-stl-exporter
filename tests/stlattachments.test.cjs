const assert = require('node:assert/strict');
const test = require('node:test');
const {
  isStlBroadSheetAttachmentGroup,
  planStlAttachmentConnectors,
  selectStlStructuralAttachmentGroups,
} = require('../dist/cjs/utils/mdlx/stlattachments');

function structuralGroup(minimumX, maximumX, y = 0) {
  const vertices = [];

  // Repetition models a subdivided two-face authored card. The attachment
  // planner samples positions, so duplicate STL corners do not bias distance.
  for (let triangle = 0; triangle < 128; triangle++) {
    vertices.push(
      minimumX, y, 0,
      maximumX, y, 0,
      minimumX, y + 4, 4,
    );
  }

  return { triangleCount: 128, vertProperties: new Float32Array(vertices) };
}

test('nearby substantial solids receive a minimum spanning attachment chain', () => {
  const groups = [
    structuralGroup(0, 4),
    structuralGroup(5.5, 9.5),
    structuralGroup(11, 15),
  ];
  const connectors = planStlAttachmentConnectors(groups, 1);

  assert.equal(connectors.length, 2);
  assert.deepEqual(connectors.map((connector) => connector.gap), [1.5, 1.5]);
});

test('large gaps and relief-sized islands are not webbed together', () => {
  const reliefVertices = [];

  for (let triangle = 0; triangle < 128; triangle++) {
    reliefVertices.push(5.5, 0, 0, 6, 0, 0, 5.5, 0.5, 0.5);
  }

  const relief = {
    triangleCount: 128,
    vertProperties: new Float32Array(reliefVertices),
  };
  const connectors = planStlAttachmentConnectors([
    structuralGroup(0, 4),
    relief,
    structuralGroup(13, 17),
  ], 1);

  assert.deepEqual(connectors, []);
});

test('near-coincident surfaces join the forest without a visible bridge', () => {
  const connectors = planStlAttachmentConnectors([
    structuralGroup(0, 4),
    structuralGroup(4.1, 8.1),
  ], 1);

  assert.deepEqual(connectors, []);
});

test('post-boolean planning makes near-coincident solids genuinely connected', () => {
  const connectors = planStlAttachmentConnectors([
    structuralGroup(0, 4),
    structuralGroup(4.1, 8.1),
  ], 1, true);

  assert.equal(connectors.length, 1);
  assert.ok(Math.abs(connectors[0].gap - 0.1) < 1e-6);
});

test('structural selection retains narrow transition cards while capping relief debris', () => {
  const anchor = structuralGroup(0, 4);
  anchor.triangleCount = 2000;
  const transition = structuralGroup(4.5, 8.5);
  transition.triangleCount = 64;
  const tiny = {
    triangleCount: 1000,
    vertProperties: new Float32Array([9, 0, 0, 9.5, 0, 0, 9, 0.5, 0.5]),
  };
  const selected = selectStlStructuralAttachmentGroups([
    anchor, transition, tiny,
  ], 1, 1024, 64);

  assert.deepEqual(selected, [anchor, transition]);
});

function closedBoxGroup(length, width, thickness, transform = (point) => point) {
  const source = [
    [0, 0, 0], [length, 0, 0], [length, width, 0], [0, width, 0],
    [0, 0, thickness], [length, 0, thickness],
    [length, width, thickness], [0, width, thickness],
  ];
  const points = source.map(transform);
  const faces = [
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
  ];
  const vertices = [];

  for (const index of faces) vertices.push(...points[index]);

  return {
    triangleCount: faces.length / 3,
    vertProperties: new Float32Array(vertices),
  };
}

test('broad sheet recognition is rotation invariant for plume and cloth cards', () => {
  const angle = Math.PI / 5;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const card = closedBoxGroup(5, 1.5, 0.02, ([x, y, z]) => [
    x * cosine - z * sine,
    y,
    x * sine + z * cosine,
  ]);

  assert.equal(isStlBroadSheetAttachmentGroup(card, 0.4), true);
});

test('narrow necklace cords are not treated as broad sheet attachments', () => {
  const straightCord = closedBoxGroup(5, 0.08, 0.08);

  // Four thin segments form an overall two-dimensional loop. The combined
  // bounds alone look card-like, but its occupied surface remains cord-like.
  const loopSegments = [
    closedBoxGroup(5, 0.08, 0.08),
    closedBoxGroup(5, 0.08, 0.08, ([x, y, z]) => [x, y + 4.92, z]),
    closedBoxGroup(5, 0.08, 0.08, ([x, y, z]) => [y, x, z]),
    closedBoxGroup(5, 0.08, 0.08, ([x, y, z]) => [y + 4.92, x, z]),
  ];
  const loop = {
    triangleCount: loopSegments.reduce((sum, group) => sum + group.triangleCount, 0),
    vertProperties: new Float32Array(loopSegments.reduce((values, group) => (
      values.concat(Array.from(group.vertProperties))
    ), [])),
  };

  assert.equal(isStlBroadSheetAttachmentGroup(straightCord, 0.4), false);
  assert.equal(isStlBroadSheetAttachmentGroup(loop, 0.4), false);
});
