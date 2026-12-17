const DEGENERATE_EPSILON = 1e-20;
const POSITION_EPSILON = 1e-8;
const OPPOSING_NORMAL_DOT = -0.25;
const BVH_LEAF_TRIANGLES = 8;
const MAXIMUM_LINE_SEARCH_STEPS = 9;
const EDGE_FAN_NORMAL_AMBIGUITY_EPSILON = 1e-6;
const MINIMUM_MITER_PROJECTION = 0.25;
const EXTREME_CREASE_DOT = 0.25881904510252074; // cos(75 degrees)
// Broad cloth should be materially large at the intended print scale. Combined
// with the boundary complexity, this excludes small hair/gear sheets and large
// bodies that merely have a few attachment holes. Boundary edges scale linearly
// while faces scale quadratically under subdivision, so dividing by sqrt(faces)
// keeps classification stable at every smoothing level.
const BROAD_OPEN_SHEET_SPAN_FACTOR = 40;
const BROAD_OPEN_SHEET_BOUNDARY_COMPLEXITY = 1;
// A centered signed-volume contribution separates an enclosing body surface
// from a bent zero-volume card without depending on the model's world-space
// origin. A closed convex surface is roughly 0.5 by this normalization; an
// open body with several holes remains comfortably above this threshold.
const OPEN_VOLUME_FILL_RATIO = 0.02;
// The area-weighted normal sum of a nearly enclosing surface largely cancels
// out, while the normals of a bent card still point in one dominant direction.
// This lets a one-loop limb/body fragment be capped without misclassifying a
// curved cloth or hair card as a volume.
const OPEN_VOLUME_MAXIMUM_NORMAL_COHERENCE = 0.55;
// Ear clipping remains bounded for browser exports. Larger spatial contours
// use the linear fallback cap after the centered-volume classifier has already
// established that the component is body-like rather than a sheet.
const MAX_CAP_EAR_CLIP_VERTICES = 64;
// STL stores positions as Float32. A requested 0.05 unit shell can otherwise
// serialize a few millionths below 0.05 when it sits tens or hundreds of units
// from the origin. Keep this shell-only allowance negligible while ensuring a
// slicer using an exact threshold does not reject an otherwise valid wall.
const SHELL_NUMERIC_SAFETY_SCALE = 1.001;
// Dense organic subdivision makes most triangles much smaller than the print
// target. Only retain the extra edge/tip probes on triangles large enough to
// hide a meaningful sub-target taper, keeping the browser ray budget bounded.
const FEATURE_SAMPLE_MINIMUM_EDGE_FACTOR = 0.5;

const SAMPLE_BARYCENTRICS: ReadonlyArray<readonly [number, number, number]> = [
  [1 / 3, 1 / 3, 1 / 3],
  [0.6, 0.2, 0.2],
  [0.2, 0.6, 0.2],
  [0.2, 0.2, 0.6],
];

// Interior-only probes miss spear points and cut cloth rims: the printable
// width can fall below target entirely inside the outer 20% of a triangle.
// These probes cover each corner and edge while staying far enough inside the
// source face to avoid numerical hits on an adjoining face.
const FEATURE_SAMPLE_BARYCENTRICS: ReadonlyArray<readonly [number, number, number]> = [
  [0.9, 0.05, 0.05],
  [0.05, 0.9, 0.05],
  [0.05, 0.05, 0.9],
  [0.475, 0.475, 0.05],
  [0.05, 0.475, 0.475],
  [0.475, 0.05, 0.475],
];
const ALL_SAMPLE_BARYCENTRICS = [...SAMPLE_BARYCENTRICS, ...FEATURE_SAMPLE_BARYCENTRICS];

export interface StlLocalThicknessIndexedMesh {
  broadSheetFaces?: ArrayLike<number>;
  faces: ArrayLike<number>;
  normals: ArrayLike<number>;
  vertices: ArrayLike<number>;
  weldIds: ArrayLike<number>;
}

export interface StlLocalThicknessMesh {
  componentIds?: Uint32Array;
  faces: Uint32Array;
  normals: Float32Array;
  vertices: Float32Array;
  weldIds: Uint32Array;
}

export interface StlLocalThicknessMetadata {
  addedTriangles: number;
  ambiguousOpenComponents: number;
  broadOpenComponents: number;
  removedNestedInteriorComponents: number;
  removedNestedInteriorTriangles: number;
  sealedOpenVolumeComponents: number;
  sealedOpenVolumeCapTriangles: number;
  thickenedOpenSheetComponents: number;
  attenuatedLocalAdjustmentComponents: number;
  attenuatedThinFacePairs: number;
  adjustedLocalComponents: number;
  adjustedThinFacePairs: number;
  capLimitedComponents: number;
  componentCount: number;
  creaseSplitComponents: number;
  creaseSplitEdges: number;
  creaseSplitPatches: number;
  failedLocalRepairComponents: number;
  failedLocalThinFacePairs: number;
  hitSamples: number;
  limited: boolean;
  localThinFacePairs: number;
  localThinFaces: number;
  maximumDisplacement: number;
  miterLimitedComponents: number;
  miterLimitedFaces: number;
  miterLimitedWeldVertices: number;
  movedWeldVertices: number;
  nonManifoldComponents: number;
  outputTriangleCount: number;
  recoveredEdgeFans: number;
  reorientedOpenComponents: number;
  reorientedOpenFaces: number;
  skippedInvalidTriangles: number;
  solidifiedOpenComponents: number;
  sourceTriangleCount: number;
  testedSamples: number;
  validSourceTriangleCount: number;
}

export interface StlLocalThicknessResult {
  meshes: StlLocalThicknessMesh[];
  metadata: StlLocalThicknessMetadata;
}

interface SourceFace {
  area2: number;
  broadSheet: boolean;
  indices: [number, number, number];
  normal: [number, number, number];
  sourceFace: number;
  welds: [number, number, number];
}

interface EdgeOccurrence {
  a: number;
  b: number;
  face: number;
}

interface EdgeOccurrencePair {
  first: EdgeOccurrence;
  preferred: boolean;
  second: EdgeOccurrence;
  score: number;
}

interface SourceComponent {
  boundary: EdgeOccurrence[];
  broadSheetHint: boolean;
  centeredSignedVolume6: number;
  componentSpan: number;
  faces: SourceFace[];
  nonManifold: boolean;
  normalCoherence: number;
  repairShellClearance: boolean;
  reverseWinding: boolean;
  signedVolume6: number;
  solidifiable: boolean;
  surfaceArea2: number;
  thicknessSafe: boolean;
  weldPoints: Map<number, WeldPoint>;
}

interface WeldPoint {
  count: number;
  first: [number, number, number];
  maximumDistance: number;
  minimumPositiveProjection: number;
  normal: [number, number, number];
  position: [number, number, number];
  projectionSafe: boolean;
}

interface MutableMesh {
  componentIds: number[];
  faces: number[];
  normals: number[];
  thicknessSafeFaces: boolean[];
  vertices: number[];
  weldIds: number[];
}

interface SolidifiedComponentResult {
  limitedFaces: number;
  limitedWeldVertices: number;
  mesh: MutableMesh;
}

interface BoundaryLoop {
  area: number;
  welds: number[];
}

interface CapTriangle {
  a: number;
  b: number;
  c: number;
}

interface SealedComponentResult {
  capTriangles: CapTriangle[];
  mesh: MutableMesh;
}

interface FallbackBoundaryCap {
  apex: [number, number, number];
  normal: [number, number, number];
  triangles: CapTriangle[];
}

interface ComponentRecord {
  component: SourceComponent;
  componentId: number;
  maximum: [number, number, number];
  meshIndex: number;
  minimum: [number, number, number];
}

function isBroadOpenSheet(
  component: SourceComponent,
  broadThickness: number,
  minimumBoundaryComplexity = BROAD_OPEN_SHEET_BOUNDARY_COMPLEXITY,
): boolean {
  if (!(broadThickness > 0) || component.faces.length === 0) {
    return false;
  }

  const boundaryComplexity = component.boundary.length / Math.sqrt(component.faces.length);

  if (boundaryComplexity < minimumBoundaryComplexity) {
    return false;
  }

  const minimum = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const maximum = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

  for (const point of component.weldPoints.values()) {
    for (let axis = 0; axis < 3; axis++) {
      minimum[axis] = Math.min(minimum[axis], point.position[axis]);
      maximum[axis] = Math.max(maximum[axis], point.position[axis]);
    }
  }

  const maximumSpan = Math.max(
    maximum[0] - minimum[0],
    maximum[1] - minimum[1],
    maximum[2] - minimum[2],
  );

  return Number.isFinite(maximumSpan)
    && maximumSpan >= broadThickness * BROAD_OPEN_SHEET_SPAN_FACTOR;
}

function componentBounds(component: SourceComponent): {
  minimum: [number, number, number];
  maximum: [number, number, number];
} {
  const minimum: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const maximum: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  for (const point of component.weldPoints.values()) {
    for (let axis = 0; axis < 3; axis++) {
      minimum[axis] = Math.min(minimum[axis], point.position[axis]);
      maximum[axis] = Math.max(maximum[axis], point.position[axis]);
    }
  }

  return { minimum, maximum };
}

/**
 * A hollow printable body is represented by two nested closed shells. The
 * inner shell is normally wound in the opposite direction and has a similar
 * span to the outer shell. Remove only that conservative pattern; small
 * negative-wound details (teeth, eyes, weapons, etc.) remain untouched.
 */
function findNestedInteriorComponents(records: ComponentRecord[]): Set<number> {
  const removed = new Set<number>();

  for (const inner of records) {
    const innerComponent = inner.component;
    const innerVolume = Math.abs(innerComponent.signedVolume6);

    if (innerComponent.boundary.length !== 0
      || innerComponent.signedVolume6 >= 0
      || !Number.isFinite(innerVolume)
      || innerVolume <= 0
      || innerComponent.faces.length < 4) continue;

    const innerSpan = innerComponent.componentSpan;

    for (const outer of records) {
      if (outer === inner
        || outer.meshIndex !== inner.meshIndex
        || outer.component.boundary.length !== 0
        || outer.component.signedVolume6 <= 0
        || outer.component.faces.length < 4) continue;

      const outerVolume = Math.abs(outer.component.signedVolume6);
      const outerSpan = outer.component.componentSpan;

      if (!Number.isFinite(outerVolume) || outerVolume <= 0
        || !(outerSpan > POSITION_EPSILON)
        || !(innerSpan >= outerSpan * 0.35)
        || !(innerSpan <= outerSpan * 1.01)) continue;

      const margin = Math.max(POSITION_EPSILON * 100, outerSpan * 1e-5);
      let contained = true;

      for (let axis = 0; axis < 3; axis++) {
        if (inner.minimum[axis] <= outer.minimum[axis] + margin
          || inner.maximum[axis] >= outer.maximum[axis] - margin) {
          contained = false;
          break;
        }
      }

      if (!contained) continue;

      const volumeRatio = innerVolume / outerVolume;

      if (volumeRatio >= 0.05 && volumeRatio <= 0.95) {
        removed.add(inner.componentId);
        break;
      }
    }
  }

  return removed;
}

interface RayTriangle {
  boundsMaximum: [number, number, number];
  boundsMinimum: [number, number, number];
  centroid: [number, number, number];
  componentId: number;
  faceOffset: number;
  indices: [number, number, number];
  meshIndex: number;
  normal: [number, number, number];
  welds: [number, number, number];
}

interface BvhNode {
  boundsMaximum: [number, number, number];
  boundsMinimum: [number, number, number];
  left?: BvhNode;
  right?: BvhNode;
  triangles?: number[];
}

interface DisplacementRequest {
  componentId: number;
  maximum: number;
  weight: number;
  x: number;
  y: number;
  z: number;
}

class DisjointSet {
  parent: Int32Array;
  rank: Uint8Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    this.rank = new Uint8Array(size);

    for (let index = 0; index < size; index++) {
      this.parent[index] = index;
    }
  }

  find(value: number): number {
    let root = value;

    while (this.parent[root] !== root) {
      root = this.parent[root];
    }

    while (this.parent[value] !== value) {
      const parent = this.parent[value];

      this.parent[value] = root;
      value = parent;
    }

    return root;
  }

  union(a: number, b: number): void {
    let rootA = this.find(a);
    let rootB = this.find(b);

    if (rootA === rootB) {
      return;
    }

    if (this.rank[rootA] < this.rank[rootB]) {
      [rootA, rootB] = [rootB, rootA];
    }

    this.parent[rootB] = rootA;

    if (this.rank[rootA] === this.rank[rootB]) {
      this.rank[rootA] += 1;
    }
  }
}

function pairedKey(a: number, b: number): number {
  const lower = Math.min(a, b);
  const upper = Math.max(a, b);

  return upper * (upper + 1) * 0.5 + lower;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize(x: number, y: number, z: number): [number, number, number] | null {
  const length = Math.hypot(x, y, z);

  if (!Number.isFinite(length) || length <= POSITION_EPSILON) {
    return null;
  }

  return [x / length, y / length, z / length];
}

function finitePoint(values: ArrayLike<number>, offset: number): boolean {
  return Number.isFinite(values[offset])
    && Number.isFinite(values[offset + 1])
    && Number.isFinite(values[offset + 2]);
}

function triangleNormal(
  vertices: ArrayLike<number>,
  a: number,
  b: number,
  c: number,
): { area2: number; normal: [number, number, number] } | null {
  const offsetA = a * 3;
  const offsetB = b * 3;
  const offsetC = c * 3;

  if (!finitePoint(vertices, offsetA) || !finitePoint(vertices, offsetB) || !finitePoint(vertices, offsetC)) {
    return null;
  }

  const abx = vertices[offsetB] - vertices[offsetA];
  const aby = vertices[offsetB + 1] - vertices[offsetA + 1];
  const abz = vertices[offsetB + 2] - vertices[offsetA + 2];
  const acx = vertices[offsetC] - vertices[offsetA];
  const acy = vertices[offsetC + 1] - vertices[offsetA + 1];
  const acz = vertices[offsetC + 2] - vertices[offsetA + 2];
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  const area2 = Math.hypot(nx, ny, nz);

  if (!Number.isFinite(area2) || area2 * area2 <= DEGENERATE_EPSILON) {
    return null;
  }

  return { area2, normal: [nx / area2, ny / area2, nz / area2] };
}

function canonicalWeldIds(input: StlLocalThicknessIndexedMesh, vertexCount: number): number[] {
  const result = new Array<number>(vertexCount);
  const ids = new Map<string, number>();

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const supplied = input.weldIds && vertex < input.weldIds.length ? input.weldIds[vertex] : vertex;
    const key = Number.isFinite(supplied) ? `w${Math.floor(supplied)}` : `v${vertex}`;
    let id = ids.get(key);

    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }

    result[vertex] = id;
  }

  return result;
}

function oppositeEdgeDirections(a: EdgeOccurrence, b: EdgeOccurrence): boolean {
  return a.a === b.b && a.b === b.a;
}

/**
 * Select a deterministic, locally best matching across a branched welded edge.
 * Equal-scoring choices that share an occurrence are left unresolved: choosing
 * either one would arbitrarily join two sheets that are indistinguishable from
 * the available geometry.
 */
function pairedEdgeFanOccurrences(
  occurrences: EdgeOccurrence[],
  faces: SourceFace[],
  preferredRoots?: number[],
): EdgeOccurrencePair[] | null {
  const candidates: EdgeOccurrencePair[] = [];

  for (let first = 0; first < occurrences.length; first++) {
    for (let second = first + 1; second < occurrences.length; second++) {
      const occurrenceA = occurrences[first];
      const occurrenceB = occurrences[second];

      if (!oppositeEdgeDirections(occurrenceA, occurrenceB)) continue;

      candidates.push({
        first: occurrenceA,
        preferred: !!preferredRoots
          && preferredRoots[occurrenceA.face] === preferredRoots[occurrenceB.face],
        second: occurrenceB,
        score: dot(faces[occurrenceA.face].normal, faces[occurrenceB.face].normal),
      });
    }
  }

  candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred)
    || b.score - a.score
    || a.first.face - b.first.face
    || a.second.face - b.second.face);

  const selected: EdgeOccurrencePair[] = [];
  const matchedFaces = new Set<number>();

  while (true) {
    const best = candidates.find((candidate) => !matchedFaces.has(candidate.first.face)
      && !matchedFaces.has(candidate.second.face));

    if (!best) break;

    const ambiguous = candidates.some((candidate) => candidate !== best
      && !matchedFaces.has(candidate.first.face)
      && !matchedFaces.has(candidate.second.face)
      && candidate.preferred === best.preferred
      && Math.abs(candidate.score - best.score) <= EDGE_FAN_NORMAL_AMBIGUITY_EPSILON
      && (candidate.first.face === best.first.face
        || candidate.first.face === best.second.face
        || candidate.second.face === best.first.face
        || candidate.second.face === best.second.face));

    if (ambiguous) return null;

    selected.push(best);
    matchedFaces.add(best.first.face);
    matchedFaces.add(best.second.face);
  }

  return selected.length > 0 ? selected : null;
}

function componentEdgeSummary(componentEdges: EdgeOccurrence[][]): {
  boundary: EdgeOccurrence[];
  boundaryDegree: Map<number, number>;
  consistentlyOriented: boolean;
  nonManifold: boolean;
} {
  const boundary: EdgeOccurrence[] = [];
  const boundaryDegree = new Map<number, number>();
  let consistentlyOriented = true;
  let nonManifold = false;

  for (const occurrences of componentEdges) {
    if (occurrences.length === 1) {
      const occurrence = occurrences[0];

      boundary.push(occurrence);
      boundaryDegree.set(occurrence.a, (boundaryDegree.get(occurrence.a) || 0) + 1);
      boundaryDegree.set(occurrence.b, (boundaryDegree.get(occurrence.b) || 0) + 1);
    } else if (occurrences.length === 2) {
      consistentlyOriented = consistentlyOriented
        && oppositeEdgeDirections(occurrences[0], occurrences[1]);
    } else {
      nonManifold = true;
    }
  }

  return { boundary, boundaryDegree, consistentlyOriented, nonManifold };
}

/**
 * Solve the orientation parity constraints of a manifold face component.
 * Returning null means the surface is non-orientable or internally
 * contradictory. Otherwise, return the smaller deterministic set of faces to
 * reverse so authored orientation is disturbed as little as possible.
 */
function orientableComponentFlips(
  faceIndices: number[],
  componentEdges: EdgeOccurrence[][],
): Set<number> | null {
  const adjacent = new Map<number, Array<{ face: number; oppositeParity: boolean }>>();

  for (const face of faceIndices) adjacent.set(face, []);

  for (const occurrences of componentEdges) {
    if (occurrences.length !== 2) continue;

    const first = occurrences[0];
    const second = occurrences[1];
    const opposite = oppositeEdgeDirections(first, second);
    const same = first.a === second.a && first.b === second.b;

    if (!opposite && !same) return null;

    // Same-direction uses require exactly one adjacent face to flip. Already
    // opposite uses require both faces to retain the same flip parity.
    const oppositeParity = same;

    adjacent.get(first.face)?.push({ face: second.face, oppositeParity });
    adjacent.get(second.face)?.push({ face: first.face, oppositeParity });
  }

  const parity = new Map<number, boolean>();

  for (const start of faceIndices) {
    if (parity.has(start)) continue;

    parity.set(start, false);
    const pending = [start];

    while (pending.length > 0) {
      const face = <number>pending.pop();
      const faceParity = <boolean>parity.get(face);

      for (const neighbor of adjacent.get(face) || []) {
        const required = faceParity !== neighbor.oppositeParity;
        const assigned = parity.get(neighbor.face);

        if (assigned === undefined) {
          parity.set(neighbor.face, required);
          pending.push(neighbor.face);
        } else if (assigned !== required) {
          return null;
        }
      }
    }
  }

  let flipped = faceIndices.filter((face) => parity.get(face));

  if (flipped.length * 2 > faceIndices.length) {
    flipped = faceIndices.filter((face) => !parity.get(face));
  }

  return new Set(flipped);
}

function reverseSourceFace(face: SourceFace): SourceFace {
  return {
    area2: face.area2,
    broadSheet: face.broadSheet,
    indices: [face.indices[0], face.indices[2], face.indices[1]],
    normal: [-face.normal[0], -face.normal[1], -face.normal[2]],
    sourceFace: face.sourceFace,
    welds: [face.welds[0], face.welds[2], face.welds[1]],
  };
}

function orientEdgeOccurrence(occurrence: EdgeOccurrence, flips: Set<number>): EdgeOccurrence {
  if (!flips.has(occurrence.face)) return occurrence;

  return { a: occurrence.b, b: occurrence.a, face: occurrence.face };
}

function buildSourceComponent(
  input: StlLocalThicknessIndexedMesh,
  componentFaces: SourceFace[],
  componentEdges: EdgeOccurrence[][],
): SourceComponent {
  const { boundary, boundaryDegree, consistentlyOriented, nonManifold } = componentEdgeSummary(componentEdges);
  const weldPoints = new Map<number, WeldPoint>();
  const componentMinimum: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const componentMaximum: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  for (const face of componentFaces) {
    for (let corner = 0; corner < 3; corner++) {
      const vertex = face.indices[corner];
      const weld = face.welds[corner];
      const offset = vertex * 3;
      const position: [number, number, number] = [
        input.vertices[offset], input.vertices[offset + 1], input.vertices[offset + 2],
      ];

      for (let axis = 0; axis < 3; axis++) {
        componentMinimum[axis] = Math.min(componentMinimum[axis], position[axis]);
        componentMaximum[axis] = Math.max(componentMaximum[axis], position[axis]);
      }

      let point = weldPoints.get(weld);

      if (!point) {
        point = {
          count: 0,
          first: position,
          maximumDistance: 0,
          minimumPositiveProjection: Number.POSITIVE_INFINITY,
          normal: [0, 0, 0],
          position: [0, 0, 0],
          projectionSafe: true,
        };
        weldPoints.set(weld, point);
      }

      point.count += 1;
      point.position[0] += position[0];
      point.position[1] += position[1];
      point.position[2] += position[2];
      point.normal[0] += face.normal[0] * face.area2;
      point.normal[1] += face.normal[1] * face.area2;
      point.normal[2] += face.normal[2] * face.area2;
      point.maximumDistance = Math.max(point.maximumDistance, Math.hypot(
        position[0] - point.first[0], position[1] - point.first[1], position[2] - point.first[2],
      ));
    }
  }

  for (const point of weldPoints.values()) {
    point.position[0] /= point.count;
    point.position[1] /= point.count;
    point.position[2] /= point.count;
    const pointNormal = normalize(point.normal[0], point.normal[1], point.normal[2]);

    if (pointNormal) point.normal = pointNormal;
  }

  // A unit offset along an area-weighted weld normal projects by this dot
  // product onto each incident source-face normal. Recording the minimum lets
  // the shell use a bounded miter wherever the local face fan permits one.
  for (const face of componentFaces) {
    for (const weld of face.welds) {
      const point = weldPoints.get(weld);

      if (!point) continue;

      const projection = dot(point.normal, face.normal);

      if (!Number.isFinite(projection) || projection <= 0) {
        point.projectionSafe = false;
      } else {
        point.minimumPositiveProjection = Math.min(point.minimumPositiveProjection, projection);
      }
    }
  }

  const componentSpan = Math.hypot(
    componentMaximum[0] - componentMinimum[0],
    componentMaximum[1] - componentMinimum[1],
    componentMaximum[2] - componentMinimum[2],
  );
  const positionTolerance = Math.max(POSITION_EPSILON, componentSpan * 1e-7);
  const consistentWelds = Array.from(weldPoints.values()).every(
    (point) => point.maximumDistance <= positionTolerance,
  );
  const validNormals = Array.from(weldPoints.values()).every(
    (point) => dot(point.normal, point.normal) > 0.5,
  );
  const boundaryLoops = boundary.length > 0
    && Array.from(boundaryDegree.values()).every((degree) => degree === 2);
  let signedVolume6 = 0;
  let centeredSignedVolume6 = 0;
  let surfaceArea2 = 0;
  const areaWeightedNormal: [number, number, number] = [0, 0, 0];
  const componentCenter: [number, number, number] = [0, 0, 0];

  for (const point of weldPoints.values()) {
    componentCenter[0] += point.position[0];
    componentCenter[1] += point.position[1];
    componentCenter[2] += point.position[2];
  }

  if (weldPoints.size > 0) {
    componentCenter[0] /= weldPoints.size;
    componentCenter[1] /= weldPoints.size;
    componentCenter[2] /= weldPoints.size;
  }

  for (const face of componentFaces) {
    const offsetA = face.indices[0] * 3;
    const offsetB = face.indices[1] * 3;
    const offsetC = face.indices[2] * 3;
    const ax = input.vertices[offsetA];
    const ay = input.vertices[offsetA + 1];
    const az = input.vertices[offsetA + 2];
    const bx = input.vertices[offsetB];
    const by = input.vertices[offsetB + 1];
    const bz = input.vertices[offsetB + 2];
    const cx = input.vertices[offsetC];
    const cy = input.vertices[offsetC + 1];
    const cz = input.vertices[offsetC + 2];
    const centeredAx = ax - componentCenter[0];
    const centeredAy = ay - componentCenter[1];
    const centeredAz = az - componentCenter[2];
    const centeredBx = bx - componentCenter[0];
    const centeredBy = by - componentCenter[1];
    const centeredBz = bz - componentCenter[2];
    const centeredCx = cx - componentCenter[0];
    const centeredCy = cy - componentCenter[1];
    const centeredCz = cz - componentCenter[2];

    signedVolume6 += ax * (by * cz - bz * cy)
      + ay * (bz * cx - bx * cz)
      + az * (bx * cy - by * cx);
    centeredSignedVolume6 += centeredAx * (centeredBy * centeredCz - centeredBz * centeredCy)
      + centeredAy * (centeredBz * centeredCx - centeredBx * centeredCz)
      + centeredAz * (centeredBx * centeredCy - centeredBy * centeredCx);
    surfaceArea2 += face.area2;
    areaWeightedNormal[0] += face.normal[0] * face.area2;
    areaWeightedNormal[1] += face.normal[1] * face.area2;
    areaWeightedNormal[2] += face.normal[2] * face.area2;
  }

  const normalCoherence = surfaceArea2 > DEGENERATE_EPSILON
    ? Math.hypot(areaWeightedNormal[0], areaWeightedNormal[1], areaWeightedNormal[2]) / surfaceArea2
    : 1;

  const volumeTolerance = Math.max(1e-18, componentSpan * componentSpan * componentSpan * 1e-12);
  const closedVolume = boundary.length === 0 && Math.abs(signedVolume6) > volumeTolerance;

  return {
    boundary,
    broadSheetHint: componentFaces.some((face) => face.broadSheet),
    centeredSignedVolume6,
    componentSpan,
    faces: componentFaces,
    nonManifold,
    normalCoherence,
    repairShellClearance: false,
    reverseWinding: closedVolume && signedVolume6 < 0,
    signedVolume6,
    solidifiable: !nonManifold
      && boundaryLoops
      && consistentlyOriented
      && consistentWelds
      && validNormals,
    surfaceArea2,
    thicknessSafe: closedVolume
      && !nonManifold
      && consistentlyOriented
      && consistentWelds,
    weldPoints,
  };
}

function boundaryLoops(component: SourceComponent): BoundaryLoop[] | null {
  if (component.boundary.length === 0) return null;

  const outgoing = new Map<number, number>();

  for (let index = 0; index < component.boundary.length; index++) {
    const edge = component.boundary[index];

    if (outgoing.has(edge.a)) return null;

    outgoing.set(edge.a, index);
  }

  const visited = new Uint8Array(component.boundary.length);
  const loops: BoundaryLoop[] = [];

  for (let startIndex = 0; startIndex < component.boundary.length; startIndex++) {
    if (visited[startIndex]) continue;

    const start = component.boundary[startIndex];
    const welds: number[] = [];
    let edgeIndex = startIndex;

    while (true) {
      if (visited[edgeIndex]) return null;

      visited[edgeIndex] = 1;
      const edge = component.boundary[edgeIndex];

      welds.push(edge.a);
      const nextIndex = outgoing.get(edge.b);

      if (nextIndex === undefined) return null;
      if (nextIndex === startIndex) break;
      if (welds.length > component.boundary.length) return null;

      edgeIndex = nextIndex;
    }

    if (welds.length < 3) return null;

    let areaX = 0;
    let areaY = 0;
    let areaZ = 0;

    for (let index = 0; index < welds.length; index++) {
      const first = component.weldPoints.get(welds[index])?.position;
      const second = component.weldPoints.get(welds[(index + 1) % welds.length])?.position;

      if (!first || !second) return null;

      areaX += first[1] * second[2] - first[2] * second[1];
      areaY += first[2] * second[0] - first[0] * second[2];
      areaZ += first[0] * second[1] - first[1] * second[0];
    }

    const area = Math.hypot(areaX, areaY, areaZ) * 0.5;

    loops.push({ area, welds });
  }

  return loops.length > 0 ? loops : null;
}

/**
 * Alpha clipping can leave a valid boundary with mixed source winding. The
 * directed walk above intentionally rejects that input, but rejecting it at
 * export time leaves a real hole in an otherwise printable model. Recover a
 * simple degree-two loop from the undirected boundary graph and let the cap
 * orientation solver choose the resulting volume winding.
 */
function undirectedBoundaryLoops(component: SourceComponent): BoundaryLoop[] | null {
  if (component.boundary.length === 0) return null;

  const adjacency = new Map<number, Array<{ edge: number; other: number }>>();

  for (let edge = 0; edge < component.boundary.length; edge++) {
    const occurrence = component.boundary[edge];
    let first = adjacency.get(occurrence.a);
    let second = adjacency.get(occurrence.b);

    if (!first) {
      first = [];
      adjacency.set(occurrence.a, first);
    }
    if (!second) {
      second = [];
      adjacency.set(occurrence.b, second);
    }

    first.push({ edge, other: occurrence.b });
    second.push({ edge, other: occurrence.a });
  }

  if (Array.from(adjacency.values()).some((edges) => edges.length !== 2)) return null;

  const visited = new Uint8Array(component.boundary.length);
  const loops: BoundaryLoop[] = [];

  for (let startEdge = 0; startEdge < component.boundary.length; startEdge++) {
    if (visited[startEdge]) continue;

    const start = component.boundary[startEdge].a;
    const welds: number[] = [];
    let current = start;
    let previousEdge = -1;

    while (true) {
      const options = adjacency.get(current);

      if (!options) return null;

      const next = options.find((option) => option.edge !== previousEdge && !visited[option.edge]);

      if (!next) return null;

      visited[next.edge] = 1;
      welds.push(current);
      current = next.other;
      previousEdge = next.edge;

      if (current === start) break;
      if (welds.length > component.boundary.length) return null;
    }

    if (welds.length < 3) return null;

    let areaX = 0;
    let areaY = 0;
    let areaZ = 0;

    for (let index = 0; index < welds.length; index++) {
      const first = component.weldPoints.get(welds[index])?.position;
      const second = component.weldPoints.get(welds[(index + 1) % welds.length])?.position;

      if (!first || !second) return null;

      areaX += first[1] * second[2] - first[2] * second[1];
      areaY += first[2] * second[0] - first[0] * second[2];
      areaZ += first[0] * second[1] - first[1] * second[0];
    }

    const area = Math.hypot(areaX, areaY, areaZ) * 0.5;

    loops.push({ area, welds });
  }

  return loops.length > 0 ? loops : null;
}

function projectBoundaryLoop(
  component: SourceComponent,
  welds: number[],
): { points: Array<[number, number]>; signedArea: number } | null {
  let areaX = 0;
  let areaY = 0;
  let areaZ = 0;
  const positions: Array<[number, number, number]> = [];

  for (let index = 0; index < welds.length; index++) {
    const first = component.weldPoints.get(welds[index])?.position;
    const second = component.weldPoints.get(welds[(index + 1) % welds.length])?.position;

    if (!first || !second) return null;

    positions.push(first);
    areaX += first[1] * second[2] - first[2] * second[1];
    areaY += first[2] * second[0] - first[0] * second[2];
    areaZ += first[0] * second[1] - first[1] * second[0];
  }

  const normal = normalize(areaX, areaY, areaZ);

  if (!normal) return null;

  const dominantAxis = Math.abs(normal[0]) >= Math.abs(normal[1])
    && Math.abs(normal[0]) >= Math.abs(normal[2])
    ? 0
    : (Math.abs(normal[1]) >= Math.abs(normal[2]) ? 1 : 2);
  const points = positions.map((position) => {
    if (dominantAxis === 0) return <[number, number]>[position[1], position[2]];
    if (dominantAxis === 1) return <[number, number]>[position[0], position[2]];
    return <[number, number]>[position[0], position[1]];
  });
  let signedArea = 0;

  for (let index = 0; index < points.length; index++) {
    const first = points[index];
    const second = points[(index + 1) % points.length];

    signedArea += first[0] * second[1] - second[0] * first[1];
  }

  return { points, signedArea: signedArea * 0.5 };
}

function cross2d(
  a: [number, number],
  b: [number, number],
  c: [number, number],
): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function pointInTriangle(
  point: [number, number],
  a: [number, number],
  b: [number, number],
  c: [number, number],
): boolean {
  const first = cross2d(a, b, point);
  const second = cross2d(b, c, point);
  const third = cross2d(c, a, point);
  if (Math.abs(first) <= POSITION_EPSILON
    || Math.abs(second) <= POSITION_EPSILON
    || Math.abs(third) <= POSITION_EPSILON) {
    // Points on an ear's diagonal are not interior to that ear. Treating
    // them as blockers makes otherwise valid concave caps fail repeatedly on
    // collinear boundary samples from tessellated Warcraft surfaces.
    return false;
  }
  const hasNegative = first < -POSITION_EPSILON || second < -POSITION_EPSILON || third < -POSITION_EPSILON;
  const hasPositive = first > POSITION_EPSILON || second > POSITION_EPSILON || third > POSITION_EPSILON;

  return !(hasNegative && hasPositive);
}

function triangulateBoundaryLoop(
  component: SourceComponent,
  welds: number[],
): CapTriangle[] | null {
  const projected = projectBoundaryLoop(component, welds);

  if (!projected || Math.abs(projected.signedArea) <= POSITION_EPSILON * POSITION_EPSILON) {
    return null;
  }

  const orientation = projected.signedArea >= 0 ? 1 : -1;
  const indices = welds.map((_, index) => index);
  const triangles: CapTriangle[] = [];
  let convex = true;

  for (let index = 0; index < indices.length; index++) {
    const previous = projected.points[indices[(index + indices.length - 1) % indices.length]];
    const current = projected.points[indices[index]];
    const next = projected.points[indices[(index + 1) % indices.length]];

    if (cross2d(previous, current, next) * orientation <= POSITION_EPSILON) {
      convex = false;
      break;
    }
  }

  if (convex) {
    for (let index = 1; index + 1 < welds.length; index++) {
      triangles.push({ a: welds[0], b: welds[index], c: welds[index + 1] });
    }

    return triangles;
  }

  if (welds.length > MAX_CAP_EAR_CLIP_VERTICES) return null;

  while (indices.length > 3) {
    let earFound = false;

    for (let index = 0; index < indices.length; index++) {
      const previousIndex = indices[(index + indices.length - 1) % indices.length];
      const currentIndex = indices[index];
      const nextIndex = indices[(index + 1) % indices.length];
      const previous = projected.points[previousIndex];
      const current = projected.points[currentIndex];
      const next = projected.points[nextIndex];

      if (cross2d(previous, current, next) * orientation <= POSITION_EPSILON) continue;

      let containsPoint = false;

      for (const candidateIndex of indices) {
        if (candidateIndex === previousIndex || candidateIndex === currentIndex || candidateIndex === nextIndex) continue;

        if (pointInTriangle(projected.points[candidateIndex], previous, current, next)) {
          containsPoint = true;
          break;
        }
      }

      if (containsPoint) continue;

      triangles.push({
        a: welds[previousIndex],
        b: welds[currentIndex],
        c: welds[nextIndex],
      });
      indices.splice(index, 1);
      earFound = true;
      break;
    }

    if (!earFound) return null;
  }

  if (indices.length !== 3) return null;

  triangles.push({
    a: welds[indices[0]],
    b: welds[indices[1]],
    c: welds[indices[2]],
  });

  return triangles;
}

/**
 * Close a topologically valid loop when its authored contour is not planar
 * enough for 2-D ear clipping (alpha-cut slivers commonly produce these
 * loops). The tiny inset/outset fan is deliberately only a topology fallback:
 * ordinary planar loops still use the higher quality ear-clipped cap.
 */
function fallbackBoundaryCap(
  component: SourceComponent,
  welds: number[],
  apexWeld: number,
): FallbackBoundaryCap | null {
  if (welds.length < 3) return null;

  const centroid: [number, number, number] = [0, 0, 0];
  const normalSum: [number, number, number] = [0, 0, 0];
  const boundaryNormals = new Map<number, [number, number, number]>();

  for (const occurrence of component.boundary) {
    const face = component.faces[occurrence.face];
    if (face) boundaryNormals.set(pairedKey(occurrence.a, occurrence.b), face.normal);
  }

  for (const weld of welds) {
    const position = component.weldPoints.get(weld)?.position;
    if (!position) return null;

    centroid[0] += position[0];
    centroid[1] += position[1];
    centroid[2] += position[2];
  }

  for (let index = 0; index < welds.length; index++) {
    const first = component.weldPoints.get(welds[index])?.position;
    const second = component.weldPoints.get(welds[(index + 1) % welds.length])?.position;
    if (!first || !second) return null;

    centroid[0] += 0;
    centroid[1] += 0;
    centroid[2] += 0;
    const faceNormal = boundaryNormals.get(pairedKey(welds[index], welds[(index + 1) % welds.length]));

    if (faceNormal) {
      normalSum[0] += faceNormal[0];
      normalSum[1] += faceNormal[1];
      normalSum[2] += faceNormal[2];
    }
  }

  centroid[0] /= welds.length;
  centroid[1] /= welds.length;
  centroid[2] /= welds.length;

  let normal = normalize(normalSum[0], normalSum[1], normalSum[2]);

  if (!normal) {
    for (let first = 0; first + 2 < welds.length && !normal; first++) {
      const a = component.weldPoints.get(welds[first])?.position;
      const b = component.weldPoints.get(welds[first + 1])?.position;
      if (!a || !b) continue;

      for (let third = first + 2; third < welds.length; third++) {
        const c = component.weldPoints.get(welds[third])?.position;
        if (!c) continue;

        normal = normalize(
          (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
          (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
          (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
        );
        if (normal) break;
      }
    }
  }

  if (!normal) {
    let bestScore = 0;
    let bestNormal: [number, number, number] | null = null;

    for (const face of component.faces) {
      let score = Number.POSITIVE_INFINITY;

      for (let index = 0; index < welds.length; index++) {
        const first = component.weldPoints.get(welds[index])?.position;
        const second = component.weldPoints.get(welds[(index + 1) % welds.length])?.position;
        if (!first || !second) continue;

        const edgeX = second[0] - first[0];
        const edgeY = second[1] - first[1];
        const edgeZ = second[2] - first[2];
        score = Math.min(score, Math.hypot(
          edgeY * face.normal[2] - edgeZ * face.normal[1],
          edgeZ * face.normal[0] - edgeX * face.normal[2],
          edgeX * face.normal[1] - edgeY * face.normal[0],
        ));
      }

      if (score > bestScore) {
        bestScore = score;
        bestNormal = face.normal;
      }
    }

    normal = bestNormal;
  }

  if (!normal) return null;

  const offset = Math.max(component.componentSpan * 1e-6, POSITION_EPSILON * 100);
  const apex: [number, number, number] = [
    centroid[0] + normal[0] * offset,
    centroid[1] + normal[1] * offset,
    centroid[2] + normal[2] * offset,
  ];
  const triangles: CapTriangle[] = [];

  for (let index = 0; index < welds.length; index++) {
    const first = component.weldPoints.get(welds[index])?.position;
    const second = component.weldPoints.get(welds[(index + 1) % welds.length])?.position;

    if (!first || !second) return null;

    const crossX = (second[1] - first[1]) * (apex[2] - first[2])
      - (second[2] - first[2]) * (apex[1] - first[1]);
    const crossY = (second[2] - first[2]) * (apex[0] - first[0])
      - (second[0] - first[0]) * (apex[2] - first[2]);
    const crossZ = (second[0] - first[0]) * (apex[1] - first[1])
      - (second[1] - first[1]) * (apex[0] - first[0]);

    if (Math.hypot(crossX, crossY, crossZ) <= POSITION_EPSILON) return null;

    triangles.push({ a: welds[index], b: welds[(index + 1) % welds.length], c: apexWeld });
  }

  return { apex, normal, triangles };
}

function isPlanarOpenComponent(component: SourceComponent): boolean {
  if (component.faces.length === 0) return true;

  const reference = component.faces[0];
  const base = component.weldPoints.get(reference.welds[0])?.position;
  if (!base) return false;

  const normal = reference.normal;
  const tolerance = Math.max(POSITION_EPSILON * 100, component.componentSpan * 1e-6);

  for (const face of component.faces) {
    if (dot(face.normal, normal) < 0.9999) return false;
  }

  for (const point of component.weldPoints.values()) {
    const distance = Math.abs(
      (point.position[0] - base[0]) * normal[0]
      + (point.position[1] - base[1]) * normal[1]
      + (point.position[2] - base[2]) * normal[2],
    );

    if (distance > tolerance) return false;
  }

  return true;
}

function isOpenVolumeLikeComponent(component: SourceComponent): boolean {
  if (!(component.componentSpan > POSITION_EPSILON)
    || !(component.surfaceArea2 > DEGENERATE_EPSILON)) return false;

  const normalizedVolume = Math.abs(component.centeredSignedVolume6)
    / (component.surfaceArea2 * component.componentSpan);

  return Number.isFinite(normalizedVolume)
    && normalizedVolume >= OPEN_VOLUME_FILL_RATIO
    && component.normalCoherence <= OPEN_VOLUME_MAXIMUM_NORMAL_COHERENCE;
}

function signedVolume6ForCap(
  component: SourceComponent,
  triangles: CapTriangle[],
): number {
  let result = 0;

  for (const triangle of triangles) {
    const a = component.weldPoints.get(triangle.a)?.position;
    const b = component.weldPoints.get(triangle.b)?.position;
    const c = component.weldPoints.get(triangle.c)?.position;

    if (!a || !b || !c) continue;

    result += a[0] * (b[1] * c[2] - b[2] * c[1])
      + a[1] * (b[2] * c[0] - b[0] * c[2])
      + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }

  return result;
}

/**
 * A cap must traverse every source boundary edge in the opposite direction.
 * Geometric volume alone cannot choose this orientation: both windings enclose
 * a nonzero signed volume, but only one forms an oriented 2-manifold.
 */
function orientCapAgainstBoundary(
  component: SourceComponent,
  capTriangles: CapTriangle[],
): CapTriangle[] {
  const boundaryDirections = new Map<number, EdgeOccurrence>();

  for (const edge of component.boundary) {
    boundaryDirections.set(pairedKey(edge.a, edge.b), edge);
  }

  let sameDirection = 0;
  let oppositeDirection = 0;

  for (const triangle of capTriangles) {
    const welds = [triangle.a, triangle.b, triangle.c];

    for (let edge = 0; edge < 3; edge++) {
      const a = welds[edge];
      const b = welds[(edge + 1) % 3];
      const boundary = boundaryDirections.get(pairedKey(a, b));

      if (!boundary) continue;
      if (a === boundary.a && b === boundary.b) sameDirection += 1;
      else oppositeDirection += 1;
    }
  }

  return sameDirection > oppositeDirection
    ? capTriangles.map((triangle) => ({ a: triangle.a, b: triangle.c, c: triangle.b }))
    : capTriangles;
}

function chooseCapOrientation(
  component: SourceComponent,
  capTriangles: CapTriangle[],
): { capTriangles: CapTriangle[]; closedVolume6: number; reverseComponent: boolean } {
  const capVolume6 = signedVolume6ForCap(component, capTriangles);
  const closedVolume6 = component.signedVolume6 + capVolume6;
  const reverseComponent = closedVolume6 < 0;
  let orientedCaps = capTriangles;

  if (reverseComponent) {
    orientedCaps = orientedCaps.map((triangle) => ({ a: triangle.a, b: triangle.c, c: triangle.b }));
  }

  return {
    capTriangles: orientedCaps,
    closedVolume6: Math.abs(closedVolume6),
    reverseComponent,
  };
}

function unsafeMiterWelds(component: SourceComponent): number {
  let result = 0;

  for (const point of component.weldPoints.values()) {
    if (!point.projectionSafe
      || !Number.isFinite(point.minimumPositiveProjection)
      || point.minimumPositiveProjection < MINIMUM_MITER_PROJECTION) {
      result += 1;
    }
  }

  return result;
}

/**
 * A single vertex offset cannot represent a near-backfold without either
 * collapsing one side or creating an unbounded spike. At only the most extreme
 * creases, cut manifold adjacency and independently shell the resulting
 * patches. Their closed prisms overlap at the crease, which slicers union into
 * a solid bevel. Adopt the cut only when every patch remains an orientable
 * boundary-loop surface and the number of unsafe miter welds strictly falls.
 */
function splitExtremeCreaseComponent(
  input: StlLocalThicknessIndexedMesh,
  component: SourceComponent,
): { components: SourceComponent[]; cutEdges: number } | null {
  // A volume-like open surface must be capped as one volume before any crease
  // partitioning. Splitting it into individual hard-face patches would turn
  // every patch back into an independent hollow sheet and defeat the solid
  // repair. Genuine sheets continue through the crease-safe shell path below.
  const candidateLoops = boundaryLoops(component) || undirectedBoundaryLoops(component);

  if (candidateLoops) {
    const candidateCaps: CapTriangle[] = [];

    for (const loop of candidateLoops) {
      const triangles = triangulateBoundaryLoop(component, loop.welds);

      if (!triangles) break;

      candidateCaps.push(...triangles);
    }

    const candidateCapPlan = candidateCaps.length > 0
      ? chooseCapOrientation(component, candidateCaps)
      : null;
    const candidateVolumeTolerance = Math.max(1e-18, component.componentSpan ** 3 * 1e-12);

    // Do not split an open component that can already be closed as a volume.
    // This applies to alpha-clipped body surfaces as well as authored open
    // bodies; splitting first would turn one printable volume into hollow
    // shell fragments and leave the original opening uncapped.
    if (candidateCapPlan && candidateCapPlan.closedVolume6 > candidateVolumeTolerance) {
      return null;
    }
  }

  const originalUnsafeWelds = unsafeMiterWelds(component);

  if (!component.solidifiable || component.boundary.length === 0 || originalUnsafeWelds === 0) {
    return null;
  }

  const edges = new Map<number, EdgeOccurrence[]>();

  for (let faceIndex = 0; faceIndex < component.faces.length; faceIndex++) {
    const face = component.faces[faceIndex];

    for (let edge = 0; edge < 3; edge++) {
      const occurrence = {
        a: face.welds[edge],
        b: face.welds[(edge + 1) % 3],
        face: faceIndex,
      };
      const key = pairedKey(occurrence.a, occurrence.b);
      let occurrences = edges.get(key);

      if (!occurrences) {
        occurrences = [];
        edges.set(key, occurrences);
      }

      occurrences.push(occurrence);
    }
  }

  const cutKeys = new Set<number>();

  for (const [key, occurrences] of edges) {
    if (occurrences.length === 2
      && dot(component.faces[occurrences[0].face].normal, component.faces[occurrences[1].face].normal)
        <= EXTREME_CREASE_DOT) {
      cutKeys.add(key);
    }
  }

  if (cutKeys.size === 0) return null;

  const partition = new DisjointSet(component.faces.length);

  for (const [key, occurrences] of edges) {
    if (occurrences.length === 2 && !cutKeys.has(key)) {
      partition.union(occurrences[0].face, occurrences[1].face);
    }
  }

  const faceGroups = new Map<number, number[]>();
  const edgeGroups = new Map<number, EdgeOccurrence[][]>();

  for (let face = 0; face < component.faces.length; face++) {
    const root = partition.find(face);
    let group = faceGroups.get(root);

    if (!group) {
      group = [];
      faceGroups.set(root, group);
    }

    group.push(face);
  }

  if (faceGroups.size <= 1) return null;

  let effectiveCutEdges = 0;

  for (const [key, occurrences] of edges) {
    const occurrencesByRoot = new Map<number, EdgeOccurrence[]>();

    for (const occurrence of occurrences) {
      const root = partition.find(occurrence.face);
      let rooted = occurrencesByRoot.get(root);

      if (!rooted) {
        rooted = [];
        occurrencesByRoot.set(root, rooted);
      }

      rooted.push(occurrence);
    }

    if (cutKeys.has(key) && occurrencesByRoot.size > 1) effectiveCutEdges += 1;

    for (const [root, rooted] of occurrencesByRoot) {
      let group = edgeGroups.get(root);

      if (!group) {
        group = [];
        edgeGroups.set(root, group);
      }

      group.push(rooted);
    }
  }

  const patches = Array.from(faceGroups, ([root, faceIndices]) => buildSourceComponent(
    input,
    faceIndices.map((face) => component.faces[face]),
    edgeGroups.get(root) || [],
  ));
  const remainingUnsafeWelds = patches.reduce((sum, patch) => sum + unsafeMiterWelds(patch), 0);

  if (effectiveCutEdges === 0
    || patches.some((patch) => !patch.solidifiable || patch.nonManifold)
    || remainingUnsafeWelds >= originalUnsafeWelds) {
    return null;
  }

  // Only crease-derived patches participate in the post-shell clearance ray
  // pass. Ordinary shells retain the cheaper plane guarantee, and rims stay
  // excluded so their intentionally close bevel triangles are not expanded.
  for (const patch of patches) patch.repairShellClearance = true;

  return { components: patches, cutEdges: effectiveCutEdges };
}

function analyzeComponents(
  input: StlLocalThicknessIndexedMesh,
  metadata: StlLocalThicknessMetadata,
): SourceComponent[] {
  const vertexCount = Math.floor(input.vertices.length / 3);
  const sourceTriangleCount = Math.floor(input.faces.length / 3);
  const weldIds = canonicalWeldIds(input, vertexCount);
  const faces: SourceFace[] = [];

  metadata.sourceTriangleCount += sourceTriangleCount;

  for (let sourceFace = 0; sourceFace < sourceTriangleCount; sourceFace++) {
    const offset = sourceFace * 3;
    const a = Math.floor(input.faces[offset]);
    const b = Math.floor(input.faces[offset + 1]);
    const c = Math.floor(input.faces[offset + 2]);

    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)
      || a < 0 || b < 0 || c < 0 || a >= vertexCount || b >= vertexCount || c >= vertexCount) {
      metadata.skippedInvalidTriangles += 1;
      continue;
    }

    const info = triangleNormal(input.vertices, a, b, c);

    if (!info) {
      metadata.skippedInvalidTriangles += 1;
      continue;
    }

    faces.push({
      area2: info.area2,
      broadSheet: Boolean(input.broadSheetFaces && input.broadSheetFaces[sourceFace]),
      indices: [a, b, c],
      normal: info.normal,
      sourceFace,
      welds: [weldIds[a], weldIds[b], weldIds[c]],
    });
  }

  metadata.validSourceTriangleCount += faces.length;

  if (faces.length === 0) {
    return [];
  }

  const edges = new Map<number, EdgeOccurrence[]>();

  for (let faceIndex = 0; faceIndex < faces.length; faceIndex++) {
    const face = faces[faceIndex];

    for (let edge = 0; edge < 3; edge++) {
      const occurrence = {
        a: face.welds[edge],
        b: face.welds[(edge + 1) % 3],
        face: faceIndex,
      };
      const key = pairedKey(occurrence.a, occurrence.b);
      let occurrences = edges.get(key);

      if (!occurrences) {
        occurrences = [];
        edges.set(key, occurrences);
      }

      occurrences.push(occurrence);
    }
  }

  // Establish ordinary manifold connectivity before considering a branched
  // edge. This gives a trustworthy topological signal for a body/sheet pair
  // that is already connected around the rest of its surface.
  const ordinaryDisjoint = new DisjointSet(faces.length);

  for (const occurrences of edges.values()) {
    if (occurrences.length === 2) {
      ordinaryDisjoint.union(occurrences[0].face, occurrences[1].face);
    }
  }

  const ordinaryRoots = faces.map((_, face) => ordinaryDisjoint.find(face));
  const ordinaryRootSizes = new Map<number, number>();

  for (const root of ordinaryRoots) {
    ordinaryRootSizes.set(root, (ordinaryRootSizes.get(root) || 0) + 1);
  }

  const fanPlans = new Map<number, { pairs: EdgeOccurrencePair[] | null; safelyPartitioned: boolean }>();

  for (const [key, occurrences] of edges) {
    if (occurrences.length <= 2) continue;

    const pairs = pairedEdgeFanOccurrences(occurrences, faces);
    const safelyPartitioned = pairs !== null && pairs.some((pair) => {
      const firstRoot = ordinaryRoots[pair.first.face];
      const secondRoot = ordinaryRoots[pair.second.face];

      // An alternate ordinary-edge path is the strongest evidence that this
      // is the original body/sheet pairing. Two independently nontrivial
      // patches are also sufficient; isolated blades around one edge retain
      // the conservative nonmanifold pass-through used before this split.
      return firstRoot === secondRoot
        || ((ordinaryRootSizes.get(firstRoot) || 0) > 1
          && (ordinaryRootSizes.get(secondRoot) || 0) > 1);
    });

    fanPlans.set(key, { pairs, safelyPartitioned });
  }

  const buildPartition = (recoveredFans?: Set<number>): DisjointSet => {
    const partition = new DisjointSet(faces.length);

    for (const occurrences of edges.values()) {
      if (occurrences.length === 2) {
        partition.union(occurrences[0].face, occurrences[1].face);
      }
    }

    for (const [key, occurrences] of edges) {
      if (occurrences.length <= 2) continue;

      const plan = fanPlans.get(key);
      let pairs = plan && plan.pairs;

      if (plan && plan.safelyPartitioned && recoveredFans && recoveredFans.has(key)) {
        // A locally smooth choice can still close a cycle through other fan
        // edges and put all occurrences back into one nonmanifold component.
        // On one bounded retry, prefer a pair already connected around its
        // ordinary manifold patch, then use normal continuity within that tier.
        pairs = pairedEdgeFanOccurrences(occurrences, faces, ordinaryRoots) || pairs;
      }

      if (plan && plan.safelyPartitioned && pairs) {
        // Join only the selected opposite occurrences. Any unpaired occurrence
        // becomes a boundary edge in its own DSU component.
        for (const pair of pairs) partition.union(pair.first.face, pair.second.face);
      } else {
        // With no independently supported pair (or with an equal-score choice),
        // retain the previous conservative pass-through behavior. The resulting
        // component still sees the full >2-use edge and is marked nonmanifold.
        for (let occurrence = 1; occurrence < occurrences.length; occurrence++) {
          partition.union(occurrences[0].face, occurrences[occurrence].face);
        }
      }
    }

    return partition;
  };

  const fanConflicts = (partition: DisjointSet): { count: number; keys: Set<number> } => {
    const keys = new Set<number>();
    let count = 0;

    for (const [key, occurrences] of edges) {
      if (occurrences.length <= 2) continue;

      const rootCounts = new Map<number, number>();

      for (const occurrence of occurrences) {
        const root = partition.find(occurrence.face);

        rootCounts.set(root, (rootCounts.get(root) || 0) + 1);
      }

      for (const uses of rootCounts.values()) {
        if (uses > 2) {
          keys.add(key);
          count += 1;
        }
      }
    }

    return { count, keys };
  };

  let disjoint = buildPartition();
  const initialConflicts = fanConflicts(disjoint);

  if (initialConflicts.count > 0) {
    const recovered = buildPartition(initialConflicts.keys);
    const recoveredConflicts = fanConflicts(recovered);

    if (recoveredConflicts.count < initialConflicts.count) {
      disjoint = recovered;

      for (const key of initialConflicts.keys) {
        if (!recoveredConflicts.keys.has(key)) metadata.recoveredEdgeFans += 1;
      }
    }
  }

  const faceGroups = new Map<number, number[]>();
  const edgeGroups = new Map<number, EdgeOccurrence[][]>();

  for (let face = 0; face < faces.length; face++) {
    const root = disjoint.find(face);
    let group = faceGroups.get(root);

    if (!group) {
      group = [];
      faceGroups.set(root, group);
    }

    group.push(face);
  }

  for (const occurrences of edges.values()) {
    const occurrencesByRoot = new Map<number, EdgeOccurrence[]>();

    for (const occurrence of occurrences) {
      const root = disjoint.find(occurrence.face);
      let rootedOccurrences = occurrencesByRoot.get(root);

      if (!rootedOccurrences) {
        rootedOccurrences = [];
        occurrencesByRoot.set(root, rootedOccurrences);
      }

      rootedOccurrences.push(occurrence);
    }

    for (const [root, rootedOccurrences] of occurrencesByRoot) {
      let group = edgeGroups.get(root);

      if (!group) {
        group = [];
        edgeGroups.set(root, group);
      }

      group.push(rootedOccurrences);
    }
  }

  const components: SourceComponent[] = [];

  for (const [root, faceIndices] of faceGroups) {
    let componentFaces = faceIndices.map((face) => faces[face]);
    let componentEdges = edgeGroups.get(root) || [];
    let edgeSummary = componentEdgeSummary(componentEdges);

    if (edgeSummary.boundary.length > 0
      && !edgeSummary.nonManifold
      && !edgeSummary.consistentlyOriented) {
      const flips = orientableComponentFlips(faceIndices, componentEdges);

      if (flips) {
        componentFaces = faceIndices.map((face) => flips.has(face)
          ? reverseSourceFace(faces[face])
          : faces[face]);
        componentEdges = componentEdges.map((occurrences) => occurrences.map(
          (occurrence) => orientEdgeOccurrence(occurrence, flips),
        ));
        edgeSummary = componentEdgeSummary(componentEdges);

        // Count only a successful normalization. A conflicting parity solve
        // remains on the existing conservative ambiguous-component path.
        if (edgeSummary.consistentlyOriented) {
          metadata.reorientedOpenComponents += 1;
          metadata.reorientedOpenFaces += flips.size;
        }
      }
    }

    const component = buildSourceComponent(input, componentFaces, componentEdges);
    const creaseSplit = splitExtremeCreaseComponent(input, component);

    if (creaseSplit) {
      components.push(...creaseSplit.components);
      metadata.creaseSplitComponents += 1;
      metadata.creaseSplitEdges += creaseSplit.cutEdges;
      metadata.creaseSplitPatches += creaseSplit.components.length;
    } else {
      components.push(component);
    }
  }

  return components;
}

function appendVertex(
  mesh: MutableMesh,
  position: ArrayLike<number>,
  normal: ArrayLike<number>,
  weldId: number,
): number {
  const vertex = Math.floor(mesh.vertices.length / 3);
  const safeNormal = normalize(normal[0], normal[1], normal[2]) || <[number, number, number]>[0, 0, 1];

  mesh.vertices.push(position[0], position[1], position[2]);
  mesh.normals.push(safeNormal[0], safeNormal[1], safeNormal[2]);
  mesh.weldIds.push(weldId);
  return vertex;
}

function appendFace(
  mesh: MutableMesh,
  a: number,
  b: number,
  c: number,
  thicknessSafe = true,
  componentId = -1,
): boolean {
  if (!triangleNormal(mesh.vertices, a, b, c)) {
    return false;
  }

  mesh.faces.push(a, b, c);
  mesh.thicknessSafeFaces.push(thicknessSafe);
  mesh.componentIds.push(componentId);
  return true;
}

function copyComponent(
  input: StlLocalThicknessIndexedMesh,
  component: SourceComponent,
  componentId: number,
  capTriangles: CapTriangle[] = [],
  forceThicknessSafe = false,
): MutableMesh {
  const output: MutableMesh = {
    componentIds: [], faces: [], normals: [], thicknessSafeFaces: [], vertices: [], weldIds: [],
  };
  const vertexMap = new Map<number, number>();
  const weldMap = new Map<number, number>();
  const firstVertexByWeld = new Map<number, number>();

  for (const face of component.faces) {
    const outputFace: number[] = [];

    for (let corner = 0; corner < 3; corner++) {
      const sourceVertex = face.indices[corner];
      let targetVertex = vertexMap.get(sourceVertex);

      if (targetVertex === undefined) {
        const sourceWeld = face.welds[corner];
        let targetWeld = weldMap.get(sourceWeld);

        if (targetWeld === undefined) {
          targetWeld = weldMap.size;
          weldMap.set(sourceWeld, targetWeld);
        }

        const offset = sourceVertex * 3;
        const sourceNormal = input.normals && offset + 2 < input.normals.length
          ? normalize(input.normals[offset], input.normals[offset + 1], input.normals[offset + 2])
          : null;

        const normal = sourceNormal || face.normal;
        const outputNormal = component.reverseWinding
          ? [-normal[0], -normal[1], -normal[2]]
          : normal;

        targetVertex = appendVertex(
          output,
          [input.vertices[offset], input.vertices[offset + 1], input.vertices[offset + 2]],
          outputNormal,
          targetWeld,
        );
        vertexMap.set(sourceVertex, targetVertex);
        if (!firstVertexByWeld.has(sourceWeld)) firstVertexByWeld.set(sourceWeld, targetVertex);
      }

      outputFace.push(targetVertex);
    }

    appendFace(
      output,
      outputFace[0],
      component.reverseWinding ? outputFace[2] : outputFace[1],
      component.reverseWinding ? outputFace[1] : outputFace[2],
      forceThicknessSafe || component.thicknessSafe,
      componentId,
    );
  }

  for (const triangle of capTriangles) {
    const ensureCapVertex = (weld: number): number | undefined => {
      const existing = firstVertexByWeld.get(weld);
      if (existing !== undefined) return existing;

      const point = component.weldPoints.get(weld);
      if (!point) return undefined;

      const normal = component.reverseWinding
        ? [-point.normal[0], -point.normal[1], -point.normal[2]]
        : point.normal;
      const targetWeld = firstVertexByWeld.size;
      const vertex = appendVertex(output, point.position, normal, targetWeld);
      firstVertexByWeld.set(weld, vertex);
      return vertex;
    };
    const a = ensureCapVertex(triangle.a);
    const b = ensureCapVertex(triangle.b);
    const c = ensureCapVertex(triangle.c);

    if (a === undefined || b === undefined || c === undefined) continue;

    appendFace(
      output,
      a,
      component.reverseWinding ? c : b,
      component.reverseWinding ? b : c,
      true,
      componentId,
    );
  }

  if (capTriangles.length > 0) recomputeNormals(output);

  return output;
}

function sealOpenVolumeComponent(
  input: StlLocalThicknessIndexedMesh,
  component: SourceComponent,
  componentId: number,
): SealedComponentResult | null {
  const loops = boundaryLoops(component) || undirectedBoundaryLoops(component);

  if (!loops) return null;

  const boundaryComplexity = component.faces.length > 0
    ? component.boundary.length / Math.sqrt(component.faces.length)
    : Number.POSITIVE_INFINITY;
  const simpleBodyOpening = boundaryComplexity < 2;
  const volumeLikeBody = isOpenVolumeLikeComponent(component);
  const planar = isPlanarOpenComponent(component);

  // One or several boundaries around a curved card are still a sheet. Body
  // surfaces combine a meaningful centered-volume contribution with normals
  // that wrap far enough around the component to cancel. Cap those components
  // instead of offsetting the whole body into an outer/inner tube.
  if (planar
    || (!volumeLikeBody && (component.broadSheetHint || !simpleBodyOpening))) return null;

  const capComponent: SourceComponent = { ...component, weldPoints: new Map(component.weldPoints) };
  let nextCapWeld = 0;
  for (const weld of capComponent.weldPoints.keys()) nextCapWeld = Math.max(nextCapWeld, weld + 1);
  let capTriangles: CapTriangle[] = [];
  let usedFallbackCap = false;

  for (let loopIndex = 0; loopIndex < loops.length; loopIndex++) {
    const loop = loops[loopIndex];
    let triangles = triangulateBoundaryLoop(capComponent, loop.welds);

    if (!triangles) {
      const fallback = fallbackBoundaryCap(capComponent, loop.welds, nextCapWeld);

      if (!fallback) return null;

      usedFallbackCap = true;

      capComponent.weldPoints.set(nextCapWeld, {
        count: 1,
        first: fallback.apex,
        maximumDistance: 0,
        minimumPositiveProjection: Number.POSITIVE_INFINITY,
        normal: fallback.normal,
        position: fallback.apex,
        projectionSafe: true,
      });
      triangles = fallback.triangles;
      nextCapWeld += 1;
    }

    capTriangles.push(...orientCapAgainstBoundary(capComponent, triangles));
  }

  // Alpha clipping can leave duplicate weld IDs on a geometrically shared
  // edge. A cap over such an edge would create a fourth incident triangle in
  // the serialized STL even though the indexed source reports it as a
  // boundary. Compare source positions at the STL precision and omit only
  // those redundant cap facets; the surrounding cap fan still closes the
  // actual opening.
  const edgeTolerance = Math.max(POSITION_EPSILON, component.componentSpan * 1e-7);
  const positionKey = (position: ArrayLike<number>): string => `${Math.round(position[0] / edgeTolerance)},${Math.round(position[1] / edgeTolerance)},${Math.round(position[2] / edgeTolerance)}`;
  const sourceEdgeUse = new Map<string, number>();

  for (const face of component.faces) {
    for (let edge = 0; edge < 3; edge++) {
      const first = face.indices[edge] * 3;
      const second = face.indices[(edge + 1) % 3] * 3;
      const key = [
        positionKey([input.vertices[first], input.vertices[first + 1], input.vertices[first + 2]]),
        positionKey([input.vertices[second], input.vertices[second + 1], input.vertices[second + 2]]),
      ].sort().join('|');
      sourceEdgeUse.set(key, (sourceEdgeUse.get(key) || 0) + 1);
    }
  }

  capTriangles = capTriangles.filter((triangle) => {
    const first = capComponent.weldPoints.get(triangle.a)?.position;
    const second = capComponent.weldPoints.get(triangle.b)?.position;

    if (!first || !second) return true;

    const key = [positionKey(first), positionKey(second)].sort().join('|');
    return (sourceEdgeUse.get(key) || 0) < 2;
  });

  if (capTriangles.length === 0) return null;

  const volumeTolerance = Math.max(1e-18, capComponent.componentSpan ** 3 * 1e-12);

  // A synthetic apex is a topology repair for a spatially distorted body
  // contour, not a reason to turn a genuinely planar sheet into a capped
  // membrane. Zero-volume sheets continue through the paired-face shell path.
  if (usedFallbackCap && Math.abs(component.centeredSignedVolume6) <= volumeTolerance) return null;

  const capPlan = chooseCapOrientation(capComponent, capTriangles);
  capTriangles = capPlan.capTriangles;
  const closedVolume6 = capPlan.closedVolume6;

  if (Math.abs(closedVolume6) <= volumeTolerance) return null;

  // Boundary winding follows the source surface. If the source surface is
  // inward-facing, reverse the complete capped component so both the source
  // skin and generated caps describe one consistently oriented solid.
  const orientedComponent = capPlan.reverseComponent
    ? { ...capComponent, reverseWinding: !capComponent.reverseWinding }
    : capComponent;
  const mesh = copyComponent(input, orientedComponent, componentId, capTriangles, true);

  // A self-touching alpha contour can yield one zero-area cap facet after its
  // weld coordinates are serialized to Float32. Keep the otherwise complete
  // body closure and let the positional residual-boundary pass repair that
  // microscopic loop. Reject only when none of the cap survived.
  if (mesh.faces.length <= component.faces.length * 3) return null;

  return { capTriangles, mesh };
}

function solidifyComponent(
  input: StlLocalThicknessIndexedMesh,
  component: SourceComponent,
  thickness: number,
  componentId: number,
): SolidifiedComponentResult | null {
  const output: MutableMesh = {
    componentIds: [], faces: [], normals: [], thicknessSafeFaces: [], vertices: [], weldIds: [],
  };
  const halfThickness = thickness * SHELL_NUMERIC_SAFETY_SCALE * 0.5;
  const maximumMiterOffset = halfThickness / MINIMUM_MITER_PROJECTION;
  const front = new Map<number, number>();
  const back = new Map<number, number>();
  const weldMap = new Map<number, number>();
  const limitedWelds = new Set<number>();

  for (const [sourceWeld, point] of component.weldPoints) {
    const weld = weldMap.size;
    const safeProjection = point.projectionSafe
      && Number.isFinite(point.minimumPositiveProjection)
      && point.minimumPositiveProjection >= MINIMUM_MITER_PROJECTION;
    let offset = halfThickness;

    if (safeProjection) {
      const proposedOffset = halfThickness / Math.min(1, point.minimumPositiveProjection);

      if (Number.isFinite(proposedOffset) && proposedOffset <= maximumMiterOffset) {
        offset = proposedOffset;
      } else {
        limitedWelds.add(sourceWeld);
      }
    } else {
      // A near-backfold has no bounded common miter. Retain the prior
      // half-target displacement instead of clamping to a large spike, and
      // report the local limitation while preserving a printable shell.
      limitedWelds.add(sourceWeld);
    }

    const frontPosition = [
      point.position[0] + point.normal[0] * offset,
      point.position[1] + point.normal[1] * offset,
      point.position[2] + point.normal[2] * offset,
    ];
    const backPosition = [
      point.position[0] - point.normal[0] * offset,
      point.position[1] - point.normal[1] * offset,
      point.position[2] - point.normal[2] * offset,
    ];

    weldMap.set(sourceWeld, weld);
    front.set(sourceWeld, appendVertex(output, frontPosition, point.normal, weld));
    back.set(sourceWeld, appendVertex(
      output,
      backPosition,
      [-point.normal[0], -point.normal[1], -point.normal[2]],
      weld + component.weldPoints.size,
    ));
  }

  // Validate both generated sides against every incident source-face plane in
  // O(F). Limited faces remain in the bounded shell and are reported; this is
  // intentionally not a second global BVH pass over all generated triangles.
  const planeTolerance = Math.max(POSITION_EPSILON, thickness * 1e-6);
  let limitedFaces = 0;

  for (const face of component.faces) {
    let limited = face.welds.some((weld) => limitedWelds.has(weld));

    for (let corner = 0; corner < 3; corner++) {
      const sourceVertex = face.indices[corner];
      const sourceWeld = face.welds[corner];
      const frontVertex = front.get(sourceWeld);
      const backVertex = back.get(sourceWeld);

      if (frontVertex === undefined || backVertex === undefined) return null;

      const sourceOffset = sourceVertex * 3;
      const frontOffset = frontVertex * 3;
      const backOffset = backVertex * 3;
      const frontDistance = (output.vertices[frontOffset] - input.vertices[sourceOffset]) * face.normal[0]
        + (output.vertices[frontOffset + 1] - input.vertices[sourceOffset + 1]) * face.normal[1]
        + (output.vertices[frontOffset + 2] - input.vertices[sourceOffset + 2]) * face.normal[2];
      const backDistance = (input.vertices[sourceOffset] - output.vertices[backOffset]) * face.normal[0]
        + (input.vertices[sourceOffset + 1] - output.vertices[backOffset + 1]) * face.normal[1]
        + (input.vertices[sourceOffset + 2] - output.vertices[backOffset + 2]) * face.normal[2];

      if (!Number.isFinite(frontDistance) || !Number.isFinite(backDistance)
        || frontDistance < halfThickness - planeTolerance
        || backDistance < halfThickness - planeTolerance) {
        limited = true;
      }
    }

    if (limited) limitedFaces += 1;
  }

  for (const face of component.faces) {
    const a = front.get(face.welds[0]);
    const b = front.get(face.welds[1]);
    const c = front.get(face.welds[2]);
    const backA = back.get(face.welds[0]);
    const backB = back.get(face.welds[1]);
    const backC = back.get(face.welds[2]);

    if (a === undefined || b === undefined || c === undefined
      || backA === undefined || backB === undefined || backC === undefined
      || !appendFace(output, a, b, c, component.repairShellClearance, componentId)
      || !appendFace(output, backC, backB, backA, component.repairShellClearance, componentId)) {
      return null;
    }
  }

  for (const edge of component.boundary) {
    const frontA = front.get(edge.a);
    const frontB = front.get(edge.b);
    const backA = back.get(edge.a);
    const backB = back.get(edge.b);

    if (frontA === undefined || frontB === undefined || backA === undefined || backB === undefined
      || !appendFace(output, frontA, backA, backB, false, componentId)
      || !appendFace(output, frontA, backB, frontB, false, componentId)) {
      return null;
    }
  }

  recomputeNormals(output);
  return {
    limitedFaces,
    limitedWeldVertices: limitedWelds.size,
    mesh: output,
  };
}

function appendMesh(target: MutableMesh, source: MutableMesh, weldOffset: number): number {
  const vertexOffset = Math.floor(target.vertices.length / 3);
  let maximumWeld = -1;

  for (const value of source.vertices) target.vertices.push(value);
  for (const value of source.normals) target.normals.push(value);
  for (const value of source.thicknessSafeFaces) target.thicknessSafeFaces.push(value);
  for (const value of source.componentIds) target.componentIds.push(value);
  for (const weld of source.weldIds) {
    target.weldIds.push(weld + weldOffset);
    maximumWeld = Math.max(maximumWeld, weld);
  }
  for (const face of source.faces) target.faces.push(face + vertexOffset);

  return weldOffset + maximumWeld + 1;
}

/** Close any tiny boundary left by an alpha-cut or a degenerate cap loop. */
function sealResidualOutputBoundaries(mesh: MutableMesh, eligibleComponents: Set<number>): number {
  interface OutputEdge { a: number; b: number; face: number; }

  const edges = new Map<string, OutputEdge[]>();
  const positionNodes = new Map<string, number>();
  const representativeVertices: number[] = [];
  const positionNode = (vertex: number): number => {
    const offset = vertex * 3;
    const key = `${Math.fround(mesh.vertices[offset])},${Math.fround(mesh.vertices[offset + 1])},${Math.fround(mesh.vertices[offset + 2])}`;
    let node = positionNodes.get(key);

    if (node === undefined) {
      node = representativeVertices.length;
      positionNodes.set(key, node);
      representativeVertices.push(vertex);
    }

    return node;
  };

  for (let face = 0; face + 2 < mesh.faces.length; face += 3) {
    const faceIndex = Math.floor(face / 3);
    const componentId = mesh.componentIds[faceIndex];
    if (!eligibleComponents.has(componentId)) continue;

    const sourceVertices = [mesh.faces[face], mesh.faces[face + 1], mesh.faces[face + 2]];
    const points = sourceVertices.map((vertex) => {
      const offset = vertex * 3;
      return [
        Math.fround(mesh.vertices[offset]),
        Math.fround(mesh.vertices[offset + 1]),
        Math.fround(mesh.vertices[offset + 2]),
      ];
    });
    const ab = [points[1][0] - points[0][0], points[1][1] - points[0][1], points[1][2] - points[0][2]];
    const ac = [points[2][0] - points[0][0], points[2][1] - points[0][1], points[2][2] - points[0][2]];
    const nx = ab[1] * ac[2] - ab[2] * ac[1];
    const ny = ab[2] * ac[0] - ab[0] * ac[2];
    const nz = ab[0] * ac[1] - ab[1] * ac[0];

    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)
      || nx * nx + ny * ny + nz * nz <= DEGENERATE_EPSILON) continue;

    const vertices = sourceVertices.map((vertex) => positionNode(vertex));

    for (let edge = 0; edge < 3; edge++) {
      const a = vertices[edge];
      const b = vertices[(edge + 1) % 3];
      const key = `${componentId}:${pairedKey(a, b)}`;
      let occurrences = edges.get(key);

      if (!occurrences) {
        occurrences = [];
        edges.set(key, occurrences);
      }

      occurrences.push({ a, b, face: Math.floor(face / 3) });
    }
  }

  const boundariesByComponent = new Map<number, OutputEdge[]>();

  for (const occurrences of edges.values()) {
    if (occurrences.length !== 1) continue;

    const occurrence = occurrences[0];
    const componentId = mesh.componentIds[occurrence.face] ?? -1;
    const boundary = boundariesByComponent.get(componentId) || [];
    boundary.push(occurrence);
    boundariesByComponent.set(componentId, boundary);
  }

  if (boundariesByComponent.size === 0) return 0;

  let added = 0;
  let maximumWeld = -1;
  for (const weld of mesh.weldIds) maximumWeld = Math.max(maximumWeld, weld);

  for (const [componentId, boundary] of boundariesByComponent) {
    const adjacency = new Map<number, Array<{ edge: number; other: number }>>();

    for (let edge = 0; edge < boundary.length; edge++) {
      const occurrence = boundary[edge];
      const first = adjacency.get(occurrence.a) || [];
      const second = adjacency.get(occurrence.b) || [];
      first.push({ edge, other: occurrence.b });
      second.push({ edge, other: occurrence.a });
      adjacency.set(occurrence.a, first);
      adjacency.set(occurrence.b, second);
    }

    if (Array.from(adjacency.values()).some((options) => options.length !== 2)) continue;

    const visited = new Uint8Array(boundary.length);

    for (let startEdge = 0; startEdge < boundary.length; startEdge++) {
      if (visited[startEdge]) continue;

      const start = boundary[startEdge].a;
      const loop: number[] = [];
      let current = start;
      let previousEdge = -1;

      while (true) {
        const options = adjacency.get(current);
        const next = options?.find((option) => option.edge !== previousEdge && !visited[option.edge]);
        if (!next) break;

        visited[next.edge] = 1;
        loop.push(current);
        current = next.other;
        previousEdge = next.edge;
        if (current === start) break;
        if (loop.length > boundary.length) break;
      }

      if (current !== start || loop.length < 3) continue;

      const centroid: [number, number, number] = [0, 0, 0];
      const normalSum: [number, number, number] = [0, 0, 0];

      for (const vertex of loop) {
        const offset = representativeVertices[vertex] * 3;
        centroid[0] += mesh.vertices[offset];
        centroid[1] += mesh.vertices[offset + 1];
        centroid[2] += mesh.vertices[offset + 2];
        normalSum[0] += mesh.normals[offset];
        normalSum[1] += mesh.normals[offset + 1];
        normalSum[2] += mesh.normals[offset + 2];
      }
      centroid[0] /= loop.length;
      centroid[1] /= loop.length;
      centroid[2] /= loop.length;

      let normal = normalize(normalSum[0], normalSum[1], normalSum[2]) || <[number, number, number]>[0, 0, 1];
      let span = 0;
      let longestEdge: [number, number, number] = [1, 0, 0];
      let longestEdgeLength = 0;
      for (const vertex of loop) {
        const offset = representativeVertices[vertex] * 3;
        span = Math.max(span, Math.hypot(
          mesh.vertices[offset] - centroid[0],
          mesh.vertices[offset + 1] - centroid[1],
          mesh.vertices[offset + 2] - centroid[2],
        ));
      }
      for (let index = 0; index < loop.length; index++) {
        const firstOffset = representativeVertices[loop[index]] * 3;
        const secondOffset = representativeVertices[loop[(index + 1) % loop.length]] * 3;
        const edge: [number, number, number] = [
          mesh.vertices[secondOffset] - mesh.vertices[firstOffset],
          mesh.vertices[secondOffset + 1] - mesh.vertices[firstOffset + 1],
          mesh.vertices[secondOffset + 2] - mesh.vertices[firstOffset + 2],
        ];
        const edgeLength = Math.hypot(edge[0], edge[1], edge[2]);

        if (edgeLength > longestEdgeLength) {
          longestEdge = edge;
          longestEdgeLength = edgeLength;
        }
      }
      if (longestEdgeLength > POSITION_EPSILON) {
        const direction: [number, number, number] = [
          longestEdge[0] / longestEdgeLength,
          longestEdge[1] / longestEdgeLength,
          longestEdge[2] / longestEdgeLength,
        ];
        const projection = dot(normal, direction);
        const perpendicular = normalize(
          normal[0] - direction[0] * projection,
          normal[1] - direction[1] * projection,
          normal[2] - direction[2] * projection,
        );

        if (perpendicular) {
          normal = perpendicular;
        } else {
          const axis: [number, number, number] = Math.abs(direction[0]) <= Math.abs(direction[1])
            && Math.abs(direction[0]) <= Math.abs(direction[2])
            ? [1, 0, 0]
            : (Math.abs(direction[1]) <= Math.abs(direction[2]) ? [0, 1, 0] : [0, 0, 1]);
          normal = normalize(
            direction[1] * axis[2] - direction[2] * axis[1],
            direction[2] * axis[0] - direction[0] * axis[2],
            direction[0] * axis[1] - direction[1] * axis[0],
          ) || normal;
        }
      }
      // These residual loops exist because a cap facet collapsed at Float32
      // precision. A one-millionth-span apex can collapse for the same reason;
      // use a still-microscopic but numerically meaningful offset so the repair
      // survives STL serialization and manifold import.
      const inset = Math.max(span * 1e-3, POSITION_EPSILON * 10000);
      maximumWeld += 1;
      const apex = appendVertex(
        mesh,
        [centroid[0] + normal[0] * inset, centroid[1] + normal[1] * inset, centroid[2] + normal[2] * inset],
        normal,
        maximumWeld,
      );

      for (let index = 0; index < loop.length; index++) {
        const first = representativeVertices[loop[index]];
        const second = representativeVertices[loop[(index + 1) % loop.length]];

        if (appendFace(mesh, second, first, apex, true, componentId)) {
          added += 1;
        }
      }
    }

  }

  if (added > 0) recomputeNormals(mesh);
  return added;
}

function rayTriangles(meshes: MutableMesh[]): RayTriangle[] {
  const triangles: RayTriangle[] = [];

  for (let meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
    const mesh = meshes[meshIndex];

    for (let faceOffset = 0; faceOffset + 2 < mesh.faces.length; faceOffset += 3) {
      if (!mesh.thicknessSafeFaces[Math.floor(faceOffset / 3)]) continue;

      const indices: [number, number, number] = [
        mesh.faces[faceOffset], mesh.faces[faceOffset + 1], mesh.faces[faceOffset + 2],
      ];
      const info = triangleNormal(mesh.vertices, indices[0], indices[1], indices[2]);

      if (!info) continue;

      const boundsMinimum: [number, number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
      const boundsMaximum: [number, number, number] = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
      const centroid: [number, number, number] = [0, 0, 0];

      for (const vertex of indices) {
        const offset = vertex * 3;

        for (let axis = 0; axis < 3; axis++) {
          const value = mesh.vertices[offset + axis];

          boundsMinimum[axis] = Math.min(boundsMinimum[axis], value);
          boundsMaximum[axis] = Math.max(boundsMaximum[axis], value);
          centroid[axis] += value / 3;
        }
      }

      triangles.push({
        boundsMaximum,
        boundsMinimum,
        centroid,
        componentId: mesh.componentIds[Math.floor(faceOffset / 3)],
        faceOffset,
        indices,
        meshIndex,
        normal: info.normal,
        welds: [mesh.weldIds[indices[0]], mesh.weldIds[indices[1]], mesh.weldIds[indices[2]]],
      });
    }
  }

  return triangles;
}

function spreadMortonBits(value: number): number {
  let result = Math.max(0, Math.min(1023, value)) & 0x3ff;

  result = (result | (result << 16)) & 0x030000ff;
  result = (result | (result << 8)) & 0x0300f00f;
  result = (result | (result << 4)) & 0x030c30c3;
  result = (result | (result << 2)) & 0x09249249;
  return result;
}

function mortonCoordinate(value: number, minimum: number, maximum: number): number {
  const span = maximum - minimum;

  if (span <= POSITION_EPSILON) return 0;

  return Math.max(0, Math.min(1023, Math.floor((value - minimum) / span * 1023)));
}

function buildBvhRange(
  triangles: RayTriangle[],
  indices: number[],
  start: number,
  end: number,
): BvhNode {
  const boundsMinimum: [number, number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const boundsMaximum: [number, number, number] = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

  for (let offset = start; offset < end; offset++) {
    const index = indices[offset];
    const triangle = triangles[index];

    for (let axis = 0; axis < 3; axis++) {
      boundsMinimum[axis] = Math.min(boundsMinimum[axis], triangle.boundsMinimum[axis]);
      boundsMaximum[axis] = Math.max(boundsMaximum[axis], triangle.boundsMaximum[axis]);
    }
  }

  if (end - start <= BVH_LEAF_TRIANGLES) {
    return { boundsMaximum, boundsMinimum, triangles: indices.slice(start, end) };
  }

  const middle = start + Math.floor((end - start) / 2);

  return {
    boundsMaximum,
    boundsMinimum,
    left: buildBvhRange(triangles, indices, start, middle),
    right: buildBvhRange(triangles, indices, middle, end),
  };
}

/** Build once-sorted Morton ranges, then a balanced hierarchy in O(n log n). */
function buildBvh(triangles: RayTriangle[]): BvhNode {
  const centroidMinimum: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const centroidMaximum: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  for (const triangle of triangles) {
    for (let axis = 0; axis < 3; axis++) {
      centroidMinimum[axis] = Math.min(centroidMinimum[axis], triangle.centroid[axis]);
      centroidMaximum[axis] = Math.max(centroidMaximum[axis], triangle.centroid[axis]);
    }
  }

  const mortonCodes = triangles.map((triangle) => {
    const x = mortonCoordinate(triangle.centroid[0], centroidMinimum[0], centroidMaximum[0]);
    const y = mortonCoordinate(triangle.centroid[1], centroidMinimum[1], centroidMaximum[1]);
    const z = mortonCoordinate(triangle.centroid[2], centroidMinimum[2], centroidMaximum[2]);

    return (spreadMortonBits(x)
      | spreadMortonBits(y) << 1
      | spreadMortonBits(z) << 2) >>> 0;
  });
  const indices = triangles.map((_, index) => index);

  indices.sort((a, b) => mortonCodes[a] - mortonCodes[b] || a - b);
  return buildBvhRange(triangles, indices, 0, indices.length);
}

function rayIntersectsBounds(
  origin: ArrayLike<number>,
  direction: ArrayLike<number>,
  minimum: ArrayLike<number>,
  maximum: ArrayLike<number>,
  maximumDistance: number,
): boolean {
  let entry = 0;
  let exit = maximumDistance;

  for (let axis = 0; axis < 3; axis++) {
    if (Math.abs(direction[axis]) <= 1e-12) {
      if (origin[axis] < minimum[axis] || origin[axis] > maximum[axis]) return false;
      continue;
    }

    let near = (minimum[axis] - origin[axis]) / direction[axis];
    let far = (maximum[axis] - origin[axis]) / direction[axis];

    if (near > far) [near, far] = [far, near];
    entry = Math.max(entry, near);
    exit = Math.min(exit, far);
    if (entry > exit) return false;
  }

  return exit >= 0 && entry <= maximumDistance;
}

function rayTriangleDistance(
  origin: ArrayLike<number>,
  direction: ArrayLike<number>,
  triangle: RayTriangle,
  mesh: MutableMesh,
  maximumDistance: number,
): number | null {
  const offsetA = triangle.indices[0] * 3;
  const offsetB = triangle.indices[1] * 3;
  const offsetC = triangle.indices[2] * 3;
  const edge1 = [
    mesh.vertices[offsetB] - mesh.vertices[offsetA],
    mesh.vertices[offsetB + 1] - mesh.vertices[offsetA + 1],
    mesh.vertices[offsetB + 2] - mesh.vertices[offsetA + 2],
  ];
  const edge2 = [
    mesh.vertices[offsetC] - mesh.vertices[offsetA],
    mesh.vertices[offsetC + 1] - mesh.vertices[offsetA + 1],
    mesh.vertices[offsetC + 2] - mesh.vertices[offsetA + 2],
  ];
  const p = [
    direction[1] * edge2[2] - direction[2] * edge2[1],
    direction[2] * edge2[0] - direction[0] * edge2[2],
    direction[0] * edge2[1] - direction[1] * edge2[0],
  ];
  const determinant = dot(edge1, p);

  if (Math.abs(determinant) <= 1e-12) return null;

  const inverse = 1 / determinant;
  const t = [
    origin[0] - mesh.vertices[offsetA],
    origin[1] - mesh.vertices[offsetA + 1],
    origin[2] - mesh.vertices[offsetA + 2],
  ];
  const u = dot(t, p) * inverse;

  if (u < -1e-8 || u > 1 + 1e-8) return null;

  const q = [
    t[1] * edge1[2] - t[2] * edge1[1],
    t[2] * edge1[0] - t[0] * edge1[2],
    t[0] * edge1[1] - t[1] * edge1[0],
  ];
  const v = dot(direction, q) * inverse;

  if (v < -1e-8 || u + v > 1 + 1e-8) return null;

  const distance = dot(edge2, q) * inverse;

  return distance > 0 && distance <= maximumDistance ? distance : null;
}

function pointBoundsDistanceSquared(
  point: ArrayLike<number>,
  minimum: ArrayLike<number>,
  maximum: ArrayLike<number>,
): number {
  let distance2 = 0;

  for (let axis = 0; axis < 3; axis++) {
    const delta = point[axis] < minimum[axis]
      ? minimum[axis] - point[axis]
      : (point[axis] > maximum[axis] ? point[axis] - maximum[axis] : 0);

    distance2 += delta * delta;
  }

  return distance2;
}

/** Squared Euclidean distance from a point to a triangle (Ericson regions). */
function pointTriangleDistanceSquared(
  point: ArrayLike<number>,
  triangle: RayTriangle,
  mesh: MutableMesh,
): number {
  const aOffset = triangle.indices[0] * 3;
  const bOffset = triangle.indices[1] * 3;
  const cOffset = triangle.indices[2] * 3;
  const a = [mesh.vertices[aOffset], mesh.vertices[aOffset + 1], mesh.vertices[aOffset + 2]];
  const b = [mesh.vertices[bOffset], mesh.vertices[bOffset + 1], mesh.vertices[bOffset + 2]];
  const c = [mesh.vertices[cOffset], mesh.vertices[cOffset + 1], mesh.vertices[cOffset + 2]];
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const ap = [point[0] - a[0], point[1] - a[1], point[2] - a[2]];
  const d1 = dot(ab, ap);
  const d2 = dot(ac, ap);

  if (d1 <= 0 && d2 <= 0) return dot(ap, ap);

  const bp = [point[0] - b[0], point[1] - b[1], point[2] - b[2]];
  const d3 = dot(ab, bp);
  const d4 = dot(ac, bp);

  if (d3 >= 0 && d4 <= d3) return dot(bp, bp);

  const vc = d1 * d4 - d3 * d2;

  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const delta = [ap[0] - ab[0] * v, ap[1] - ab[1] * v, ap[2] - ab[2] * v];

    return dot(delta, delta);
  }

  const cp = [point[0] - c[0], point[1] - c[1], point[2] - c[2]];
  const d5 = dot(ab, cp);
  const d6 = dot(ac, cp);

  if (d6 >= 0 && d5 <= d6) return dot(cp, cp);

  const vb = d5 * d2 - d1 * d6;

  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const delta = [ap[0] - ac[0] * w, ap[1] - ac[1] * w, ap[2] - ac[2] * w];

    return dot(delta, delta);
  }

  const va = d3 * d6 - d5 * d4;

  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const edge = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    const delta = [bp[0] - edge[0] * w, bp[1] - edge[1] * w, bp[2] - edge[2] * w];

    return dot(delta, delta);
  }

  const denominator = 1 / (va + vb + vc);
  const v = vb * denominator;
  const w = vc * denominator;
  const delta = [
    ap[0] - ab[0] * v - ac[0] * w,
    ap[1] - ab[1] * v - ac[1] * w,
    ap[2] - ab[2] * v - ac[2] * w,
  ];

  return dot(delta, delta);
}

function sharedWeldCount(source: RayTriangle, candidate: RayTriangle): number {
  if (source.meshIndex !== candidate.meshIndex) return 0;

  let count = 0;

  for (let index = 0; index < source.welds.length; index++) {
    const weld = source.welds[index];

    if (source.welds.indexOf(weld) === index && candidate.welds.indexOf(weld) !== -1) count += 1;
  }

  return count;
}

function singleSharedWeld(source: RayTriangle, candidate: RayTriangle): number {
  if (source.meshIndex !== candidate.meshIndex) return -1;

  let shared = -1;

  for (const weld of source.welds) {
    if (candidate.welds.indexOf(weld) === -1) continue;
    if (shared >= 0 && shared !== weld) return -1;
    shared = weld;
  }

  return shared;
}

function nearestOpposingHit(
  bvh: BvhNode,
  triangles: RayTriangle[],
  meshes: MutableMesh[],
  sourceIndex: number,
  origin: ArrayLike<number>,
  direction: ArrayLike<number>,
  maximumDistance: number,
): { distance: number; triangle: number } | null {
  const source = triangles[sourceIndex];
  const stack = [bvh];
  let nearest = maximumDistance;
  let nearestTriangle = -1;

  while (stack.length > 0) {
    const node = <BvhNode>stack.pop();

    if (!rayIntersectsBounds(origin, direction, node.boundsMinimum, node.boundsMaximum, nearest)) continue;

    if (node.triangles) {
      for (const candidateIndex of node.triangles) {
        const candidate = triangles[candidateIndex];

        // Edge-adjacent faces are the source surface itself. Faces meeting at
        // only one apex weld can still be opposite walls of a tapered spear or
        // horn and must remain eligible for a real inward hit.
        if (candidateIndex === sourceIndex || candidate.componentId !== source.componentId
          || sharedWeldCount(source, candidate) >= 2
          || dot(source.normal, candidate.normal) > OPPOSING_NORMAL_DOT) continue;

        const distance = rayTriangleDistance(origin, direction, candidate, meshes[candidate.meshIndex], nearest);

        if (distance !== null && distance < nearest) {
          nearest = distance;
          nearestTriangle = candidateIndex;
        }
      }
    } else {
      if (node.left) stack.push(node.left);
      if (node.right) stack.push(node.right);
    }
  }

  return nearestTriangle >= 0 ? { distance: nearest, triangle: nearestTriangle } : null;
}

/**
 * A sharp convex point has no opposite surface along its inward normal. For
 * edge/tip probes only, fall back to the nearest opposing face in Euclidean
 * space so a spear point cannot evade the wall check merely because it tapers.
 */
function nearestOpposingProximity(
  bvh: BvhNode,
  triangles: RayTriangle[],
  meshes: MutableMesh[],
  sourceIndex: number,
  point: ArrayLike<number>,
  maximumDistance: number,
): { distance: number; triangle: number } | null {
  const source = triangles[sourceIndex];
  const stack = [bvh];
  let nearest2 = maximumDistance * maximumDistance;
  let nearestTriangle = -1;

  while (stack.length > 0) {
    const node = <BvhNode>stack.pop();

    if (pointBoundsDistanceSquared(point, node.boundsMinimum, node.boundsMaximum) > nearest2) continue;

    if (node.triangles) {
      for (const candidateIndex of node.triangles) {
        const candidate = triangles[candidateIndex];

        if (candidateIndex === sourceIndex || candidate.componentId !== source.componentId
          || sharedWeldCount(source, candidate) >= 2
          || dot(source.normal, candidate.normal) > OPPOSING_NORMAL_DOT) continue;

        const distance2 = pointTriangleDistanceSquared(
          point,
          candidate,
          meshes[candidate.meshIndex],
        );

        if (distance2 > POSITION_EPSILON * POSITION_EPSILON && distance2 < nearest2) {
          nearest2 = distance2;
          nearestTriangle = candidateIndex;
        }
      }
    } else {
      if (node.left) stack.push(node.left);
      if (node.right) stack.push(node.right);
    }
  }

  return nearestTriangle >= 0 ? { distance: Math.sqrt(nearest2), triangle: nearestTriangle } : null;
}

function sampledPoint(mesh: MutableMesh, triangle: RayTriangle, barycentric: ArrayLike<number>): [number, number, number] {
  const point: [number, number, number] = [0, 0, 0];

  for (let corner = 0; corner < 3; corner++) {
    const offset = triangle.indices[corner] * 3;

    point[0] += mesh.vertices[offset] * barycentric[corner];
    point[1] += mesh.vertices[offset + 1] * barycentric[corner];
    point[2] += mesh.vertices[offset + 2] * barycentric[corner];
  }

  return point;
}

function maximumTriangleEdgeLength(mesh: MutableMesh, triangle: RayTriangle): number {
  let maximum = 0;

  for (let edge = 0; edge < 3; edge++) {
    const a = triangle.indices[edge] * 3;
    const b = triangle.indices[(edge + 1) % 3] * 3;

    maximum = Math.max(maximum, Math.hypot(
      mesh.vertices[b] - mesh.vertices[a],
      mesh.vertices[b + 1] - mesh.vertices[a + 1],
      mesh.vertices[b + 2] - mesh.vertices[a + 2],
    ));
  }

  return maximum;
}

function requestDisplacement(
  requests: Map<string, DisplacementRequest>,
  triangle: RayTriangle,
  normal: ArrayLike<number>,
  amount: number,
  excludedWeld = -1,
): void {
  for (const weld of triangle.welds) {
    // Widen the ring below a shared sharp point without lengthening the point;
    // moving the apex along its averaged normal merely extends the brittle
    // taper and does not improve its transverse printable width.
    if (weld === excludedWeld) continue;

    const key = `${triangle.meshIndex}:${weld}`;
    let request = requests.get(key);

    if (!request) {
      request = { componentId: triangle.componentId, maximum: 0, weight: 0, x: 0, y: 0, z: 0 };
      requests.set(key, request);
    }

    request.x += normal[0] * amount;
    request.y += normal[1] * amount;
    request.z += normal[2] * amount;
    request.weight += amount;
    request.maximum = Math.max(request.maximum, amount);
  }
}

function proposedDisplacements(
  requests: Map<string, DisplacementRequest>,
  targetThickness: number,
): Map<string, [number, number, number]> {
  const result = new Map<string, [number, number, number]>();

  for (const [key, request] of requests) {
    const direction = normalize(request.x, request.y, request.z);

    if (direction) {
      const amount = Math.min(targetThickness * 0.5, request.maximum);

      result.set(key, [direction[0] * amount, direction[1] * amount, direction[2] * amount]);
    }
  }

  return result;
}

interface ComponentFaces {
  faceOffsets: number[];
  meshIndex: number;
}

function componentFaceGroups(meshes: MutableMesh[]): Map<number, ComponentFaces> {
  const result = new Map<number, ComponentFaces>();

  for (let meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
    const mesh = meshes[meshIndex];

    for (let faceOffset = 0; faceOffset + 2 < mesh.faces.length; faceOffset += 3) {
      const componentId = mesh.componentIds[Math.floor(faceOffset / 3)];

      if (componentId < 0) continue;

      let group = result.get(componentId);

      if (!group) {
        group = { faceOffsets: [], meshIndex };
        result.set(componentId, group);
      }

      group.faceOffsets.push(faceOffset);
    }
  }

  return result;
}

function displacedTriangleNormal(
  mesh: MutableMesh,
  meshIndex: number,
  faceOffset: number,
  displacements: Map<string, [number, number, number]>,
  scale: number,
): [number, number, number] | null {
  const coordinates = new Array<number>(9);

  for (let corner = 0; corner < 3; corner++) {
    const vertex = mesh.faces[faceOffset + corner];
    const sourceOffset = vertex * 3;
    const targetOffset = corner * 3;
    const displacement = displacements.get(`${meshIndex}:${mesh.weldIds[vertex]}`);

    for (let axis = 0; axis < 3; axis++) {
      coordinates[targetOffset + axis] = mesh.vertices[sourceOffset + axis]
        + (displacement ? displacement[axis] * scale : 0);
    }
  }

  const info = triangleNormal(coordinates, 0, 1, 2);

  return info ? info.normal : null;
}

function validComponentDisplacement(
  meshes: MutableMesh[],
  group: ComponentFaces,
  displacements: Map<string, [number, number, number]>,
  scale: number,
): boolean {
  const mesh = meshes[group.meshIndex];

  for (const faceOffset of group.faceOffsets) {
    const original = triangleNormal(
      mesh.vertices,
      mesh.faces[faceOffset],
      mesh.faces[faceOffset + 1],
      mesh.faces[faceOffset + 2],
    );
    const moved = displacedTriangleNormal(mesh, group.meshIndex, faceOffset, displacements, scale);

    if (!original || !moved || dot(original.normal, moved) <= 0) return false;
  }

  return true;
}

function weldVertexGroups(meshes: MutableMesh[]): Map<string, number[]> {
  const result = new Map<string, number[]>();

  for (let meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
    const mesh = meshes[meshIndex];

    for (let vertex = 0; vertex < mesh.vertices.length / 3; vertex++) {
      const key = `${meshIndex}:${mesh.weldIds[vertex]}`;
      let vertices = result.get(key);

      if (!vertices) {
        vertices = [];
        result.set(key, vertices);
      }

      vertices.push(vertex);
    }
  }

  return result;
}

function applyDisplacements(
  meshes: MutableMesh[],
  groupedVertices: Map<string, number[]>,
  displacements: Map<string, [number, number, number]>,
  scale: number,
): Set<number> {
  const movedMeshes = new Set<number>();

  for (const [key, displacement] of displacements) {
    const separator = key.indexOf(':');
    const meshIndex = Number(key.slice(0, separator));
    const mesh = meshes[meshIndex];
    const vertices = groupedVertices.get(key) || [];

    for (const vertex of vertices) {
      const offset = vertex * 3;

      mesh.vertices[offset] += displacement[0] * scale;
      mesh.vertices[offset + 1] += displacement[1] * scale;
      mesh.vertices[offset + 2] += displacement[2] * scale;
    }

    if (vertices.length > 0) movedMeshes.add(meshIndex);
  }

  return movedMeshes;
}

function recomputeNormals(mesh: MutableMesh): void {
  const normals = new Array(mesh.vertices.length).fill(0);

  for (let face = 0; face + 2 < mesh.faces.length; face += 3) {
    const a = mesh.faces[face];
    const b = mesh.faces[face + 1];
    const c = mesh.faces[face + 2];
    const info = triangleNormal(mesh.vertices, a, b, c);

    if (!info) continue;

    for (const vertex of [a, b, c]) {
      const offset = vertex * 3;

      normals[offset] += info.normal[0] * info.area2;
      normals[offset + 1] += info.normal[1] * info.area2;
      normals[offset + 2] += info.normal[2] * info.area2;
    }
  }

  for (let vertex = 0; vertex < normals.length / 3; vertex++) {
    const offset = vertex * 3;
    const normal = normalize(normals[offset], normals[offset + 1], normals[offset + 2]);

    if (normal) {
      normals[offset] = normal[0];
      normals[offset + 1] = normal[1];
      normals[offset + 2] = normal[2];
    } else {
      normals[offset] = 0;
      normals[offset + 1] = 0;
      normals[offset + 2] = 1;
    }
  }

  mesh.normals = normals;
}

function createLocalThicknessMetadata(): StlLocalThicknessMetadata {
  return {
    addedTriangles: 0,
    ambiguousOpenComponents: 0,
    broadOpenComponents: 0,
    removedNestedInteriorComponents: 0,
    removedNestedInteriorTriangles: 0,
    sealedOpenVolumeComponents: 0,
    sealedOpenVolumeCapTriangles: 0,
    thickenedOpenSheetComponents: 0,
    attenuatedLocalAdjustmentComponents: 0,
    attenuatedThinFacePairs: 0,
    adjustedLocalComponents: 0,
    adjustedThinFacePairs: 0,
    capLimitedComponents: 0,
    componentCount: 0,
    creaseSplitComponents: 0,
    creaseSplitEdges: 0,
    creaseSplitPatches: 0,
    failedLocalRepairComponents: 0,
    failedLocalThinFacePairs: 0,
    hitSamples: 0,
    limited: false,
    localThinFacePairs: 0,
    localThinFaces: 0,
    maximumDisplacement: 0,
    miterLimitedComponents: 0,
    miterLimitedFaces: 0,
    miterLimitedWeldVertices: 0,
    movedWeldVertices: 0,
    nonManifoldComponents: 0,
    outputTriangleCount: 0,
    recoveredEdgeFans: 0,
    reorientedOpenComponents: 0,
    reorientedOpenFaces: 0,
    skippedInvalidTriangles: 0,
    solidifiedOpenComponents: 0,
    sourceTriangleCount: 0,
    testedSamples: 0,
    validSourceTriangleCount: 0,
  };
}

/** Mark triangles belonging to broad authored sheets before alpha clipping. */
export function broadOpenSheetFaceMask(
  input: StlLocalThicknessIndexedMesh,
  requestedBroadThickness: number,
): Uint8Array {
  const faceMask = new Uint8Array(Math.floor(input.faces.length / 3));
  const broadThickness = Number.isFinite(requestedBroadThickness)
    ? Math.max(0, requestedBroadThickness)
    : 0;

  if (!(broadThickness > 0) || faceMask.length === 0) return faceMask;

  const metadata = createLocalThicknessMetadata();

  for (const component of analyzeComponents(input, metadata)) {
    if (component.boundary.length === 0 || !component.solidifiable
      // Coverage-edge refinement adds many interior triangles without
      // increasing the intact card boundary. For an authored alpha card, an
      // orientable open component with the required physical span is enough;
      // the stricter boundary-complexity test remains in force for ordinary
      // unmasked final geometry.
      || !isBroadOpenSheet(component, broadThickness, 0)) continue;

    for (const face of component.faces) faceMask[face.sourceFace] = 1;
  }

  return faceMask;
}

/**
 * Make safe open body surfaces into filled boundary volumes, thicken genuine
 * sheets, then detect locally thin walls with Blender-style inward surface rays
 * and offset each detected wall outwards. Targets are expressed in the same
 * absolute units as the mesh coordinates. A stronger broad-sheet target can
 * reinforce large cloth panels without applying the same expansion to small
 * open accessories or closed geometry.
 */
export function reinforceLocalWallThickness(
  inputs: StlLocalThicknessIndexedMesh[],
  requestedTargetThickness: number,
  requestedMaximumTriangles: number,
  requestedOpenSheetThickness = requestedTargetThickness,
  requestedBroadOpenSheetThickness = requestedOpenSheetThickness,
): StlLocalThicknessResult {
  const targetThickness = Number.isFinite(requestedTargetThickness)
    ? Math.max(0, requestedTargetThickness)
    : 0;
  const openSheetThickness = Number.isFinite(requestedOpenSheetThickness)
    ? Math.max(0, requestedOpenSheetThickness)
    : targetThickness;
  const broadOpenSheetThickness = Number.isFinite(requestedBroadOpenSheetThickness)
    ? Math.max(0, requestedBroadOpenSheetThickness)
    : openSheetThickness;
  const maximumTriangles = Number.isFinite(requestedMaximumTriangles)
    ? Math.max(0, Math.floor(requestedMaximumTriangles))
    : Number.MAX_SAFE_INTEGER;
  const metadata = createLocalThicknessMetadata();
  const components = inputs.map((input) => analyzeComponents(input, metadata));
  const outputMeshes: MutableMesh[] = inputs.map(() => ({
    componentIds: [], faces: [], normals: [], thicknessSafeFaces: [], vertices: [], weldIds: [],
  }));
  const nextWeldIds = inputs.map(() => 0);
  const residualComponents = new Set<number>();
  const effectiveCap = Math.max(maximumTriangles, metadata.validSourceTriangleCount);
  let plannedTriangles = metadata.validSourceTriangleCount;
  let nextComponentId = 0;
  const componentRecords: ComponentRecord[] = [];

  for (let meshIndex = 0; meshIndex < components.length; meshIndex++) {
    for (const component of components[meshIndex]) {
      const bounds = componentBounds(component);

      componentRecords.push({
        component,
        componentId: nextComponentId++,
        maximum: bounds.maximum,
        meshIndex,
        minimum: bounds.minimum,
      });
    }
  }

  const nestedInteriorComponents = findNestedInteriorComponents(componentRecords);
  nextComponentId = 0;

  if (maximumTriangles < metadata.validSourceTriangleCount) metadata.limited = true;

  for (let meshIndex = 0; meshIndex < inputs.length; meshIndex++) {
    for (const component of components[meshIndex]) {
      const componentId = nextComponentId++;

      metadata.componentCount += 1;

      if (nestedInteriorComponents.has(componentId)) {
        metadata.removedNestedInteriorComponents += 1;
        metadata.removedNestedInteriorTriangles += component.faces.length;
        continue;
      }

      let output: MutableMesh;

      // Try to close every open component before applying the sheet-shell
      // fallback. This is deliberately attempted even when authored winding
      // is imperfect: the undirected boundary recovery can still produce a
      // valid cap, and retaining the unsealed source is never a better STL
      // result for a normal printable model.
      const sealed = (openSheetThickness > 0 || broadOpenSheetThickness > 0)
        && component.boundary.length > 0
        ? sealOpenVolumeComponent(inputs[meshIndex], component, componentId)
        : null;

      if (sealed) {
        output = sealed.mesh;
        residualComponents.add(componentId);
        metadata.solidifiedOpenComponents += 1;
        metadata.sealedOpenVolumeComponents += 1;
        metadata.sealedOpenVolumeCapTriangles += sealed.capTriangles.length;
        nextWeldIds[meshIndex] = appendMesh(outputMeshes[meshIndex], output, nextWeldIds[meshIndex]);
        continue;
      }

      if (component.nonManifold) {
        metadata.nonManifoldComponents += 1;
        output = copyComponent(inputs[meshIndex], component, componentId);
      } else if ((openSheetThickness > 0 || broadOpenSheetThickness > 0)
        && component.boundary.length > 0 && component.solidifiable) {
        const shellTriangles = component.faces.length * 2 + component.boundary.length * 2;
        const addedTriangles = shellTriangles - component.faces.length;
        // Alpha contour clipping can split one authored cloth card into a
        // main panel and several disconnected tufts. Carrying the pre-cut
        // classification keeps every derived printable piece at the intended
        // cloth target without treating unrelated small accessories as broad.
        const broadOpenSheet = component.broadSheetHint
          || isBroadOpenSheet(component, broadOpenSheetThickness);
        const componentSheetThickness = broadOpenSheet
          ? broadOpenSheetThickness
          : openSheetThickness;

        if (componentSheetThickness > 0 && plannedTriangles + addedTriangles <= effectiveCap) {
          const shell = solidifyComponent(inputs[meshIndex], component, componentSheetThickness, componentId);

          if (shell) {
            output = shell.mesh;
            plannedTriangles += addedTriangles;
            metadata.solidifiedOpenComponents += 1;
            metadata.thickenedOpenSheetComponents += 1;
            if (broadOpenSheet && broadOpenSheetThickness !== openSheetThickness) {
              metadata.broadOpenComponents += 1;
            }
            metadata.miterLimitedFaces += shell.limitedFaces;
            metadata.miterLimitedWeldVertices += shell.limitedWeldVertices;

            if (shell.limitedFaces > 0 || shell.limitedWeldVertices > 0) {
              metadata.miterLimitedComponents += 1;
            }
          } else {
            output = copyComponent(inputs[meshIndex], component, componentId);
            metadata.ambiguousOpenComponents += 1;
          }
        } else {
          output = copyComponent(inputs[meshIndex], component, componentId);
          metadata.capLimitedComponents += 1;
          metadata.limited = true;
        }
      } else {
        output = copyComponent(inputs[meshIndex], component, componentId);

        if (component.boundary.length > 0) metadata.ambiguousOpenComponents += 1;
      }

      nextWeldIds[meshIndex] = appendMesh(outputMeshes[meshIndex], output, nextWeldIds[meshIndex]);
    }
  }

  const triangles = rayTriangles(outputMeshes);

  if (targetThickness > 0 && triangles.length > 0) {
    const bvh = buildBvh(triangles);
    const requests = new Map<string, DisplacementRequest>();
    const thinFaces = new Set<number>();
    const thinPairs = new Set<string>();
    const thinPairsByComponent = new Map<number, Set<string>>();
    const modelMinimum = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    const modelMaximum = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

    for (const triangle of triangles) {
      for (let axis = 0; axis < 3; axis++) {
        modelMinimum[axis] = Math.min(modelMinimum[axis], triangle.boundsMinimum[axis]);
        modelMaximum[axis] = Math.max(modelMaximum[axis], triangle.boundsMaximum[axis]);
      }
    }

    const modelSpan = Math.hypot(
      modelMaximum[0] - modelMinimum[0],
      modelMaximum[1] - modelMinimum[1],
      modelMaximum[2] - modelMinimum[2],
    );
    const bias = Math.max(POSITION_EPSILON, targetThickness * 1e-4, modelSpan * 1e-9);
    const thinTolerance = Math.max(POSITION_EPSILON, targetThickness * 1e-4);

    for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex++) {
      const triangle = triangles[triangleIndex];
      const mesh = outputMeshes[triangle.meshIndex];
      const direction = [-triangle.normal[0], -triangle.normal[1], -triangle.normal[2]];

      const hasFeatureSamples = maximumTriangleEdgeLength(mesh, triangle)
        >= targetThickness * FEATURE_SAMPLE_MINIMUM_EDGE_FACTOR;
      const barycentrics = hasFeatureSamples
        ? ALL_SAMPLE_BARYCENTRICS
        : SAMPLE_BARYCENTRICS;

      for (const barycentric of barycentrics) {
        const point = sampledPoint(mesh, triangle, barycentric);
        const origin = [
          point[0] + direction[0] * bias,
          point[1] + direction[1] * bias,
          point[2] + direction[2] * bias,
        ];

        metadata.testedSamples += 1;

        let hit = nearestOpposingHit(
          bvh,
          triangles,
          outputMeshes,
          triangleIndex,
          origin,
          direction,
          Math.max(0, targetThickness - bias),
        );

        let measured = hit ? hit.distance + bias : Number.POSITIVE_INFINITY;

        if (!hit && hasFeatureSamples && FEATURE_SAMPLE_BARYCENTRICS.indexOf(barycentric) !== -1) {
          hit = nearestOpposingProximity(
            bvh,
            triangles,
            outputMeshes,
            triangleIndex,
            point,
            targetThickness,
          );
          measured = hit ? hit.distance : Number.POSITIVE_INFINITY;
        }

        if (!hit) continue;

        metadata.hitSamples += 1;

        if (measured >= targetThickness - thinTolerance) continue;

        const hitTriangle = triangles[hit.triangle];
        const sharedApex = singleSharedWeld(triangle, hitTriangle);
        const deficiency = targetThickness - measured;
        const halfDeficiency = Math.min(targetThickness * 0.5, deficiency * 0.5);
        const lower = Math.min(triangleIndex, hit.triangle);
        const upper = Math.max(triangleIndex, hit.triangle);

        thinFaces.add(triangleIndex);
        thinFaces.add(hit.triangle);
        const pairKey = `${lower}:${upper}`;
        let componentPairs = thinPairsByComponent.get(triangle.componentId);

        if (!componentPairs) {
          componentPairs = new Set<string>();
          thinPairsByComponent.set(triangle.componentId, componentPairs);
        }

        thinPairs.add(pairKey);
        componentPairs.add(pairKey);
        requestDisplacement(requests, triangle, triangle.normal, halfDeficiency, sharedApex);
        requestDisplacement(requests, hitTriangle, hitTriangle.normal, halfDeficiency, sharedApex);
      }
    }

    const displacements = proposedDisplacements(requests, targetThickness);
    const displacementsByComponent = new Map<number, Map<string, [number, number, number]>>();

    for (const [key, displacement] of displacements) {
      const request = requests.get(key);

      if (!request) continue;

      let componentDisplacements = displacementsByComponent.get(request.componentId);

      if (!componentDisplacements) {
        componentDisplacements = new Map<string, [number, number, number]>();
        displacementsByComponent.set(request.componentId, componentDisplacements);
      }

      componentDisplacements.set(key, displacement);
    }

    const facesByComponent = componentFaceGroups(outputMeshes);
    const verticesByWeld = weldVertexGroups(outputMeshes);
    const movedMeshes = new Set<number>();
    const movedWelds = new Set<string>();

    for (const [componentId, componentPairs] of thinPairsByComponent) {
      const componentDisplacements = displacementsByComponent.get(componentId);
      const faceGroup = facesByComponent.get(componentId);
      let appliedScale = 1;
      let valid = !!componentDisplacements && componentDisplacements.size > 0 && !!faceGroup
        && validComponentDisplacement(outputMeshes, faceGroup, componentDisplacements, appliedScale);

      for (let step = 0; step < MAXIMUM_LINE_SEARCH_STEPS && !valid; step++) {
        appliedScale *= 0.5;
        valid = !!componentDisplacements && componentDisplacements.size > 0 && !!faceGroup
          && validComponentDisplacement(outputMeshes, faceGroup, componentDisplacements, appliedScale);
      }

      if (!valid || !componentDisplacements) {
        metadata.failedLocalRepairComponents += 1;
        metadata.failedLocalThinFacePairs += componentPairs.size;
        continue;
      }

      const locallyMovedMeshes = applyDisplacements(
        outputMeshes,
        verticesByWeld,
        componentDisplacements,
        appliedScale,
      );

      for (const meshIndex of locallyMovedMeshes) movedMeshes.add(meshIndex);
      for (const key of componentDisplacements.keys()) movedWelds.add(key);

      metadata.adjustedLocalComponents += 1;
      metadata.adjustedThinFacePairs += componentPairs.size;

      if (appliedScale < 1) {
        metadata.attenuatedLocalAdjustmentComponents += 1;
        metadata.attenuatedThinFacePairs += componentPairs.size;
      }

      for (const displacement of componentDisplacements.values()) {
        metadata.maximumDisplacement = Math.max(
          metadata.maximumDisplacement,
          Math.hypot(displacement[0], displacement[1], displacement[2]) * appliedScale,
        );
      }
    }

    for (const meshIndex of movedMeshes) recomputeNormals(outputMeshes[meshIndex]);

    metadata.movedWeldVertices = movedWelds.size;

    metadata.localThinFaces = thinFaces.size;
    metadata.localThinFacePairs = thinPairs.size;
  }

  // Local wall adjustment can collapse an already marginal Float32 cap facet.
  // Repair serialized-position residuals only after every vertex displacement
  // is final so the exported body remains an oriented closed manifold.
  for (const mesh of outputMeshes) {
    metadata.addedTriangles += sealResidualOutputBoundaries(mesh, residualComponents);
  }

  const meshes = outputMeshes.map((mesh) => ({
    componentIds: new Uint32Array(mesh.componentIds),
    faces: new Uint32Array(mesh.faces),
    normals: new Float32Array(mesh.normals),
    vertices: new Float32Array(mesh.vertices),
    weldIds: new Uint32Array(mesh.weldIds),
  }));

  metadata.outputTriangleCount = meshes.reduce((total, mesh) => total + mesh.faces.length / 3, 0);
  metadata.addedTriangles = metadata.outputTriangleCount - metadata.validSourceTriangleCount;

  return { meshes, metadata };
}
