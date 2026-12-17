const CREASE_COSINE = 0.8191520442889918; // cos(35 degrees)
const HEIGHT_RANGE = 0.2;
const IMPORTANCE_MOBILITY = 0.8;
const LAMBDA = 0.42;
const MU = -0.21;
const MAXIMUM_PASSES = 8;
const MINIMUM_EDGE_LENGTH = 1e-8;
const CHANGE_EPSILON = 1e-6;

export interface StlReliefSmoothingOptions {
  baseVertices: ArrayLike<number>;
  faces: ArrayLike<number>;
  heights: Float32Array;
  importance?: Float32Array;
  normals: ArrayLike<number>;
  passes: number;
  protectedVertices?: ArrayLike<number>;
  /** One byte per face: zero omits the face from the printable surface. */
  visibleFaces?: Uint8Array;
  /** Bit 0 means visible and bit 1 means cut. Mixed vertices are pinned. */
  vertexVisibility?: Uint8Array;
}

export interface StlReliefSmoothingResult {
  affectedVertices: number;
  maximumChange: number;
  passes: number;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function edgeWeight(
  options: StlReliefSmoothingOptions,
  heights: Float32Array,
  a: number,
  b: number,
): number {
  const vertexA = a * 3;
  const vertexB = b * 3;
  const normalDot = options.normals[vertexA] * options.normals[vertexB]
    + options.normals[vertexA + 1] * options.normals[vertexB + 1]
    + options.normals[vertexA + 2] * options.normals[vertexB + 2];

  if (!Number.isFinite(normalDot) || normalDot <= CREASE_COSINE) {
    return 0;
  }

  const dx = options.baseVertices[vertexA] - options.baseVertices[vertexB];
  const dy = options.baseVertices[vertexA + 1] - options.baseVertices[vertexB + 1];
  const dz = options.baseVertices[vertexA + 2] - options.baseVertices[vertexB + 2];
  const edgeLength = Math.hypot(dx, dy, dz);

  if (!Number.isFinite(edgeLength) || edgeLength <= MINIMUM_EDGE_LENGTH) {
    return 0;
  }

  const range = (heights[a] - heights[b]) / HEIGHT_RANGE;
  const bilateral = 1 / Math.pow(1 + range * range, 2);
  const crease = clamp((normalDot - CREASE_COSINE) / (1 - CREASE_COSINE), 0, 1);

  return bilateral * crease * crease / edgeLength;
}

function vertexMobility(options: StlReliefSmoothingOptions, vertex: number): number {
  if ((options.protectedVertices && options.protectedVertices[vertex])
    || (options.vertexVisibility && options.vertexVisibility[vertex] !== 1)) {
    return 0;
  }

  const importance = options.importance ? clamp(options.importance[vertex], 0, 1) : 0;

  // Confirmed trim can still be rounded along its run, but its extrema move
  // much less than block-compression noise in the surrounding relief.
  return 1 - IMPORTANCE_MOBILITY * importance * importance;
}

function accumulateEdge(
  options: StlReliefSmoothingOptions,
  heights: Float32Array,
  sums: Float32Array,
  weights: Float32Array,
  a: number,
  b: number,
): void {
  const weight = edgeWeight(options, heights, a, b);

  if (weight > 0) {
    sums[a] += heights[b] * weight;
    sums[b] += heights[a] * weight;
    weights[a] += weight;
    weights[b] += weight;
  }
}

function accumulateNeighbors(
  options: StlReliefSmoothingOptions,
  heights: Float32Array,
  sums: Float32Array,
  weights: Float32Array,
): void {
  sums.fill(0);
  weights.fill(0);

  for (let face = 0, faceIndex = 0; face + 2 < options.faces.length; face += 3, faceIndex++) {
    if (options.visibleFaces && !options.visibleFaces[faceIndex]) {
      continue;
    }

    const a = options.faces[face];
    const b = options.faces[face + 1];
    const c = options.faces[face + 2];

    accumulateEdge(options, heights, sums, weights, a, b);
    accumulateEdge(options, heights, sums, weights, b, c);
    accumulateEdge(options, heights, sums, weights, c, a);
  }
}

function vertexMasses(options: StlReliefSmoothingOptions): Float32Array {
  const masses = new Float32Array(options.heights.length);

  for (let face = 0, faceIndex = 0; face + 2 < options.faces.length; face += 3, faceIndex++) {
    if (options.visibleFaces && !options.visibleFaces[faceIndex]) {
      continue;
    }

    const a = options.faces[face];
    const b = options.faces[face + 1];
    const c = options.faces[face + 2];
    const offsetA = a * 3;
    const offsetB = b * 3;
    const offsetC = c * 3;
    const abx = options.baseVertices[offsetB] - options.baseVertices[offsetA];
    const aby = options.baseVertices[offsetB + 1] - options.baseVertices[offsetA + 1];
    const abz = options.baseVertices[offsetB + 2] - options.baseVertices[offsetA + 2];
    const acx = options.baseVertices[offsetC] - options.baseVertices[offsetA];
    const acy = options.baseVertices[offsetC + 1] - options.baseVertices[offsetA + 1];
    const acz = options.baseVertices[offsetC + 2] - options.baseVertices[offsetA + 2];
    const crossX = aby * acz - abz * acy;
    const crossY = abz * acx - abx * acz;
    const crossZ = abx * acy - aby * acx;
    const mass = Math.hypot(crossX, crossY, crossZ) / 6;

    if (Number.isFinite(mass) && mass > 0) {
      masses[a] += mass;
      masses[b] += mass;
      masses[c] += mass;
    }
  }

  return masses;
}

function smoothStep(
  options: StlReliefSmoothingOptions,
  original: Float32Array,
  current: Float32Array,
  next: Float32Array,
  sums: Float32Array,
  weights: Float32Array,
  coefficient: number,
  maximumChange: number,
): void {
  accumulateNeighbors(options, current, sums, weights);

  for (let vertex = 0; vertex < current.length; vertex++) {
    const mobility = vertexMobility(options, vertex);

    if (mobility > 0 && weights[vertex] > 0) {
      const average = sums[vertex] / weights[vertex];
      const value = current[vertex] + coefficient * mobility * (average - current[vertex]);

      next[vertex] = clamp(value, Math.max(-1, original[vertex] - maximumChange), Math.min(1, original[vertex] + maximumChange));
    } else {
      next[vertex] = current[vertex];
    }
  }
}

function preserveMeanHeight(
  options: StlReliefSmoothingOptions,
  reference: Float32Array,
  values: Float32Array,
  masses: Float32Array,
  original: Float32Array,
  maximumChange: number,
): void {
  let referenceMean = 0;
  let valueMean = 0;
  let totalMass = 0;

  for (let vertex = 0; vertex < values.length; vertex++) {
    if (vertexMobility(options, vertex) > 0 && masses[vertex] > 0) {
      referenceMean += reference[vertex] * masses[vertex];
      valueMean += values[vertex] * masses[vertex];
      totalMass += masses[vertex];
    }
  }

  if (totalMass <= 0) {
    return;
  }

  const correction = (referenceMean - valueMean) / totalMass;

  if (!Number.isFinite(correction)) {
    return;
  }

  for (let vertex = 0; vertex < values.length; vertex++) {
    if (vertexMobility(options, vertex) > 0 && masses[vertex] > 0) {
      values[vertex] = clamp(
        values[vertex] + correction,
        Math.max(-1, original[vertex] - maximumChange),
        Math.min(1, original[vertex] + maximumChange),
      );
    }
  }
}

/**
 * Smooth only normalized, texture-derived relief on an already-refined mesh.
 * Base positions never move. Creases, source boundaries, alpha transitions,
 * and high-confidence trim receive progressively less or zero mobility.
 */
export function smoothStlRelief(options: StlReliefSmoothingOptions): StlReliefSmoothingResult {
  const vertexCount = options.heights.length;
  const passes = Math.max(0, Math.min(MAXIMUM_PASSES, Math.floor(options.passes)));

  if (passes === 0 || vertexCount === 0 || options.faces.length < 3) {
    return { affectedVertices: 0, maximumChange: 0, passes };
  }

  const original = new Float32Array(options.heights);
  let current = new Float32Array(options.heights);
  let next = new Float32Array(vertexCount);
  const sums = new Float32Array(vertexCount);
  const weights = new Float32Array(vertexCount);
  const masses = vertexMasses(options);
  const cycleReference = new Float32Array(vertexCount);
  const maximumAllowedChange = Math.min(0.28, 0.08 + passes * 0.04);

  for (let pass = 0; pass < passes; pass++) {
    cycleReference.set(current);

    smoothStep(options, original, current, next, sums, weights, LAMBDA, maximumAllowedChange);
    [current, next] = [next, current];
    smoothStep(options, original, current, next, sums, weights, MU, maximumAllowedChange);
    preserveMeanHeight(options, cycleReference, next, masses, original, maximumAllowedChange);
    [current, next] = [next, current];
  }

  let affectedVertices = 0;
  let maximumChange = 0;

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const change = Math.abs(current[vertex] - original[vertex]);

    if (change > CHANGE_EPSILON) {
      affectedVertices += 1;
      maximumChange = Math.max(maximumChange, change);
    }

    options.heights[vertex] = current[vertex];
  }

  return { affectedVertices, maximumChange, passes };
}
