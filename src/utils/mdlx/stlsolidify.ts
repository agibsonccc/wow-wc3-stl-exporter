import createManifoldModule, { ManifoldToplevel, Vec3 } from 'manifold-3d';
import manifoldWasmUrl from 'manifold-3d/manifold.wasm';
import {
  isStlBroadSheetAttachmentGroup,
  planStlAttachmentConnectors,
  StlAttachmentConnector,
  StlAttachmentGroup,
  selectStlStructuralAttachmentGroups,
} from './stlattachments';

const STL_HEADER_BYTES = 80;
const STL_COUNT_BYTES = 4;
const STL_TRIANGLE_BYTES = 50;
const STL_VERTEX_OFFSET = 12;
const STL_ATTRIBUTE_OFFSET = 48;
// A one-face sheet becomes an eight-triangle triangular prism during print
// preparation. Alpha-contour slivers can be smaller than Float32 precision at
// their authored world position, leaving that otherwise convex prism with a
// collapsed edge after STL serialization. Restrict hull repair to small parts
// so a malformed full body can never be silently replaced by its convex hull.
const MAX_CONVEX_REPAIR_TRIANGLES = 64;
// Alpha contours can terminate against an existing shell seam and leave a
// short exterior strip sharing a chain of edges three times. Removing only
// the less-continuous face at each triple-use edge exposes an ordinary opening
// that can be capped while preserving the smooth authored shell pair.
const MAX_BRANCHED_FIN_STRIP_TRIANGLES = 512;
// A detailed alpha mask can produce tens of thousands of freestanding relief
// grains. Besides being far below the requested wall thickness, importing all
// of them can exhaust the browser's WASM heap. Keep up to 1024 structural
// solids (body, equipment, cloth, fur tufts, feathers) and discard only the
// detached relief-sized residue before the exact Boolean pass.
const MAXIMUM_BOOLEAN_COMPONENTS = 1024;
// Deformation can move an otherwise volume-like open body just past the early
// print-prep coherence threshold. Require a much stronger centered-volume
// signal for this late positional retry, while allowing a little more normal
// cancellation so animation does not turn the same body into a hollow shell.
const LATE_VOLUME_FILL_RATIO = 0.05;
const LATE_VOLUME_MAXIMUM_NORMAL_COHERENCE = 0.7;

interface TriangleGroup {
  cursor: number;
  triangleCount: number;
  triVerts: Uint32Array;
  vertProperties: Float32Array;
}

export interface StlSolidifyResult {
  attachmentConnectorCount: number;
  buffer: ArrayBuffer;
  inputComponentCount: number;
  inputTriangleCount: number;
  outputTriangleCount: number;
  repairedComponentCount: number;
  repairedInputTriangleCount: number;
  volumeMm3: number;
}

interface ImportedSolidPart {
  manifold: InstanceType<ManifoldToplevel['Manifold']>;
  repaired: boolean;
}

type SolidManifold = InstanceType<ManifoldToplevel['Manifold']>;
type SolidMesh = ReturnType<SolidManifold['getMesh']>;

interface ConnectedMeshAnalysis {
  componentCount: number;
  groups: StlAttachmentGroup[];
  primaryTriangles: Uint32Array;
}

interface OpenSurfaceEdge {
  a: number;
  b: number;
  face: number;
}

interface IndexedOpenSurface {
  boundaryLoops: OpenSurfaceEdge[][];
  componentSpan: number;
  faceArea2: number[];
  faceNormals: Vec3[];
  faces: Array<[number, number, number]>;
  normalCoherence: number;
  normalizedCenteredVolume: number;
  points: Vec3[];
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalized(value: Vec3): Vec3 | null {
  const length = Math.hypot(value[0], value[1], value[2]);

  return Number.isFinite(length) && length > 0
    ? [value[0] / length, value[1] / length, value[2] / length]
    : null;
}

function offsetPoint(point: Vec3, direction: Vec3, distance: number): Vec3 {
  return [
    point[0] + direction[0] * distance,
    point[1] + direction[1] * distance,
    point[2] + direction[2] * distance,
  ];
}

/** Make a narrow octagonal bridge whose ends overlap both nearby solids. */
function attachmentConnectorPart(
  module: ManifoldToplevel,
  connector: StlAttachmentConnector,
  minimumThickness: number,
): InstanceType<ManifoldToplevel['Manifold']> | null {
  const direction = normalized(subtract(connector.second, connector.first));

  if (!direction) return null;

  const reference: Vec3 = Math.abs(direction[0]) <= Math.abs(direction[1])
    && Math.abs(direction[0]) <= Math.abs(direction[2])
    ? [1, 0, 0]
    : (Math.abs(direction[1]) <= Math.abs(direction[2]) ? [0, 1, 0] : [0, 0, 1]);
  const firstNormal = normalized(cross(direction, reference));

  if (!firstNormal) return null;

  const secondNormal = normalized(cross(direction, firstNormal));

  if (!secondNormal) return null;

  const radius = minimumThickness * 0.625;
  const points: Vec3[] = [];

  // Put an octagonal poly-sphere around each sampled surface point. A ball
  // centered on a surface necessarily overlaps the local solid regardless of
  // its normal; the former pointed/cylindrical ends could miss a curved plume
  // when the nearest-vertex direction happened to be nearly tangential.
  for (const center of [connector.first, connector.second]) {
    for (const axialWeight of [-1, -0.5, 0, 0.5, 1]) {
      if (Math.abs(axialWeight) === 1) {
        points.push(offsetPoint(center, direction, axialWeight * radius));
        continue;
      }

      const ringRadius = Math.sqrt(1 - axialWeight * axialWeight) * radius;

      for (let segment = 0; segment < 8; segment++) {
        const angle = segment * Math.PI / 4;
        const firstWeight = Math.cos(angle) * ringRadius;
        const secondWeight = Math.sin(angle) * ringRadius;

        points.push([
          center[0] + direction[0] * axialWeight * radius
            + firstNormal[0] * firstWeight + secondNormal[0] * secondWeight,
          center[1] + direction[1] * axialWeight * radius
            + firstNormal[1] * firstWeight + secondNormal[1] * secondWeight,
          center[2] + direction[2] * axialWeight * radius
            + firstNormal[2] * firstWeight + secondNormal[2] * secondWeight,
        ]);
      }
    }
  }

  let bridge: InstanceType<ManifoldToplevel['Manifold']> | null = null;

  try {
    bridge = module.Manifold.hull(points);

    if (bridge.status() === 'NoError'
      && Number.isFinite(bridge.volume()) && bridge.volume() > 0) return bridge;
  } catch (_bridgeError) {
    // A failed optional bridge must not reject otherwise printable geometry.
  }

  if (bridge) bridge.delete();
  return null;
}

/**
 * Give a Float32-collapsed micro-fragment enough third-dimensional extent for
 * a printable hull. The original print-prep target is used, so this restores
 * the thickness that the fragment was supposed to have instead of inventing a
 * separate arbitrary enlargement.
 */
function expandedMicroHullPoints(points: Vec3[], requestedThickness: number): Vec3[] {
  if (points.length === 0) return [];

  let first = 0;
  let second = 0;
  let maximumDistance2 = 0;

  for (let a = 0; a < points.length; a++) {
    for (let b = a + 1; b < points.length; b++) {
      const delta = subtract(points[b], points[a]);
      const distance2 = dot(delta, delta);

      if (distance2 > maximumDistance2) {
        maximumDistance2 = distance2;
        first = a;
        second = b;
      }
    }
  }

  const span = Math.sqrt(maximumDistance2);
  const thickness = Number.isFinite(requestedThickness) && requestedThickness > 0
    ? requestedThickness
    : Math.max(span * 1e-4, 1e-5);
  const halfThickness = thickness * 0.5;

  if (!(span > 0)) {
    const point = points[0];
    const expanded: Vec3[] = [];

    for (const x of [-halfThickness, halfThickness]) {
      for (const y of [-halfThickness, halfThickness]) {
        for (const z of [-halfThickness, halfThickness]) {
          expanded.push([point[0] + x, point[1] + y, point[2] + z]);
        }
      }
    }

    return expanded;
  }

  const direction = <Vec3>normalized(subtract(points[second], points[first]));
  let planeNormal: Vec3 | null = null;
  let maximumArea = 0;

  for (const point of points) {
    const candidate = cross(direction, subtract(point, points[first]));
    const area = Math.hypot(candidate[0], candidate[1], candidate[2]);

    if (area > maximumArea) {
      maximumArea = area;
      planeNormal = normalized(candidate);
    }
  }

  const dimensionTolerance = Math.max(1e-8, span * 1e-7);

  if (planeNormal && maximumArea > dimensionTolerance) {
    let maximumPlaneDistance = 0;

    for (const point of points) {
      maximumPlaneDistance = Math.max(
        maximumPlaneDistance,
        Math.abs(dot(subtract(point, points[first]), planeNormal)),
      );
    }

    // Only inflate a truly planar cloud. A full-dimensional rejected part is
    // left for the strict error path rather than being geometrically changed.
    if (maximumPlaneDistance <= dimensionTolerance) {
      const inPlaneNormal = <Vec3>normalized(cross(planeNormal, direction));
      let minimumInPlane = Number.POSITIVE_INFINITY;
      let maximumInPlane = Number.NEGATIVE_INFINITY;

      for (const point of points) {
        const projection = dot(subtract(point, points[first]), inPlaneNormal);
        minimumInPlane = Math.min(minimumInPlane, projection);
        maximumInPlane = Math.max(maximumInPlane, projection);
      }

      const longitudinalPadding = Math.max(0, (thickness - span) * 0.5);
      const inPlanePadding = Math.max(
        0, (thickness - (maximumInPlane - minimumInPlane)) * 0.5,
      );
      const longitudinalSigns = longitudinalPadding > 0 ? [-1, 1] : [0];
      const inPlaneSigns = inPlanePadding > 0 ? [-1, 1] : [0];
      const expanded: Vec3[] = [];

      for (const point of points) {
        for (const longitudinalSign of longitudinalSigns) {
          for (const inPlaneSign of inPlaneSigns) {
            for (const normalSign of [-1, 1]) {
              expanded.push([
                point[0] + direction[0] * longitudinalPadding * longitudinalSign
                  + inPlaneNormal[0] * inPlanePadding * inPlaneSign
                  + planeNormal[0] * halfThickness * normalSign,
                point[1] + direction[1] * longitudinalPadding * longitudinalSign
                  + inPlaneNormal[1] * inPlanePadding * inPlaneSign
                  + planeNormal[1] * halfThickness * normalSign,
                point[2] + direction[2] * longitudinalPadding * longitudinalSign
                  + inPlaneNormal[2] * inPlanePadding * inPlaneSign
                  + planeNormal[2] * halfThickness * normalSign,
              ]);
            }
          }
        }
      }

      return expanded;
    }

    return [];
  }

  const reference: Vec3 = Math.abs(direction[0]) <= Math.abs(direction[1])
    && Math.abs(direction[0]) <= Math.abs(direction[2])
    ? [1, 0, 0]
    : (Math.abs(direction[1]) <= Math.abs(direction[2]) ? [0, 1, 0] : [0, 0, 1]);
  const firstNormal = <Vec3>normalized(cross(direction, reference));
  const secondNormal = <Vec3>normalized(cross(direction, firstNormal));
  const longitudinalPadding = Math.max(0, (thickness - span) * 0.5);
  const longitudinalSigns = longitudinalPadding > 0 ? [-1, 1] : [0];
  const expanded: Vec3[] = [];

  for (const point of points) {
    for (const longitudinalSign of longitudinalSigns) {
      for (const firstSign of [-1, 1]) {
        for (const secondSign of [-1, 1]) {
          expanded.push([
            point[0] + direction[0] * longitudinalPadding * longitudinalSign
              + firstNormal[0] * halfThickness * firstSign
              + secondNormal[0] * halfThickness * secondSign,
            point[1] + direction[1] * longitudinalPadding * longitudinalSign
              + firstNormal[1] * halfThickness * firstSign
              + secondNormal[1] * halfThickness * secondSign,
            point[2] + direction[2] * longitudinalPadding * longitudinalSign
              + firstNormal[2] * halfThickness * firstSign
              + secondNormal[2] * halfThickness * secondSign,
          ]);
        }
      }
    }
  }

  return expanded;
}

function analyzeIndexedOpenSurface(
  group: TriangleGroup,
  diagnostic?: string[],
): IndexedOpenSurface | null {
  const reject = (reason: string): null => {
    diagnostic?.push(reason);
    return null;
  };
  const pointIds = new Map<string, number>();
  const points: Vec3[] = [];
  const faces: Array<[number, number, number]> = [];
  const faceNormals: Vec3[] = [];
  const faceArea2: number[] = [];
  const edges = new Map<string, OpenSurfaceEdge[]>();
  const minimum: Vec3 = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const maximum: Vec3 = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

  const pointId = (offset: number): number | null => {
    const point: Vec3 = [
      group.vertProperties[offset],
      group.vertProperties[offset + 1],
      group.vertProperties[offset + 2],
    ];

    if (!point.every(Number.isFinite)) return reject('non-finite position');

    const key = `${point[0]},${point[1]},${point[2]}`;
    let id = pointIds.get(key);

    if (id === undefined) {
      id = points.length;
      pointIds.set(key, id);
      points.push(point);

      for (let axis = 0; axis < 3; axis++) {
        minimum[axis] = Math.min(minimum[axis], point[axis]);
        maximum[axis] = Math.max(maximum[axis], point[axis]);
      }
    }

    return id;
  };

  for (let triangle = 0; triangle < group.triangleCount; triangle++) {
    const face = [
      pointId(triangle * 9),
      pointId(triangle * 9 + 3),
      pointId(triangle * 9 + 6),
    ];

    if (face.some((vertex) => vertex === null)) return reject('invalid face position');

    const indexedFace = <[number, number, number]>face;
    const a = points[indexedFace[0]];
    const b = points[indexedFace[1]];
    const c = points[indexedFace[2]];
    const rawNormal = cross(subtract(b, a), subtract(c, a));
    const area2 = Math.hypot(rawNormal[0], rawNormal[1], rawNormal[2]);

    if (!(area2 > 0) || !Number.isFinite(area2)) return reject('zero-area positional face');

    const faceIndex = faces.length;
    faces.push(indexedFace);
    faceArea2.push(area2);
    faceNormals.push([rawNormal[0] / area2, rawNormal[1] / area2, rawNormal[2] / area2]);

    for (let edge = 0; edge < 3; edge++) {
      const edgeA = indexedFace[edge];
      const edgeB = indexedFace[(edge + 1) % 3];
      const key = edgeA < edgeB ? `${edgeA}:${edgeB}` : `${edgeB}:${edgeA}`;
      let occurrences = edges.get(key);

      if (!occurrences) {
        occurrences = [];
        edges.set(key, occurrences);
      }
      occurrences.push({ a: edgeA, b: edgeB, face: faceIndex });
    }
  }

  if (points.length < 3 || faces.length === 0) return reject('empty positional surface');

  // Normalize mixed but orientable winding before walking boundary loops. HD
  // attachment cards commonly duplicate a seam with opposite UV winding even
  // though the positional surface itself is orientable.
  const adjacent: Array<Array<{ face: number; oppositeParity: boolean }>> = faces.map(() => []);

  for (const occurrences of edges.values()) {
    if (occurrences.length > 2) return reject(`edge used ${occurrences.length} times`);
    if (occurrences.length !== 2) continue;

    const first = occurrences[0];
    const second = occurrences[1];
    const opposite = first.a === second.b && first.b === second.a;
    const same = first.a === second.a && first.b === second.b;
    if (!opposite && !same) return reject('inconsistent paired edge');

    adjacent[first.face].push({ face: second.face, oppositeParity: same });
    adjacent[second.face].push({ face: first.face, oppositeParity: same });
  }

  const parity = new Int8Array(faces.length);
  parity.fill(-1);

  for (let start = 0; start < faces.length; start++) {
    if (parity[start] !== -1) continue;

    parity[start] = 0;
    const pending = [start];

    while (pending.length > 0) {
      const face = <number>pending.pop();

      for (const neighbor of adjacent[face]) {
        const required = parity[face] ^ Number(neighbor.oppositeParity);

        if (parity[neighbor.face] === -1) {
          parity[neighbor.face] = required;
          pending.push(neighbor.face);
        } else if (parity[neighbor.face] !== required) {
          return reject('non-orientable face winding');
        }
      }
    }
  }

  if (parity.some((flip) => flip === 1)) {
    edges.clear();

    for (let face = 0; face < faces.length; face++) {
      if (parity[face] === 1) {
        const indices = faces[face];
        faces[face] = [indices[0], indices[2], indices[1]];
        faceNormals[face] = [
          -faceNormals[face][0], -faceNormals[face][1], -faceNormals[face][2],
        ];
      }

      for (let edge = 0; edge < 3; edge++) {
        const edgeA = faces[face][edge];
        const edgeB = faces[face][(edge + 1) % 3];
        const key = edgeA < edgeB ? `${edgeA}:${edgeB}` : `${edgeB}:${edgeA}`;
        let occurrences = edges.get(key);

        if (!occurrences) {
          occurrences = [];
          edges.set(key, occurrences);
        }
        occurrences.push({ a: edgeA, b: edgeB, face });
      }
    }
  }

  const boundary: OpenSurfaceEdge[] = [];

  for (const occurrences of edges.values()) {
    if (occurrences.length === 1) {
      boundary.push(occurrences[0]);
    } else if (occurrences.length !== 2
      || occurrences[0].a !== occurrences[1].b
      || occurrences[0].b !== occurrences[1].a) {
      return reject('orientation-normalized edge mismatch');
    }
  }

  const outgoing = new Map<number, number>();

  for (let edge = 0; edge < boundary.length; edge++) {
    if (outgoing.has(boundary[edge].a)) return reject('multiple outgoing boundary edges');
    outgoing.set(boundary[edge].a, edge);
  }

  const visited = new Uint8Array(boundary.length);
  const boundaryLoops: OpenSurfaceEdge[][] = [];

  for (let start = 0; start < boundary.length; start++) {
    if (visited[start]) continue;

    const loop: OpenSurfaceEdge[] = [];
    let edge = start;

    while (!visited[edge]) {
      visited[edge] = 1;
      const occurrence = boundary[edge];
      loop.push(occurrence);
      const next = outgoing.get(occurrence.b);
      if (next === undefined) return reject('open boundary chain');
      edge = next;
    }

    if (edge !== start || loop.length < 3) return reject('invalid boundary loop');
    boundaryLoops.push(loop);
  }

  const center: Vec3 = [0, 0, 0];

  for (const point of points) {
    center[0] += point[0] / points.length;
    center[1] += point[1] / points.length;
    center[2] += point[2] / points.length;
  }

  let centeredSignedVolume6 = 0;
  let surfaceArea2 = 0;
  const areaWeightedNormal: Vec3 = [0, 0, 0];

  for (let face = 0; face < faces.length; face++) {
    const a = subtract(points[faces[face][0]], center);
    const b = subtract(points[faces[face][1]], center);
    const c = subtract(points[faces[face][2]], center);

    centeredSignedVolume6 += dot(a, cross(b, c));
    surfaceArea2 += faceArea2[face];
    areaWeightedNormal[0] += faceNormals[face][0] * faceArea2[face];
    areaWeightedNormal[1] += faceNormals[face][1] * faceArea2[face];
    areaWeightedNormal[2] += faceNormals[face][2] * faceArea2[face];
  }

  const componentSpan = Math.hypot(
    maximum[0] - minimum[0], maximum[1] - minimum[1], maximum[2] - minimum[2],
  );

  if (!(componentSpan > 0) || !(surfaceArea2 > 0)) return reject('empty positional extent');

  return {
    boundaryLoops,
    componentSpan,
    faceArea2,
    faceNormals,
    faces,
    normalCoherence: Math.hypot(
      areaWeightedNormal[0], areaWeightedNormal[1], areaWeightedNormal[2],
    ) / surfaceArea2,
    normalizedCenteredVolume: Math.abs(centeredSignedVolume6) / (surfaceArea2 * componentSpan),
    points,
  };
}

function manifoldFromIndexedSurface(
  module: ManifoldToplevel,
  points: Vec3[],
  faces: Array<[number, number, number]>,
): InstanceType<ManifoldToplevel['Manifold']> | null {
  const vertProperties = new Float32Array(points.length * 3);

  for (let point = 0; point < points.length; point++) {
    vertProperties[point * 3] = points[point][0];
    vertProperties[point * 3 + 1] = points[point][1];
    vertProperties[point * 3 + 2] = points[point][2];
  }
  try {
    const makeManifold = (reverse: boolean) => {
      const triVerts = new Uint32Array(faces.length * 3);

      for (let face = 0; face < faces.length; face++) {
        triVerts[face * 3] = faces[face][0];
        triVerts[face * 3 + 1] = faces[face][reverse ? 2 : 1];
        triVerts[face * 3 + 2] = faces[face][reverse ? 1 : 2];
      }

      const mesh = new module.Mesh({ numProp: 3, triVerts, vertProperties });
      mesh.merge();
      return new module.Manifold(mesh);
    };
    let manifold = makeManifold(false);

    if (manifold.status() === 'NoError'
      && Number.isFinite(manifold.volume()) && manifold.volume() < 0) {
      manifold.delete();
      manifold = makeManifold(true);
    }

    if (manifold.status() === 'NoError'
      && Number.isFinite(manifold.volume()) && manifold.volume() > 0) return manifold;

    manifold.delete();
  } catch (_error) {
    // The caller retains the original component-specific import error.
  }

  return null;
}

function triangulateOpenSurfaceBoundary(
  surface: IndexedOpenSurface,
  loop: OpenSurfaceEdge[],
): Array<[number, number, number]> | null {
  const vertices = loop.map((edge) => edge.a);
  const area: Vec3 = [0, 0, 0];

  for (let index = 0; index < vertices.length; index++) {
    const first = surface.points[vertices[index]];
    const second = surface.points[vertices[(index + 1) % vertices.length]];
    area[0] += first[1] * second[2] - first[2] * second[1];
    area[1] += first[2] * second[0] - first[0] * second[2];
    area[2] += first[0] * second[1] - first[1] * second[0];
  }

  const dominantAxis = Math.abs(area[0]) >= Math.abs(area[1])
    && Math.abs(area[0]) >= Math.abs(area[2])
    ? 0 : (Math.abs(area[1]) >= Math.abs(area[2]) ? 1 : 2);
  const projected = vertices.map((vertex) => {
    const point = surface.points[vertex];
    if (dominantAxis === 0) return <[number, number]>[point[1], point[2]];
    if (dominantAxis === 1) return <[number, number]>[point[0], point[2]];
    return <[number, number]>[point[0], point[1]];
  });
  const cross2d = (a: number, b: number, c: number): number => {
    const first = projected[a];
    const second = projected[b];
    const third = projected[c];
    return (second[0] - first[0]) * (third[1] - first[1])
      - (second[1] - first[1]) * (third[0] - first[0]);
  };
  let signedArea = 0;

  for (let index = 0; index < projected.length; index++) {
    const first = projected[index];
    const second = projected[(index + 1) % projected.length];
    signedArea += first[0] * second[1] - second[0] * first[1];
  }

  if (!Number.isFinite(signedArea) || Math.abs(signedArea) <= 1e-12) return null;

  const orientation = signedArea >= 0 ? 1 : -1;
  const epsilon = Math.max(1e-12, surface.componentSpan * surface.componentSpan * 1e-10);
  const remaining = vertices.map((_, index) => index);
  const triangles: Array<[number, number, number]> = [];
  const pointInside = (point: number, a: number, b: number, c: number): boolean => {
    const first = cross2d(a, b, point) * orientation;
    const second = cross2d(b, c, point) * orientation;
    const third = cross2d(c, a, point) * orientation;
    return first > epsilon && second > epsilon && third > epsilon;
  };

  while (remaining.length > 3) {
    let ear = -1;

    for (let index = 0; index < remaining.length; index++) {
      const previous = remaining[(index + remaining.length - 1) % remaining.length];
      const current = remaining[index];
      const next = remaining[(index + 1) % remaining.length];

      if (cross2d(previous, current, next) * orientation <= epsilon) continue;
      if (remaining.some((candidate) => candidate !== previous && candidate !== current
        && candidate !== next && pointInside(candidate, previous, current, next))) continue;

      // Reverse the boundary polygon winding so every source rim edge is paired
      // by an oppositely directed cap edge.
      triangles.push([vertices[previous], vertices[next], vertices[current]]);
      ear = index;
      break;
    }

    if (ear === -1) return null;
    remaining.splice(ear, 1);
  }

  if (remaining.length !== 3) return null;
  triangles.push([
    vertices[remaining[0]], vertices[remaining[2]], vertices[remaining[1]],
  ]);
  return triangles;
}

/**
 * Fill a strongly volume-like but spatially warped open surface as a union of
 * tetrahedra from its authored faces to an interior seed. Unlike a single cap
 * fan, each tetrahedron is independently valid, so Boolean union can resolve
 * crossing internal partitions while every exterior source triangle remains
 * available as the outer boundary.
 */
function tetrahedralOpenVolumeFill(
  module: ManifoldToplevel,
  surface: IndexedOpenSurface,
  diagnostic?: string[],
): InstanceType<ManifoldToplevel['Manifold']> | null {
  const seed: Vec3 = [0, 0, 0];

  for (const point of surface.points) {
    seed[0] += point[0] / surface.points.length;
    seed[1] += point[1] / surface.points.length;
    seed[2] += point[2] / surface.points.length;
  }

  const parts: Array<InstanceType<ManifoldToplevel['Manifold']>> = [];
  let result: InstanceType<ManifoldToplevel['Manifold']> | null = null;

  try {
    for (let faceIndex = 0; faceIndex < surface.faces.length; faceIndex++) {
      const face = surface.faces[faceIndex];
      const points: Vec3[] = [
        surface.points[face[0]], surface.points[face[1]], surface.points[face[2]], seed,
      ];
      let tetraFaces: Array<[number, number, number]> = [
        [0, 2, 1], [0, 1, 3], [1, 2, 3], [2, 0, 3],
      ];
      const signedVolume6 = dot(
        subtract(points[1], points[0]),
        cross(subtract(points[2], points[0]), subtract(points[3], points[0])),
      );

      if (signedVolume6 < 0) {
        tetraFaces = tetraFaces.map(([a, b, c]) => [a, c, b]);
      }
      const part = manifoldFromIndexedSurface(module, points, tetraFaces);

      if (!part) {
        diagnostic?.push(`tetrahedron ${faceIndex} rejected`);
        return null;
      }
      parts.push(part);
    }

    result = module.Manifold.union(parts);

    if (result.status() === 'NoError'
      && Number.isFinite(result.volume()) && result.volume() > 0) return result;
    diagnostic?.push(`tetrahedral union returned ${result.status()} at volume ${result.volume()}`);
  } catch (error) {
    diagnostic?.push(`tetrahedral union threw ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    for (const part of parts) part.delete();
  }

  if (result) result.delete();
  return null;
}

function capOpenVolumePart(
  module: ManifoldToplevel,
  surface: IndexedOpenSurface,
  minimumRepairThickness: number,
  diagnostic?: string[],
): InstanceType<ManifoldToplevel['Manifold']> | null {
  const points = surface.points.map((point) => <Vec3>[point[0], point[1], point[2]]);
  const faces = surface.faces.map((face) => <[number, number, number]>[face[0], face[1], face[2]]);
  const apexOffset = Math.max(
    1e-5,
    surface.componentSpan * 1e-3,
    minimumRepairThickness * 0.05,
  );

  for (const loop of surface.boundaryLoops) {
    const triangulated = triangulateOpenSurfaceBoundary(surface, loop);

    if (triangulated) {
      faces.push(...triangulated);
      continue;
    }

    const centroid: Vec3 = [0, 0, 0];
    const normalSum: Vec3 = [0, 0, 0];

    for (const edge of loop) {
      const point = surface.points[edge.a];
      centroid[0] += point[0] / loop.length;
      centroid[1] += point[1] / loop.length;
      centroid[2] += point[2] / loop.length;
      normalSum[0] += surface.faceNormals[edge.face][0];
      normalSum[1] += surface.faceNormals[edge.face][1];
      normalSum[2] += surface.faceNormals[edge.face][2];
    }

    const direction = normalized(normalSum) || surface.faceNormals[loop[0].face];
    const apex = offsetPoint(centroid, direction, apexOffset);
    const apexId = points.length;
    points.push(apex);

    // Reverse every source boundary edge so the cap completes one consistently
    // oriented closed volume. The cap is internal to the print and leaves the
    // authored exterior triangles completely untouched.
    for (const edge of loop) faces.push([edge.b, edge.a, apexId]);
  }

  return manifoldFromIndexedSurface(module, points, faces)
    || tetrahedralOpenVolumeFill(module, surface, diagnostic);
}

function shellOpenSheetPart(
  module: ManifoldToplevel,
  surface: IndexedOpenSurface,
  requestedThickness: number,
): InstanceType<ManifoldToplevel['Manifold']> | null {
  const thickness = Number.isFinite(requestedThickness) && requestedThickness > 0
    ? requestedThickness
    : Math.max(surface.componentSpan * 1e-4, 1e-5);
  const halfThickness = thickness * 0.5;
  const normalSums: Vec3[] = surface.points.map(() => [0, 0, 0]);
  const incidentFaces: number[][] = surface.points.map(() => []);

  for (let face = 0; face < surface.faces.length; face++) {
    const weightedNormal = surface.faceNormals[face].map(
      (value) => value * surface.faceArea2[face],
    );

    for (const vertex of surface.faces[face]) {
      normalSums[vertex][0] += weightedNormal[0];
      normalSums[vertex][1] += weightedNormal[1];
      normalSums[vertex][2] += weightedNormal[2];
      incidentFaces[vertex].push(face);
    }
  }

  const points: Vec3[] = [];
  const offsets: number[] = [];

  for (let vertex = 0; vertex < surface.points.length; vertex++) {
    const normal = normalized(normalSums[vertex]);
    if (!normal) return null;

    let minimumProjection = 1;

    for (const face of incidentFaces[vertex]) {
      minimumProjection = Math.min(minimumProjection, dot(normal, surface.faceNormals[face]));
    }

    const offset = minimumProjection >= 0.25
      ? Math.min(halfThickness / minimumProjection, halfThickness / 0.25)
      : halfThickness;
    offsets.push(offset);
    points.push(offsetPoint(surface.points[vertex], normal, offset));
  }

  for (let vertex = 0; vertex < surface.points.length; vertex++) {
    const normal = <Vec3>normalized(normalSums[vertex]);
    points.push(offsetPoint(surface.points[vertex], normal, -offsets[vertex]));
  }

  const backOffset = surface.points.length;
  const faces: Array<[number, number, number]> = [];

  for (const face of surface.faces) {
    faces.push([face[0], face[1], face[2]]);
    faces.push([face[2] + backOffset, face[1] + backOffset, face[0] + backOffset]);
  }
  for (const loop of surface.boundaryLoops) {
    for (const edge of loop) {
      faces.push([edge.a, edge.a + backOffset, edge.b + backOffset]);
      faces.push([edge.a, edge.b + backOffset, edge.b]);
    }
  }

  return manifoldFromIndexedSurface(module, points, faces);
}

function repairOpenSurfacePart(
  module: ManifoldToplevel,
  group: TriangleGroup,
  minimumRepairThickness: number,
  diagnostic?: string[],
): InstanceType<ManifoldToplevel['Manifold']> | null {
  const surface = analyzeIndexedOpenSurface(group, diagnostic);
  if (!surface) {
    diagnostic?.push('positional analysis failed');
    return null;
  }

  if (surface.boundaryLoops.length === 0) {
    const closed = manifoldFromIndexedSurface(module, surface.points, surface.faces);
    if (!closed) diagnostic?.push('orientation-normalized closed import failed');
    return closed;
  }

  const volumeLike = surface.normalizedCenteredVolume >= LATE_VOLUME_FILL_RATIO
    && surface.normalCoherence <= LATE_VOLUME_MAXIMUM_NORMAL_COHERENCE;

  const repaired = volumeLike
    ? capOpenVolumePart(module, surface, minimumRepairThickness, diagnostic)
    : shellOpenSheetPart(module, surface, minimumRepairThickness);

  if (!repaired) {
    diagnostic?.push(
      `${volumeLike ? 'volume cap' : 'sheet shell'} failed (loops ${surface.boundaryLoops.length}, coherence ${surface.normalCoherence.toFixed(4)}, fill ${surface.normalizedCenteredVolume.toFixed(4)})`,
    );
  }
  return repaired;
}

let manifoldModulePromise: Promise<ManifoldToplevel> | null = null;

function manifoldModule(): Promise<ManifoldToplevel> {
  if (!manifoldModulePromise) {
    manifoldModulePromise = createManifoldModule({ locateFile: () => manifoldWasmUrl })
      .then((module) => {
        module.setup();
        return module;
      });
  }

  return manifoldModulePromise;
}

function positionKey(properties: Float32Array, vertex: number): string {
  const offset = vertex * 3;
  return `${properties[offset]},${properties[offset + 1]},${properties[offset + 2]}`;
}

/**
 * A skipped zero-area cap can leave a three-edge boundary whose vertices are
 * exactly collinear. No non-degenerate triangle can fill that loop. Collapse
 * its redundant middle point onto an endpoint so the two remaining boundary
 * edges pair topologically. This is only used as a retry after strict manifold
 * import fails.
 */
function collapseCollinearBoundaryLoops(
  vertProperties: Float32Array,
  triVerts: Uint32Array,
): number {
  interface PositionNode { vertices: number[]; }

  const nodesByKey = new Map<string, number>();
  const nodes: PositionNode[] = [];

  for (let vertex = 0; vertex < vertProperties.length / 3; vertex++) {
    const key = positionKey(vertProperties, vertex);
    let node = nodesByKey.get(key);

    if (node === undefined) {
      node = nodes.length;
      nodesByKey.set(key, node);
      nodes.push({ vertices: [] });
    }
    nodes[node].vertices.push(vertex);
  }

  const edges = new Map<string, Array<[number, number]>>();

  for (let triangle = 0; triangle + 2 < triVerts.length; triangle += 3) {
    const face = [
      nodesByKey.get(positionKey(vertProperties, triVerts[triangle])),
      nodesByKey.get(positionKey(vertProperties, triVerts[triangle + 1])),
      nodesByKey.get(positionKey(vertProperties, triVerts[triangle + 2])),
    ];

    if (face.some((node) => node === undefined)) continue;

    for (let edge = 0; edge < 3; edge++) {
      const a = <number>face[edge];
      const b = <number>face[(edge + 1) % 3];

      if (a === b) continue;

      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      let occurrences = edges.get(key);

      if (!occurrences) {
        occurrences = [];
        edges.set(key, occurrences);
      }
      occurrences.push([a, b]);
    }
  }

  const adjacency = new Map<number, number[]>();

  for (const occurrences of edges.values()) {
    if (occurrences.length !== 1) continue;

    const [a, b] = occurrences[0];
    const aEdges = adjacency.get(a) || [];
    const bEdges = adjacency.get(b) || [];

    aEdges.push(b);
    bEdges.push(a);
    adjacency.set(a, aEdges);
    adjacency.set(b, bEdges);
  }

  const visited = new Set<number>();
  let collapsed = 0;

  for (const start of adjacency.keys()) {
    if (visited.has(start) || adjacency.get(start)!.length !== 2) continue;

    const loop: number[] = [];
    let current = start;
    let previous = -1;

    while (!visited.has(current)) {
      visited.add(current);
      loop.push(current);

      const options = adjacency.get(current);
      if (!options || options.length !== 2) break;

      const next = options[0] === previous ? options[1] : options[0];
      previous = current;
      current = next;
    }

    if (current !== start || loop.length !== 3) continue;

    const points = loop.map((node) => {
      const vertex = nodes[node].vertices[0];
      const offset = vertex * 3;
      return [vertProperties[offset], vertProperties[offset + 1], vertProperties[offset + 2]];
    });
    const edgeLengths = [
      Math.hypot(points[0][0] - points[1][0], points[0][1] - points[1][1], points[0][2] - points[1][2]),
      Math.hypot(points[1][0] - points[2][0], points[1][1] - points[2][1], points[1][2] - points[2][2]),
      Math.hypot(points[2][0] - points[0][0], points[2][1] - points[0][1], points[2][2] - points[0][2]),
    ];
    const longest = edgeLengths.indexOf(Math.max(...edgeLengths));
    const endpoints = longest === 0 ? [0, 1] : (longest === 1 ? [1, 2] : [2, 0]);
    const middle = <number>[0, 1, 2].find((index) => !endpoints.includes(index));
    const a = points[endpoints[0]];
    const b = points[endpoints[1]];
    const point = points[middle];
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ap = [point[0] - a[0], point[1] - a[1], point[2] - a[2]];
    const cross = [
      ab[1] * ap[2] - ab[2] * ap[1],
      ab[2] * ap[0] - ab[0] * ap[2],
      ab[0] * ap[1] - ab[1] * ap[0],
    ];
    const lineScale = Math.max(
      1e-12,
      edgeLengths[longest]
        * Math.max(edgeLengths[(longest + 1) % 3], edgeLengths[(longest + 2) % 3]),
    );

    if (Math.hypot(cross[0], cross[1], cross[2]) > lineScale * 1e-5) continue;

    const target = points[endpoints[0]];

    for (const vertex of nodes[loop[middle]].vertices) {
      const offset = vertex * 3;
      vertProperties[offset] = target[0];
      vertProperties[offset + 1] = target[1];
      vertProperties[offset + 2] = target[2];
    }
    collapsed += 1;
  }

  return collapsed;
}

/**
 * Remove isolated zero-volume fins from an otherwise closed positional mesh.
 * A fin triangle has two edges used only by itself and a third edge used by
 * exactly three faces. Removing that one triangle changes the shared edge back
 * to the required two uses and removes both exposed edges at the same time.
 *
 * This deliberately does not touch general branched/nonmanifold geometry: the
 * exact 2/1/1 edge-use signature is required, and strict Manifold import still
 * validates the complete result before it is accepted.
 */
function withoutDanglingFinTriangles(group: TriangleGroup): TriangleGroup | null {
  interface FaceEdge { key: string; }

  const faceEdges: FaceEdge[][] = [];
  const edgeUses = new Map<string, number>();

  for (let triangle = 0; triangle < group.triangleCount; triangle++) {
    const keys = [0, 1, 2].map((corner) => {
      const offset = triangle * 9 + corner * 3;
      return `${group.vertProperties[offset]},${group.vertProperties[offset + 1]},${group.vertProperties[offset + 2]}`;
    });
    const edges: FaceEdge[] = [];

    for (let edge = 0; edge < 3; edge++) {
      const a = keys[edge];
      const b = keys[(edge + 1) % 3];
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      edges.push({ key });
      edgeUses.set(key, (edgeUses.get(key) || 0) + 1);
    }

    faceEdges.push(edges);
  }

  const removed = new Set<number>();

  for (let face = 0; face < faceEdges.length; face++) {
    const uses = faceEdges[face].map((edge) => edgeUses.get(edge.key) || 0);
    const boundaryEdges = uses.filter((count) => count === 1).length;
    const tripleEdges = uses.filter((count) => count === 3).length;

    if (boundaryEdges === 2 && tripleEdges === 1) removed.add(face);
  }

  if (removed.size === 0 || removed.size >= group.triangleCount) return null;

  const triangleCount = group.triangleCount - removed.size;
  const vertProperties = new Float32Array(triangleCount * 9);
  const triVerts = new Uint32Array(triangleCount * 3);
  let outputTriangle = 0;

  for (let triangle = 0; triangle < group.triangleCount; triangle++) {
    if (removed.has(triangle)) continue;

    vertProperties.set(
      group.vertProperties.subarray(triangle * 9, triangle * 9 + 9),
      outputTriangle * 9,
    );
    triVerts[outputTriangle * 3] = outputTriangle * 3;
    triVerts[outputTriangle * 3 + 1] = outputTriangle * 3 + 1;
    triVerts[outputTriangle * 3 + 2] = outputTriangle * 3 + 2;
    outputTriangle += 1;
  }

  return { cursor: triangleCount, triangleCount, triVerts, vertProperties };
}

function withoutBranchedFinStrip(group: TriangleGroup): TriangleGroup | null {
  interface EdgeUse {
    a: string;
    b: string;
    face: number;
    normal: Vec3;
  }

  const edgeUses = new Map<string, EdgeUse[]>();

  for (let face = 0; face < group.triangleCount; face++) {
    const keys: string[] = [];
    const points: Vec3[] = [];

    for (let corner = 0; corner < 3; corner++) {
      const offset = face * 9 + corner * 3;
      const point: Vec3 = [
        group.vertProperties[offset],
        group.vertProperties[offset + 1],
        group.vertProperties[offset + 2],
      ];
      if (!point.every(Number.isFinite)) return null;
      points.push(point);
      keys.push(`${point[0]},${point[1]},${point[2]}`);
    }

    const normal = normalized(cross(subtract(points[1], points[0]), subtract(points[2], points[0])));
    if (!normal) return null;

    for (let edge = 0; edge < 3; edge++) {
      const a = keys[edge];
      const b = keys[(edge + 1) % 3];
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      let uses = edgeUses.get(key);

      if (!uses) {
        uses = [];
        edgeUses.set(key, uses);
      }
      uses.push({ a, b, face, normal });
    }
  }

  const removed = new Set<number>();
  let branchedEdges = 0;

  for (const uses of edgeUses.values()) {
    if (uses.length > 3) return null;
    if (uses.length !== 3) continue;
    branchedEdges += 1;

    const forward = uses.filter((use) => use.a < use.b);
    const reverse = uses.filter((use) => use.a > use.b);
    if (!((forward.length === 1 && reverse.length === 2)
      || (forward.length === 2 && reverse.length === 1))) return null;

    const singleton = forward.length === 1 ? forward[0] : reverse[0];
    const alternatives = forward.length === 2 ? forward : reverse;
    const continuities = alternatives.map((use) => dot(singleton.normal, use.normal));
    const difference = Math.abs(continuities[0] - continuities[1]);

    // An ambiguous three-way corner may be intentional geometry. Restrict
    // this repair to a visibly smoother authored shell pair.
    if (!(difference >= 0.02)) return null;
    removed.add(alternatives[continuities[0] < continuities[1] ? 0 : 1].face);
  }

  if (branchedEdges === 0 || removed.size === 0
    || removed.size > MAX_BRANCHED_FIN_STRIP_TRIANGLES
    || removed.size > Math.max(1, group.triangleCount * 0.01)) return null;

  const triangleCount = group.triangleCount - removed.size;
  const vertProperties = new Float32Array(triangleCount * 9);
  const triVerts = new Uint32Array(triangleCount * 3);
  let outputTriangle = 0;

  for (let triangle = 0; triangle < group.triangleCount; triangle++) {
    if (removed.has(triangle)) continue;
    vertProperties.set(
      group.vertProperties.subarray(triangle * 9, triangle * 9 + 9),
      outputTriangle * 9,
    );
    triVerts[outputTriangle * 3] = outputTriangle * 3;
    triVerts[outputTriangle * 3 + 1] = outputTriangle * 3 + 1;
    triVerts[outputTriangle * 3 + 2] = outputTriangle * 3 + 2;
    outputTriangle += 1;
  }

  return { cursor: triangleCount, triangleCount, triVerts, vertProperties };
}

/**
 * Separate otherwise valid boundary loops that meet at one positional vertex.
 * Alpha contours can produce a figure-eight contact where every edge is used
 * correctly but the shared boundary vertex has degree four. Move only the
 * smaller local fan an imperceptible Float32-safe distance toward its own
 * boundary lobe, turning the point contact into two ordinary degree-two loops
 * that can be capped or shelled independently.
 */
function separatePinchedBoundaryContacts(
  group: TriangleGroup,
  minimumRepairThickness: number,
): TriangleGroup | null {
  interface ContactEdge {
    a: string;
    b: string;
    faces: number[];
  }

  const facePoints: string[][] = [];
  const points = new Map<string, Vec3>();
  const edges = new Map<string, ContactEdge>();
  const incidentFaces = new Map<string, Set<number>>();
  const minimum: Vec3 = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const maximum: Vec3 = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

  for (let face = 0; face < group.triangleCount; face++) {
    const keys: string[] = [];

    for (let corner = 0; corner < 3; corner++) {
      const offset = face * 9 + corner * 3;
      const point: Vec3 = [
        group.vertProperties[offset],
        group.vertProperties[offset + 1],
        group.vertProperties[offset + 2],
      ];
      if (!point.every(Number.isFinite)) return null;
      const key = `${point[0]},${point[1]},${point[2]}`;
      keys.push(key);
      points.set(key, point);

      let faces = incidentFaces.get(key);
      if (!faces) {
        faces = new Set<number>();
        incidentFaces.set(key, faces);
      }
      faces.add(face);

      for (let axis = 0; axis < 3; axis++) {
        minimum[axis] = Math.min(minimum[axis], point[axis]);
        maximum[axis] = Math.max(maximum[axis], point[axis]);
      }
    }
    facePoints.push(keys);

    for (let edge = 0; edge < 3; edge++) {
      const a = keys[edge];
      const b = keys[(edge + 1) % 3];
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      let record = edges.get(key);
      if (!record) {
        record = { a, b, faces: [] };
        edges.set(key, record);
      }
      record.faces.push(face);
    }
  }

  const boundaryDegree = new Map<string, number>();

  for (const edge of edges.values()) {
    if (edge.faces.length !== 1) continue;
    boundaryDegree.set(edge.a, (boundaryDegree.get(edge.a) || 0) + 1);
    boundaryDegree.set(edge.b, (boundaryDegree.get(edge.b) || 0) + 1);
  }

  const contacts = Array.from(boundaryDegree).filter(([, degree]) => degree > 2);
  if (contacts.length === 0) return null;

  const span = Math.hypot(
    maximum[0] - minimum[0], maximum[1] - minimum[1], maximum[2] - minimum[2],
  );
  if (!(span > 0)) return null;

  const output = group.vertProperties.slice();
  let separated = 0;

  for (const [contact, degree] of contacts) {
    if (degree % 2 !== 0 || degree > 8) return null;
    const localFaces = Array.from(incidentFaces.get(contact) || []);
    if (localFaces.length < 2) return null;
    const localParent = new Map(localFaces.map((face) => [face, face]));
    const find = (value: number): number => {
      let root = value;
      while (localParent.get(root) !== root) root = <number>localParent.get(root);
      while (localParent.get(value) !== value) {
        const next = <number>localParent.get(value);
        localParent.set(value, root);
        value = next;
      }
      return root;
    };
    const join = (a: number, b: number): void => {
      const rootA = find(a);
      const rootB = find(b);
      if (rootA !== rootB) localParent.set(rootB, rootA);
    };

    for (const edge of edges.values()) {
      if (edge.faces.length !== 2 || (edge.a !== contact && edge.b !== contact)) continue;
      if (localParent.has(edge.faces[0]) && localParent.has(edge.faces[1])) {
        join(edge.faces[0], edge.faces[1]);
      }
    }

    const fans = new Map<number, number[]>();
    for (const face of localFaces) {
      const root = find(face);
      let faces = fans.get(root);
      if (!faces) {
        faces = [];
        fans.set(root, faces);
      }
      faces.push(face);
    }
    if (fans.size !== degree / 2) return null;

    const orderedFans = Array.from(fans.values()).sort((a, b) => b.length - a.length);
    const contactPoint = <Vec3>points.get(contact);

    for (let fanIndex = 1; fanIndex < orderedFans.length; fanIndex++) {
      const fan = orderedFans[fanIndex];
      const fanSet = new Set(fan);
      const neighbors: Vec3[] = [];

      for (const edge of edges.values()) {
        if (edge.faces.length !== 1 || !fanSet.has(edge.faces[0])) continue;
        if (edge.a === contact) neighbors.push(<Vec3>points.get(edge.b));
        else if (edge.b === contact) neighbors.push(<Vec3>points.get(edge.a));
      }
      if (neighbors.length !== 2) return null;

      const center: Vec3 = [0, 0, 0];
      for (const neighbor of neighbors) {
        center[0] += neighbor[0] / neighbors.length;
        center[1] += neighbor[1] / neighbors.length;
        center[2] += neighbor[2] / neighbors.length;
      }
      const direction = normalized(subtract(center, contactPoint));
      if (!direction) return null;
      let distance = Math.max(span * 1e-6, minimumRepairThickness * 1e-4, 1e-6);
      let moved: Vec3 = contactPoint;

      // Ensure the separation survives assignment to the Float32 STL domain.
      for (let attempt = 0; attempt < 8; attempt++) {
        const candidate = offsetPoint(contactPoint, direction, distance);
        moved = [
          Math.fround(candidate[0]), Math.fround(candidate[1]), Math.fround(candidate[2]),
        ];
        if (moved.some((value, axis) => value !== contactPoint[axis])) break;
        distance *= 2;
      }
      if (moved.every((value, axis) => value === contactPoint[axis])) return null;

      for (const face of fan) {
        for (let corner = 0; corner < 3; corner++) {
          if (facePoints[face][corner] !== contact) continue;
          const offset = face * 9 + corner * 3;
          output[offset] = moved[0];
          output[offset + 1] = moved[1];
          output[offset + 2] = moved[2];
        }
      }
      separated += 1;
    }
  }

  if (separated === 0) return null;
  return {
    cursor: group.cursor,
    triangleCount: group.triangleCount,
    triVerts: group.triVerts.slice(),
    vertProperties: output,
  };
}

/**
 * Separate positional surface patches that touch along a branched edge. The
 * ordinary two-use edges define each real patch; a three-use attachment seam
 * then becomes an independent boundary on both patches, allowing each one to
 * be capped or shelled before Boolean union.
 */
function splitBranchedTriangleGroups(group: TriangleGroup): TriangleGroup[] | null {
  const edgeFaces = new Map<string, number[]>();

  for (let triangle = 0; triangle < group.triangleCount; triangle++) {
    const keys = [0, 1, 2].map((corner) => {
      const offset = triangle * 9 + corner * 3;
      return `${group.vertProperties[offset]},${group.vertProperties[offset + 1]},${group.vertProperties[offset + 2]}`;
    });

    for (let edge = 0; edge < 3; edge++) {
      const a = keys[edge];
      const b = keys[(edge + 1) % 3];
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      let faces = edgeFaces.get(key);

      if (!faces) {
        faces = [];
        edgeFaces.set(key, faces);
      }
      faces.push(triangle);
    }
  }

  const parent = new Int32Array(group.triangleCount);
  const rank = new Uint8Array(group.triangleCount);
  for (let face = 0; face < parent.length; face++) parent[face] = face;
  const find = (value: number): number => {
    let root = value;
    while (parent[root] !== root) root = parent[root];
    while (parent[value] !== value) {
      const next = parent[value];
      parent[value] = root;
      value = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    let rootA = find(a);
    let rootB = find(b);
    if (rootA === rootB) return;
    if (rank[rootA] < rank[rootB]) [rootA, rootB] = [rootB, rootA];
    parent[rootB] = rootA;
    if (rank[rootA] === rank[rootB]) rank[rootA] += 1;
  };

  let branched = false;

  for (const faces of edgeFaces.values()) {
    if (faces.length === 2) union(faces[0], faces[1]);
    else if (faces.length > 2) branched = true;
  }

  if (!branched) return null;

  // Every branch must actually separate positional patches. If three uses
  // remain inside one ordinary patch, this is a different defect and is left
  // for a stricter fallback rather than being guessed apart.
  for (const faces of edgeFaces.values()) {
    if (faces.length <= 2) continue;

    const usesByRoot = new Map<number, number>();
    for (const face of faces) {
      const root = find(face);
      usesByRoot.set(root, (usesByRoot.get(root) || 0) + 1);
    }
    if (usesByRoot.size <= 1 || Array.from(usesByRoot.values()).some((uses) => uses > 2)) {
      return null;
    }
  }

  const facesByRoot = new Map<number, number[]>();

  for (let face = 0; face < group.triangleCount; face++) {
    const root = find(face);
    let faces = facesByRoot.get(root);
    if (!faces) {
      faces = [];
      facesByRoot.set(root, faces);
    }
    faces.push(face);
  }

  if (facesByRoot.size <= 1) return null;

  return Array.from(facesByRoot.values(), (sourceFaces) => {
    const triangleCount = sourceFaces.length;
    const vertProperties = new Float32Array(triangleCount * 9);
    const triVerts = new Uint32Array(triangleCount * 3);

    for (let triangle = 0; triangle < triangleCount; triangle++) {
      vertProperties.set(
        group.vertProperties.subarray(sourceFaces[triangle] * 9, sourceFaces[triangle] * 9 + 9),
        triangle * 9,
      );
      triVerts[triangle * 3] = triangle * 3;
      triVerts[triangle * 3 + 1] = triangle * 3 + 1;
      triVerts[triangle * 3 + 2] = triangle * 3 + 2;
    }

    return { cursor: triangleCount, triangleCount, triVerts, vertProperties };
  });
}

function triangleGroups(buffer: ArrayBuffer): Map<number, TriangleGroup> {
  if (buffer.byteLength < STL_HEADER_BYTES + STL_COUNT_BYTES) {
    throw new Error('STL solid union received a truncated header');
  }

  const view = new DataView(buffer);
  const triangleCount = view.getUint32(STL_HEADER_BYTES, true);
  const expectedBytes = STL_HEADER_BYTES + STL_COUNT_BYTES + triangleCount * STL_TRIANGLE_BYTES;

  if (buffer.byteLength < expectedBytes) {
    throw new Error('STL solid union received truncated triangle data');
  }

  const counts = new Map<number, number>();

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const offset = STL_HEADER_BYTES + STL_COUNT_BYTES + triangle * STL_TRIANGLE_BYTES;
    const component = view.getUint16(offset + STL_ATTRIBUTE_OFFSET, true);
    counts.set(component, (counts.get(component) || 0) + 1);
  }

  const groups = new Map<number, TriangleGroup>();

  for (const [component, count] of counts) {
    groups.set(component, {
      cursor: 0,
      triangleCount: count,
      triVerts: new Uint32Array(count * 3),
      vertProperties: new Float32Array(count * 9),
    });
  }

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const offset = STL_HEADER_BYTES + STL_COUNT_BYTES + triangle * STL_TRIANGLE_BYTES;
    const component = view.getUint16(offset + STL_ATTRIBUTE_OFFSET, true);
    const group = groups.get(component)!;
    const groupTriangle = group.cursor++;

    for (let value = 0; value < 9; value++) {
      group.vertProperties[groupTriangle * 9 + value] = view.getFloat32(
        offset + STL_VERTEX_OFFSET + value * 4,
        true,
      );
    }

    group.triVerts[groupTriangle * 3] = groupTriangle * 3;
    group.triVerts[groupTriangle * 3 + 1] = groupTriangle * 3 + 1;
    group.triVerts[groupTriangle * 3 + 2] = groupTriangle * 3 + 2;
  }

  return groups;
}

/** Build a printable convex solid only for an already-isolated micro patch. */
function convexMicroRepairPart(
  module: ManifoldToplevel,
  group: TriangleGroup,
  minimumRepairThickness: number,
): InstanceType<ManifoldToplevel['Manifold']> | null {
  if (group.triangleCount > MAX_CONVEX_REPAIR_TRIANGLES) return null;

  const pointsByPosition = new Map<string, Vec3>();

  for (let vertex = 0; vertex < group.vertProperties.length / 3; vertex++) {
    const offset = vertex * 3;
    const point: Vec3 = [
      group.vertProperties[offset],
      group.vertProperties[offset + 1],
      group.vertProperties[offset + 2],
    ];

    if (!point.every(Number.isFinite)) return null;
    pointsByPosition.set(`${point[0]},${point[1]},${point[2]}`, point);
  }

  if (pointsByPosition.size === 0) return null;
  const points = Array.from(pointsByPosition.values());
  const candidates = [points, expandedMicroHullPoints(points, minimumRepairThickness)];

  for (const candidate of candidates) {
    if (candidate.length < 4) continue;
    let hull: InstanceType<ManifoldToplevel['Manifold']> | null = null;

    try {
      hull = module.Manifold.hull(candidate);

      if (hull.status() === 'NoError'
        && Number.isFinite(hull.volume()) && hull.volume() > 0) return hull;
    } catch (_hullError) {
      // Try the dimension-restoring candidate or retain the strict error.
    }

    if (hull) hull.delete();
  }

  return null;
}

function importSolidPart(
  module: ManifoldToplevel,
  component: number,
  group: TriangleGroup,
  minimumRepairThickness: number,
): ImportedSolidPart {
  const makePart = (source = group) => {
    const mesh = new module.Mesh({
      numProp: 3,
      triVerts: source.triVerts,
      vertProperties: source.vertProperties,
    });

    mesh.merge();
    return new module.Manifold(mesh);
  };

  try {
    return { manifold: makePart(), repaired: false };
  } catch (firstError) {
    let branchRepairDetail = '';
    let branchedFinRepairDetail = '';
    let lateRepairDetail = '';
    let pinchRepairDetail = '';
    const withoutFins = withoutDanglingFinTriangles(group);

    if (withoutFins) {
      try {
        return { manifold: makePart(withoutFins), repaired: true };
      } catch (_finRetryError) {
        // Continue with non-destructive open-surface and micro repairs below.
      }
    }

    const withoutBranchedFin = withoutBranchedFinStrip(group);

    if (withoutBranchedFin) {
      try {
        return { manifold: makePart(withoutBranchedFin), repaired: true };
      } catch (_strictStripRetryError) {
        const stripDetail: string[] = [];
        const repaired = repairOpenSurfacePart(
          module, withoutBranchedFin, minimumRepairThickness, stripDetail,
        );
        if (repaired) return { manifold: repaired, repaired: true };

        const withoutStripPinch = separatePinchedBoundaryContacts(
          withoutBranchedFin, minimumRepairThickness,
        );

        if (withoutStripPinch) {
          const separatedDetail: string[] = [];
          const separated = repairOpenSurfacePart(
            module, withoutStripPinch, minimumRepairThickness, separatedDetail,
          );
          if (separated) return { manifold: separated, repaired: true };
          stripDetail.push(`pinch-separated ${separatedDetail.join('; ')}`);
        } else {
          stripDetail.push('pinch separation failed');
        }
        branchedFinRepairDetail = stripDetail.join('; ');
      }
    }

    const branches = splitBranchedTriangleGroups(group);

    if (branches) {
      const branchParts: Array<InstanceType<ManifoldToplevel['Manifold']>> = [];
      let joined: InstanceType<ManifoldToplevel['Manifold']> | null = null;

      try {
        for (let branchIndex = 0; branchIndex < branches.length; branchIndex++) {
          const branch = branches[branchIndex];
          let part: InstanceType<ManifoldToplevel['Manifold']> | null = null;
          let strictBranchDetail = '';
          const positionalDetail: string[] = [];

          try {
            part = makePart(branch);
          } catch (strictBranchError) {
            strictBranchDetail = strictBranchError instanceof Error
              ? strictBranchError.message : String(strictBranchError);
            part = repairOpenSurfacePart(module, branch, minimumRepairThickness, positionalDetail);

            if (!part) {
              const withoutBranchPinches = separatePinchedBoundaryContacts(
                branch, minimumRepairThickness,
              );

              if (withoutBranchPinches) {
                positionalDetail.length = 0;
                part = repairOpenSurfacePart(
                  module, withoutBranchPinches, minimumRepairThickness, positionalDetail,
                );
              }
            }

            if (!part) {
              part = convexMicroRepairPart(module, branch, minimumRepairThickness);
            }
          }

          if (!part) {
            throw new Error(
              `patch ${branchIndex} (${branch.triangleCount} triangles) failed positional repair after ${strictBranchDetail}: ${positionalDetail.join('; ')}`,
            );
          }
          branchParts.push(part);
        }

        joined = module.Manifold.union(branchParts);

        if (joined.status() === 'NoError'
          && Number.isFinite(joined.volume()) && joined.volume() > 0) {
          return { manifold: joined, repaired: true };
        }
      } catch (branchRepairError) {
        branchRepairDetail = branchRepairError instanceof Error
          ? branchRepairError.message : String(branchRepairError);
        // Continue with the conservative component-specific error below.
      } finally {
        for (const part of branchParts) part.delete();
      }

      if (joined) joined.delete();
    }

    const withoutPinches = separatePinchedBoundaryContacts(group, minimumRepairThickness);

    if (withoutPinches) {
      const positionalDetail: string[] = [];
      const repaired = repairOpenSurfacePart(
        module, withoutPinches, minimumRepairThickness, positionalDetail,
      );

      if (repaired) return { manifold: repaired, repaired: true };
      pinchRepairDetail = positionalDetail.join('; ');
    }

    const collapsedProperties = group.vertProperties.slice();
    const collapsed = collapseCollinearBoundaryLoops(collapsedProperties, group.triVerts);

    if (collapsed > 0) {
      const collapsedGroup: TriangleGroup = {
        cursor: group.cursor,
        triangleCount: group.triangleCount,
        triVerts: group.triVerts,
        vertProperties: collapsedProperties,
      };

      try {
        return { manifold: makePart(collapsedGroup), repaired: true };
      } catch (_retryError) {
        // The more useful message below includes the failing component.
      }
    }

    // Boundary-loop collapse deliberately snaps a redundant vertex, so it is
    // attempted on a copy. If it fails, all later repair paths must continue
    // from the untouched geometry. Real Shadow Hunter cutouts exercise this.

    // A detailed open component can be topologically clean at the Float32 STL
    // positions even when UV-seam weld metadata made the earlier print-prep
    // pass reject it. Repair large components from those final positions: cap
    // body-like surfaces into filled volumes and thicken only genuine sheets.
    // This retains every authored exterior triangle and avoids the destructive
    // convex-hull fallback that is intentionally limited to micro-fragments.
    if (group.triangleCount > MAX_CONVEX_REPAIR_TRIANGLES) {
      const positionalDetail: string[] = [];
      const repaired = repairOpenSurfacePart(
        module, group, minimumRepairThickness, positionalDetail,
      );
      if (repaired) return { manifold: repaired, repaired: true };
      lateRepairDetail = positionalDetail.join('; ');
    }

    const microRepair = convexMicroRepairPart(module, group, minimumRepairThickness);
    if (microRepair) return { manifold: microRepair, repaired: true };

    const detail = firstError instanceof Error ? firstError.message : String(firstError);
    const repairDetail = [
      branchRepairDetail, branchedFinRepairDetail, pinchRepairDetail, lateRepairDetail,
    ]
      .filter((detail) => detail.length > 0)
      .map((detail) => `; ${detail}`)
      .join('');
    throw new Error(`solid union rejected component ${component} (${group.triangleCount} triangles): ${detail}${repairDetail}`);
  }
}

function closedGroupEffectiveThickness(group: TriangleGroup): number {
  let area = 0;
  let volume6 = 0;

  for (let triangle = 0; triangle < group.triangleCount; triangle++) {
    const offset = triangle * 9;
    const a: Vec3 = [
      group.vertProperties[offset],
      group.vertProperties[offset + 1],
      group.vertProperties[offset + 2],
    ];
    const b: Vec3 = [
      group.vertProperties[offset + 3],
      group.vertProperties[offset + 4],
      group.vertProperties[offset + 5],
    ];
    const c: Vec3 = [
      group.vertProperties[offset + 6],
      group.vertProperties[offset + 7],
      group.vertProperties[offset + 8],
    ];
    const normal = cross(subtract(b, a), subtract(c, a));

    area += Math.hypot(normal[0], normal[1], normal[2]) * 0.5;
    volume6 += dot(a, cross(b, c));
  }

  return area > 0 ? 2 * Math.abs(volume6 / 6) / area : Number.POSITIVE_INFINITY;
}

/** Outset only a severely paper-thin structural attachment to its wall target. */
function reinforcePaperThinSolidPart(
  module: ManifoldToplevel,
  imported: ImportedSolidPart,
  group: TriangleGroup,
  minimumThickness: number,
): ImportedSolidPart {
  const effectiveThickness = closedGroupEffectiveThickness(group);

  // This metric is exact for a broad closed sheet, but underestimates round
  // rods. Require both extreme thinness and real two-dimensional coverage so
  // a curved necklace or chain cannot masquerade as a plume card and have its
  // normal-map relief inflated over the entire accessory.
  if (!(effectiveThickness < minimumThickness * 0.25)
    || !isStlBroadSheetAttachmentGroup(group, minimumThickness)) return imported;

  const source = imported.manifold.getMesh();
  const vertexCount = Math.floor(source.vertProperties.length / source.numProp);
  const normals = new Float64Array(vertexCount * 3);

  for (let triangle = 0; triangle < source.triVerts.length / 3; triangle++) {
    const triangleOffset = triangle * 3;
    const indices = [
      source.triVerts[triangleOffset],
      source.triVerts[triangleOffset + 1],
      source.triVerts[triangleOffset + 2],
    ];
    const points = indices.map((vertex): Vec3 => {
      const offset = vertex * source.numProp;
      return [
        source.vertProperties[offset],
        source.vertProperties[offset + 1],
        source.vertProperties[offset + 2],
      ];
    });
    const faceNormal = cross(subtract(points[1], points[0]), subtract(points[2], points[0]));

    for (const vertex of indices) {
      normals[vertex * 3] += faceNormal[0];
      normals[vertex * 3 + 1] += faceNormal[1];
      normals[vertex * 3 + 2] += faceNormal[2];
    }
  }

  const requestedOffset = (minimumThickness - effectiveThickness) * 0.5;

  for (const scale of [1, 0.75, 0.5, 0.25]) {
    const properties = source.vertProperties.slice();

    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const normal = normalized([
        normals[vertex * 3], normals[vertex * 3 + 1], normals[vertex * 3 + 2],
      ]);

      if (!normal) continue;
      const offset = vertex * source.numProp;
      const distance = requestedOffset * scale;

      properties[offset] += normal[0] * distance;
      properties[offset + 1] += normal[1] * distance;
      properties[offset + 2] += normal[2] * distance;
    }

    let reinforced: SolidManifold | null = null;

    try {
      const mesh = new module.Mesh({
        numProp: source.numProp,
        triVerts: source.triVerts,
        vertProperties: properties,
      });

      mesh.merge();
      reinforced = new module.Manifold(mesh);

      if (reinforced.status() === 'NoError'
        && Number.isFinite(reinforced.volume())
        && reinforced.volume() > imported.manifold.volume()) {
        imported.manifold.delete();
        return { manifold: reinforced, repaired: true };
      }
    } catch (_reinforcementError) {
      // Try a smaller conservative offset below.
    }

    if (reinforced) reinforced.delete();
  }

  return imported;
}

function connectedMeshAnalysis(
  mesh: SolidMesh,
  includeAttachmentGroups: boolean,
): ConnectedMeshAnalysis {
  const triangleCount = Math.floor(mesh.triVerts.length / 3);
  const vertexCount = Math.floor(mesh.vertProperties.length / mesh.numProp);
  const parent = new Int32Array(vertexCount);
  const ranks = new Uint8Array(vertexCount);

  for (let vertex = 0; vertex < vertexCount; vertex++) parent[vertex] = vertex;

  const find = (value: number): number => {
    let root = value;

    while (parent[root] !== root) root = parent[root];
    while (parent[value] !== value) {
      const next = parent[value];
      parent[value] = root;
      value = next;
    }
    return root;
  };
  const join = (first: number, second: number): void => {
    let firstRoot = find(first);
    let secondRoot = find(second);

    if (firstRoot === secondRoot) return;
    if (ranks[firstRoot] < ranks[secondRoot]) {
      [firstRoot, secondRoot] = [secondRoot, firstRoot];
    }
    parent[secondRoot] = firstRoot;
    if (ranks[firstRoot] === ranks[secondRoot]) ranks[firstRoot] += 1;
  };

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const offset = triangle * 3;
    const first = mesh.triVerts[offset];

    join(first, mesh.triVerts[offset + 1]);
    join(first, mesh.triVerts[offset + 2]);
  }

  const triangleCounts = new Map<number, number>();

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const root = find(mesh.triVerts[triangle * 3]);
    triangleCounts.set(root, (triangleCounts.get(root) || 0) + 1);
  }

  const ordered = Array.from(triangleCounts, ([root, count]) => ({ count, root }))
    .sort((first, second) => second.count - first.count);

  if (ordered.length === 0) {
    return { componentCount: 0, groups: [], primaryTriangles: new Uint32Array(0) };
  }

  const primaryRoot = ordered[0].root;
  const primaryTriangles = new Uint32Array(ordered[0].count);
  let primaryCursor = 0;

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    if (find(mesh.triVerts[triangle * 3]) === primaryRoot) {
      primaryTriangles[primaryCursor++] = triangle;
    }
  }

  if (!includeAttachmentGroups) {
    return { componentCount: ordered.length, groups: [], primaryTriangles };
  }

  const selected = ordered.slice(0, MAXIMUM_BOOLEAN_COMPONENTS);
  const selectedByRoot = new Map(selected.map((entry, index) => [entry.root, index]));
  const vertexCounts = new Uint32Array(selected.length);

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const selectedIndex = selectedByRoot.get(find(vertex));
    if (selectedIndex !== undefined) vertexCounts[selectedIndex] += 1;
  }

  const groups = selected.map((entry, index): StlAttachmentGroup => ({
    triangleCount: entry.count,
    vertProperties: new Float32Array(vertexCounts[index] * 3),
  }));
  const cursors = new Uint32Array(selected.length);

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const selectedIndex = selectedByRoot.get(find(vertex));

    if (selectedIndex === undefined) continue;
    const sourceOffset = vertex * mesh.numProp;
    const outputOffset = cursors[selectedIndex] * 3;
    const output = groups[selectedIndex].vertProperties;

    output[outputOffset] = mesh.vertProperties[sourceOffset];
    output[outputOffset + 1] = mesh.vertProperties[sourceOffset + 1];
    output[outputOffset + 2] = mesh.vertProperties[sourceOffset + 2];
    cursors[selectedIndex] += 1;
  }

  return { componentCount: ordered.length, groups, primaryTriangles };
}

function selectedMeshVolume(mesh: SolidMesh, triangles: Uint32Array): number {
  let volume6 = 0;

  for (const triangle of triangles) {
    const triangleOffset = triangle * 3;
    const firstOffset = mesh.triVerts[triangleOffset] * mesh.numProp;
    const secondOffset = mesh.triVerts[triangleOffset + 1] * mesh.numProp;
    const thirdOffset = mesh.triVerts[triangleOffset + 2] * mesh.numProp;
    const ax = mesh.vertProperties[firstOffset];
    const ay = mesh.vertProperties[firstOffset + 1];
    const az = mesh.vertProperties[firstOffset + 2];
    const bx = mesh.vertProperties[secondOffset];
    const by = mesh.vertProperties[secondOffset + 1];
    const bz = mesh.vertProperties[secondOffset + 2];
    const cx = mesh.vertProperties[thirdOffset];
    const cy = mesh.vertProperties[thirdOffset + 1];
    const cz = mesh.vertProperties[thirdOffset + 2];

    volume6 += ax * (by * cz - bz * cy)
      + ay * (bz * cx - bx * cz)
      + az * (bx * cy - by * cx);
  }

  return Math.abs(volume6 / 6);
}

function writeSolidStl(
  source: ArrayBuffer,
  mesh: SolidMesh,
  outputScale: number,
  selectedTriangles?: Uint32Array,
): ArrayBuffer {
  const triangleCount = selectedTriangles
    ? selectedTriangles.length
    : Math.floor(mesh.triVerts.length / 3);
  const buffer = new ArrayBuffer(STL_HEADER_BYTES + STL_COUNT_BYTES + triangleCount * STL_TRIANGLE_BYTES);
  const sourceHeader = new Uint8Array(source, 0, Math.min(STL_HEADER_BYTES, source.byteLength));
  const outputHeader = new Uint8Array(buffer, 0, STL_HEADER_BYTES);
  const view = new DataView(buffer);

  outputHeader.set(sourceHeader.subarray(0, STL_HEADER_BYTES));
  view.setUint32(STL_HEADER_BYTES, triangleCount, true);

  for (let outputTriangle = 0; outputTriangle < triangleCount; outputTriangle++) {
    const triangle = selectedTriangles ? selectedTriangles[outputTriangle] : outputTriangle;
    const outputOffset = STL_HEADER_BYTES + STL_COUNT_BYTES
      + outputTriangle * STL_TRIANGLE_BYTES;
    const indices = [
      mesh.triVerts[triangle * 3],
      mesh.triVerts[triangle * 3 + 1],
      mesh.triVerts[triangle * 3 + 2],
    ];
    const points = indices.map((index) => {
      const offset = index * mesh.numProp;
      return [
        mesh.vertProperties[offset] * outputScale,
        mesh.vertProperties[offset + 1] * outputScale,
        mesh.vertProperties[offset + 2] * outputScale,
      ];
    });
    const ab = [
      points[1][0] - points[0][0],
      points[1][1] - points[0][1],
      points[1][2] - points[0][2],
    ];
    const ac = [
      points[2][0] - points[0][0],
      points[2][1] - points[0][1],
      points[2][2] - points[0][2],
    ];
    const normal = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const magnitude = Math.hypot(normal[0], normal[1], normal[2]) || 1;

    for (let axis = 0; axis < 3; axis++) {
      view.setFloat32(outputOffset + axis * 4, normal[axis] / magnitude, true);
    }

    for (let corner = 0; corner < 3; corner++) {
      for (let axis = 0; axis < 3; axis++) {
        view.setFloat32(
          outputOffset + STL_VERTEX_OFFSET + (corner * 3 + axis) * 4,
          points[corner][axis],
          true,
        );
      }
    }

    view.setUint16(outputOffset + STL_ATTRIBUTE_OFFSET, 0, true);
  }

  return buffer;
}

/** Convert component-tagged, unscaled STL triangles into one filled solid. */
export async function solidifyBinaryStl(
  buffer: ArrayBuffer,
  requestedOutputScale: number,
  requestedMinimumRepairThicknessMm = 0,
): Promise<StlSolidifyResult> {
  const outputScale = Number.isFinite(requestedOutputScale) && requestedOutputScale > 0
    ? requestedOutputScale
    : 1;
  const minimumRepairThickness = Number.isFinite(requestedMinimumRepairThicknessMm)
    && requestedMinimumRepairThicknessMm > 0
    ? requestedMinimumRepairThicknessMm / outputScale
    : 0;
  const view = new DataView(buffer);
  const inputTriangleCount = view.getUint32(STL_HEADER_BYTES, true);
  const groups = triangleGroups(buffer);
  const module = await manifoldModule();
  const parts: Array<InstanceType<ManifoldToplevel['Manifold']>> = [];
  let result: InstanceType<ManifoldToplevel['Manifold']> | null = null;
  let repairedComponentCount = 0;
  let repairedInputTriangleCount = 0;
  let attachmentConnectorCount = 0;

  try {
    let booleanEntries = Array.from(groups.entries());

    if (booleanEntries.length > MAXIMUM_BOOLEAN_COMPONENTS) {
      const structural = new Set(selectStlStructuralAttachmentGroups(
        booleanEntries.map((entry) => entry[1]), minimumRepairThickness,
      ));

      booleanEntries = structural.size > 0
        ? booleanEntries.filter((entry) => structural.has(entry[1]))
        : booleanEntries.sort((first, second) => (
          second[1].triangleCount - first[1].triangleCount
        )).slice(0, MAXIMUM_BOOLEAN_COMPONENTS);
    }

    // Preserve authored attachment chains before Boolean union collapses their
    // intermediate patches. A conservative 128-triangle/512-candidate pass is
    // enough for the windserpent plume without turning texture grains into a
    // web; the broader post-union pass below sees actual occupied solids.
    const authoredConnectors = planStlAttachmentConnectors(
      booleanEntries.map((entry) => entry[1]),
      minimumRepairThickness,
      false,
      512,
      128,
    );
    const attachmentPoints = new Set<string>();

    for (const connector of authoredConnectors) {
      attachmentPoints.add(`${connector.first[0]},${connector.first[1]},${connector.first[2]}`);
      attachmentPoints.add(`${connector.second[0]},${connector.second[1]},${connector.second[2]}`);
    }

    for (const [component, group] of booleanEntries) {
      let imported = importSolidPart(module, component, group, minimumRepairThickness);
      let attachmentGroup = false;

      for (let offset = 0; offset + 2 < group.vertProperties.length; offset += 3) {
        if (attachmentPoints.has(
          `${group.vertProperties[offset]},${group.vertProperties[offset + 1]},${group.vertProperties[offset + 2]}`,
        )) {
          attachmentGroup = true;
          break;
        }
      }

      if (attachmentGroup) {
        imported = reinforcePaperThinSolidPart(
          module, imported, group, minimumRepairThickness,
        );
      }

      parts.push(imported.manifold);

      if (imported.repaired) {
        repairedComponentCount += 1;
        repairedInputTriangleCount += group.triangleCount;
      }
    }

    if (parts.length === 0) throw new Error('solid union received no printable components');

    for (const connector of authoredConnectors) {
      const bridge = attachmentConnectorPart(module, connector, minimumRepairThickness);

      if (!bridge) continue;
      parts.push(bridge);
      attachmentConnectorCount += 1;
    }

    result = module.Manifold.union(parts);

    let status = result.status();
    if (status !== 'NoError') throw new Error(`solid union failed: ${status}`);
    for (const part of parts) part.delete();
    parts.length = 0;

    // Boolean union can legitimately return multiple occupied components. Plan
    // bridges from those actual results, rather than from authored component
    // tags: a single tag can contain a disconnected plume, weapon, or cloth
    // fringe. A second exact union makes every accepted bridge shared geometry.
    const firstMesh = result.getMesh();
    const firstAnalysis = connectedMeshAnalysis(firstMesh, true);

    if (firstAnalysis.componentCount > 1) {
      const attachmentConnectors = planStlAttachmentConnectors(
        firstAnalysis.groups, minimumRepairThickness, true,
      );
      const bridges: SolidManifold[] = [];

      try {
        for (const connector of attachmentConnectors) {
          const bridge = attachmentConnectorPart(module, connector, minimumRepairThickness);

          if (!bridge) continue;
          bridges.push(bridge);
          attachmentConnectorCount += 1;
        }

        if (bridges.length > 0) {
          const joined = module.Manifold.union([result, ...bridges]);

          status = joined.status();
          if (status !== 'NoError') {
            joined.delete();
            throw new Error(`attachment union failed: ${status}`);
          }
          result.delete();
          result = joined;
        }
      } finally {
        for (const bridge of bridges) bridge.delete();
      }
    }

    const resultMesh = result.getMesh();
    const finalAnalysis = connectedMeshAnalysis(resultMesh, false);

    if (finalAnalysis.primaryTriangles.length === 0) {
      throw new Error('solid union produced no connected printable body');
    }

    // Detached sub-wall-width relief islands are neither printable detail nor
    // part of the model's filled interior. After bridging substantial nearby
    // parts, retain the single connected body and omit only the residue.
    const output = writeSolidStl(
      buffer, resultMesh, outputScale, finalAnalysis.primaryTriangles,
    );
    const outputTriangleCount = finalAnalysis.primaryTriangles.length;
    const outputVolume = selectedMeshVolume(resultMesh, finalAnalysis.primaryTriangles);

    return {
      attachmentConnectorCount,
      buffer: output,
      inputComponentCount: groups.size,
      inputTriangleCount,
      outputTriangleCount,
      repairedComponentCount,
      repairedInputTriangleCount,
      volumeMm3: outputVolume * outputScale * outputScale * outputScale,
    };
  } finally {
    for (const part of parts) part.delete();
    if (result) result.delete();
  }
}
