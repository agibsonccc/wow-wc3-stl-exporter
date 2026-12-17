import assert from 'node:assert/strict';
import test from 'node:test';
import { smoothStlRelief } from '../src/utils/mdlx/stlsmoothing.ts';

function gridFixture(size = 17) {
  const vertexCount = size * size;
  const baseVertices = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const heights = new Float32Array(vertexCount);
  const importance = new Float32Array(vertexCount);
  const protectedVertices = new Uint8Array(vertexCount);
  const faces = [];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const vertex = y * size + x;

      baseVertices[vertex * 3] = x;
      baseVertices[vertex * 3 + 1] = y;
      normals[vertex * 3 + 2] = 1;
      protectedVertices[vertex] = x === 0 || y === 0 || x === size - 1 || y === size - 1 ? 1 : 0;
    }
  }

  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const a = y * size + x;
      const b = a + 1;
      const c = a + size;
      const d = c + 1;

      faces.push(a, b, d, a, d, c);
    }
  }

  return { baseVertices, faces, heights, importance, normals, protectedVertices, size };
}

function regionRms(values, size, start, end, target) {
  let squared = 0;
  let count = 0;

  for (let y = 2; y < size - 2; y++) {
    for (let x = start; x <= end; x++) {
      const delta = values[y * size + x] - target;

      squared += delta * delta;
      count += 1;
    }
  }

  return Math.sqrt(squared / count);
}

test('disabled smoothing is an exact identity', () => {
  const fixture = gridFixture(5);

  for (let vertex = 0; vertex < fixture.heights.length; vertex++) {
    fixture.heights[vertex] = Math.sin(vertex) * 0.5;
  }

  const original = new Float32Array(fixture.heights);
  const result = smoothStlRelief({ ...fixture, passes: 0 });

  assert.deepEqual(fixture.heights, original);
  assert.equal(result.affectedVertices, 0);
  assert.equal(result.maximumChange, 0);
});

test('resin preset reduces block noise without moving protected boundaries', () => {
  const fixture = gridFixture();
  const { heights, importance, protectedVertices, size } = fixture;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const vertex = y * size + x;
      const signal = x < 8 ? -0.45 : (x > 8 ? 0.45 : 0);
      const blockNoise = ((x + y) & 1 ? 1 : -1) * 0.08;

      heights[vertex] = signal + blockNoise;
      importance[vertex] = Math.abs(x - 8) <= 1 ? 1 : 0;
    }
  }

  const original = new Float32Array(heights);
  const beforeRms = (regionRms(original, size, 2, 5, -0.45)
    + regionRms(original, size, 11, 14, 0.45)) * 0.5;
  const result = smoothStlRelief({ ...fixture, passes: 2 });
  const afterRms = (regionRms(heights, size, 2, 5, -0.45)
    + regionRms(heights, size, 11, 14, 0.45)) * 0.5;

  assert.ok(afterRms < beforeRms * 0.85, `${beforeRms} -> ${afterRms}`);
  assert.ok(result.affectedVertices > 0);
  assert.ok(result.maximumChange <= 0.160001);

  for (let vertex = 0; vertex < heights.length; vertex++) {
    assert.ok(Number.isFinite(heights[vertex]));

    if (protectedVertices[vertex]) {
      assert.equal(heights[vertex], original[vertex]);
    }
  }
});

test('crease and alpha-transition vertices remain pinned', () => {
  const baseVertices = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
    1, 1, 0,
    2, 0, 0,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 1, 0,
  ]);
  const heights = new Float32Array([0, 0.4, -0.4, 0.8, -0.8]);
  const original = new Float32Array(heights);
  const faces = [0, 1, 2, 1, 3, 2, 1, 4, 3];
  const visibleFaces = new Uint8Array([1, 0, 1]);
  const vertexVisibility = new Uint8Array([1, 3, 3, 3, 1]);

  smoothStlRelief({
    baseVertices,
    faces,
    heights,
    normals,
    passes: 4,
    visibleFaces,
    vertexVisibility,
  });

  assert.equal(heights[1], original[1]);
  assert.equal(heights[2], original[2]);
  assert.equal(heights[3], original[3]);
  assert.equal(heights[4], original[4]);
});
