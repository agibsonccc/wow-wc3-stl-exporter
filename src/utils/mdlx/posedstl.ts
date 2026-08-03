import type MdlxGeoset from '../../parsers/mdlx/geoset';
import type MdlxModel from '../../parsers/mdlx/model';
import type MdxModel from '../../viewer/handlers/mdx/model';
import type MdxModelInstance from '../../viewer/handlers/mdx/modelinstance';
import { sampleStlScalarMap, StlScalarMap } from './stldetail';

const TRIANGLES = 4;
const TRIANGLE_BYTES = 50;
const STL_HEADER_BYTES = 80;
const STL_COUNT_BYTES = 4;
const DEGENERATE_EPSILON = 1e-20;
const BACKGROUND_IMPORTANCE_WEIGHT = 0.08;
const IMPORTANCE_SCORE_WEIGHT = 32;
const CORE_IMPORTANCE_THRESHOLD = 250 / 255;
const SUPPORT_IMPORTANCE_THRESHOLD = 32 / 255;
const CORE_TARGET_TEXEL_PITCH = 1.5;
const SUPPORT_TARGET_TEXEL_PITCH = 2.5;
const UV_INTERSECTION_EPSILON = 1e-9;
const MAX_PERIODIC_RECTANGLE_COPIES = 64;

interface ImportanceScalarMap extends StlScalarMap {
  importancePixels?: Uint8Array;
}

interface ImportanceLevel {
  height: number;
  pixels: Uint8Array;
  width: number;
}

/** Reused traversal storage avoids allocating a tree stack for every edge. */
class ImportanceQueryScratch {
  levelIndices: number[] = [];
  xs: number[] = [];
  ys: number[] = [];
}

const importanceLevelCache = new WeakMap<StlScalarMap, ImportanceLevel[]>();

interface PosedGeoset {
  faces: Uint16Array;
  vertices: Float32Array;
}

interface DetailedGeoset extends PosedGeoset {
  baseVertices: number[];
  coverage: StlScalarMap | null;
  faceImportances: number[];
  hasImportance: boolean;
  hasUvs: boolean;
  materialId: number;
  midpointVertices: Map<number, number>;
  normals: number[];
  refinedFaces: number[];
  relief: StlScalarMap | null;
  uvs: number[];
  weldIds: number[];
}

interface PosedVertices {
  invalidSkinVertices: number;
  vertices: Float32Array;
}

export interface PosedStlResult {
  buffer: ArrayBuffer;
  geosetCount: number;
  invalidSkinVertices: number;
  skippedTriangles: number;
  triangleCount: number;
}

export interface PosedStlSurfaceDetail {
  coverage?: StlScalarMap;
  coordId?: number;
  relief?: StlScalarMap;
}

export interface DetailedPosedStlOptions {
  invertRelief?: boolean;
  materialDetails: Map<number, PosedStlSurfaceDetail>;
  maximumTriangles: number;
  reliefDepth: number;
  smoothFactor?: number;
}

export interface DetailedPosedStlResult extends PosedStlResult {
  alphaCutTriangles: number;
  baseTriangleCount: number;
  candidateTriangleCount: number;
  completeRefinementPasses: number;
  coreTexelPitch: number;
  detailedGeosetCount: number;
  featureBudgetLimited: boolean;
  geosetTriangleCounts: number[];
  minimumSubdivision: number;
  refinementPasses: number;
  supportTexelPitch: number;
  subdivision: number;
  texelPitch: number;
}

function transformPoint(
  out: Float32Array,
  outOffset: number,
  matrix: ArrayLike<number>,
  matrixOffset: number,
  x: number,
  y: number,
  z: number,
): void {
  out[outOffset] = matrix[matrixOffset] * x + matrix[matrixOffset + 4] * y + matrix[matrixOffset + 8] * z + matrix[matrixOffset + 12];
  out[outOffset + 1] = matrix[matrixOffset + 1] * x + matrix[matrixOffset + 5] * y + matrix[matrixOffset + 9] * z + matrix[matrixOffset + 13];
  out[outOffset + 2] = matrix[matrixOffset + 2] * x + matrix[matrixOffset + 6] * y + matrix[matrixOffset + 10] * z + matrix[matrixOffset + 14];
}

function transformFallback(
  out: Float32Array,
  outOffset: number,
  instance: MdxModelInstance,
  x: number,
  y: number,
  z: number,
): void {
  transformPoint(out, outOffset, instance.worldMatrix, 0, x, y, z);
}

function transformDirection(
  out: Float32Array,
  outOffset: number,
  matrix: ArrayLike<number>,
  matrixOffset: number,
  x: number,
  y: number,
  z: number,
): void {
  out[outOffset] = matrix[matrixOffset] * x + matrix[matrixOffset + 4] * y + matrix[matrixOffset + 8] * z;
  out[outOffset + 1] = matrix[matrixOffset + 1] * x + matrix[matrixOffset + 5] * y + matrix[matrixOffset + 9] * z;
  out[outOffset + 2] = matrix[matrixOffset + 2] * x + matrix[matrixOffset + 6] * y + matrix[matrixOffset + 10] * z;
}

function normalizeDirection(values: Float32Array, offset: number): boolean {
  const x = values[offset];
  const y = values[offset + 1];
  const z = values[offset + 2];
  const length = Math.hypot(x, y, z);

  if (Number.isFinite(length) && length > 1e-8) {
    values[offset] = x / length;
    values[offset + 1] = y / length;
    values[offset + 2] = z / length;
    return true;
  }

  values[offset] = 0;
  values[offset + 1] = 0;
  values[offset + 2] = 1;
  return false;
}

function poseGeosetNormals(geoset: MdlxGeoset, instance: MdxModelInstance): Float32Array {
  const source = geoset.normals;
  const vertexCount = geoset.vertices.length / 3;
  const posed = new Float32Array(vertexCount * 3);
  const model = <MdxModel>instance.model;
  const boneCount = model.bones.length;
  const matrices = instance.worldMatrices;

  if (source.length < posed.length) {
    for (let vertex = 0; vertex < vertexCount; vertex++) {
      posed[vertex * 3 + 2] = 1;
    }

    return posed;
  }

  if (boneCount > 0 && matrices && geoset.skin.length >= vertexCount * 8) {
    const skin = geoset.skin;

    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const sourceOffset = vertex * 3;
      const skinOffset = vertex * 8;
      const x = source[sourceOffset];
      const y = source[sourceOffset + 1];
      const z = source[sourceOffset + 2];
      let nx = 0;
      let ny = 0;
      let nz = 0;
      let used = false;
      let valid = true;

      for (let influence = 0; influence < 4; influence++) {
        const weight = skin[skinOffset + 4 + influence] / 255;

        if (weight > 0) {
          const bone = skin[skinOffset + influence];

          if (bone >= boneCount) {
            valid = false;
            break;
          }

          const matrixOffset = bone * 16;

          nx += (matrices[matrixOffset] * x + matrices[matrixOffset + 4] * y + matrices[matrixOffset + 8] * z) * weight;
          ny += (matrices[matrixOffset + 1] * x + matrices[matrixOffset + 5] * y + matrices[matrixOffset + 9] * z) * weight;
          nz += (matrices[matrixOffset + 2] * x + matrices[matrixOffset + 6] * y + matrices[matrixOffset + 10] * z) * weight;
          used = true;
        }
      }

      if (valid && used) {
        posed[sourceOffset] = nx;
        posed[sourceOffset + 1] = ny;
        posed[sourceOffset + 2] = nz;

        if (normalizeDirection(posed, sourceOffset)) {
          continue;
        }
      }

      transformDirection(posed, sourceOffset, instance.worldMatrix, 0, x, y, z);
      normalizeDirection(posed, sourceOffset);
    }

    return posed;
  }

  if (boneCount > 0 && matrices && geoset.vertexGroups.length >= vertexCount && geoset.matrixGroups.length > 0) {
    const matrixGroups = geoset.matrixGroups;
    const matrixIndices = geoset.matrixIndices;
    const groupOffsets = new Uint32Array(matrixGroups.length + 1);
    let maxBones = 4;

    for (let group = 0; group < matrixGroups.length; group++) {
      groupOffsets[group + 1] = groupOffsets[group] + matrixGroups[group];
      maxBones = Math.max(maxBones, matrixGroups[group] > 4 ? 8 : 4);
    }

    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const sourceOffset = vertex * 3;
      const group = geoset.vertexGroups[vertex];
      const x = source[sourceOffset];
      const y = source[sourceOffset + 1];
      const z = source[sourceOffset + 2];

      if (group < matrixGroups.length) {
        const bones = Math.min(matrixGroups[group], maxBones);
        const groupOffset = groupOffsets[group];
        let nx = 0;
        let ny = 0;
        let nz = 0;
        let valid = bones > 0 && groupOffset + bones <= matrixIndices.length;

        for (let influence = 0; valid && influence < bones; influence++) {
          const bone = matrixIndices[groupOffset + influence];

          if (bone >= boneCount) {
            valid = false;
            break;
          }

          const matrixOffset = bone * 16;

          nx += matrices[matrixOffset] * x + matrices[matrixOffset + 4] * y + matrices[matrixOffset + 8] * z;
          ny += matrices[matrixOffset + 1] * x + matrices[matrixOffset + 5] * y + matrices[matrixOffset + 9] * z;
          nz += matrices[matrixOffset + 2] * x + matrices[matrixOffset + 6] * y + matrices[matrixOffset + 10] * z;
        }

        if (valid) {
          posed[sourceOffset] = nx;
          posed[sourceOffset + 1] = ny;
          posed[sourceOffset + 2] = nz;

          if (normalizeDirection(posed, sourceOffset)) {
            continue;
          }
        }
      }

      transformDirection(posed, sourceOffset, instance.worldMatrix, 0, x, y, z);
      normalizeDirection(posed, sourceOffset);
    }

    return posed;
  }

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const sourceOffset = vertex * 3;

    transformDirection(posed, sourceOffset, instance.worldMatrix, 0, source[sourceOffset], source[sourceOffset + 1], source[sourceOffset + 2]);
    normalizeDirection(posed, sourceOffset);
  }

  return posed;
}

function poseGeosetVertices(geoset: MdlxGeoset, instance: MdxModelInstance): PosedVertices {
  const source = geoset.vertices;
  const vertexCount = source.length / 3;
  const posed = new Float32Array(source.length);
  const model = <MdxModel>instance.model;
  const boneCount = model.bones.length;
  const matrices = instance.worldMatrices;
  let invalidSkinVertices = 0;

  if (boneCount > 0 && matrices && geoset.skin.length >= vertexCount * 8) {
    const skin = geoset.skin;

    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const sourceOffset = vertex * 3;
      const skinOffset = vertex * 8;
      const x = source[sourceOffset];
      const y = source[sourceOffset + 1];
      const z = source[sourceOffset + 2];
      let px = 0;
      let py = 0;
      let pz = 0;
      let used = false;
      let valid = true;

      for (let influence = 0; influence < 4; influence++) {
        const weight = skin[skinOffset + 4 + influence] / 255;

        if (weight > 0) {
          const bone = skin[skinOffset + influence];

          if (bone >= boneCount) {
            valid = false;
            break;
          }

          const matrixOffset = bone * 16;

          px += (matrices[matrixOffset] * x + matrices[matrixOffset + 4] * y + matrices[matrixOffset + 8] * z + matrices[matrixOffset + 12]) * weight;
          py += (matrices[matrixOffset + 1] * x + matrices[matrixOffset + 5] * y + matrices[matrixOffset + 9] * z + matrices[matrixOffset + 13]) * weight;
          pz += (matrices[matrixOffset + 2] * x + matrices[matrixOffset + 6] * y + matrices[matrixOffset + 10] * z + matrices[matrixOffset + 14]) * weight;
          used = true;
        }
      }

      if (valid && used && Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        posed[sourceOffset] = px;
        posed[sourceOffset + 1] = py;
        posed[sourceOffset + 2] = pz;
      } else {
        invalidSkinVertices += 1;
        transformFallback(posed, sourceOffset, instance, x, y, z);
      }
    }

    return { invalidSkinVertices, vertices: posed };
  }

  if (boneCount > 0 && matrices && geoset.vertexGroups.length >= vertexCount && geoset.matrixGroups.length > 0) {
    const matrixGroups = geoset.matrixGroups;
    const matrixIndices = geoset.matrixIndices;
    const groupOffsets = new Uint32Array(matrixGroups.length + 1);
    let maxBones = 4;

    for (let group = 0; group < matrixGroups.length; group++) {
      groupOffsets[group + 1] = groupOffsets[group] + matrixGroups[group];

      if (matrixGroups[group] > 4) {
        maxBones = 8;
      }
    }

    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const sourceOffset = vertex * 3;
      const group = geoset.vertexGroups[vertex];
      const x = source[sourceOffset];
      const y = source[sourceOffset + 1];
      const z = source[sourceOffset + 2];

      if (group >= matrixGroups.length) {
        invalidSkinVertices += 1;
        transformFallback(posed, sourceOffset, instance, x, y, z);
        continue;
      }

      const bones = Math.min(matrixGroups[group], maxBones);
      const groupOffset = groupOffsets[group];
      let px = 0;
      let py = 0;
      let pz = 0;
      let valid = bones > 0 && groupOffset + bones <= matrixIndices.length;

      for (let influence = 0; valid && influence < bones; influence++) {
        const bone = matrixIndices[groupOffset + influence];

        if (bone >= boneCount) {
          valid = false;
          break;
        }

        const matrixOffset = bone * 16;

        px += matrices[matrixOffset] * x + matrices[matrixOffset + 4] * y + matrices[matrixOffset + 8] * z + matrices[matrixOffset + 12];
        py += matrices[matrixOffset + 1] * x + matrices[matrixOffset + 5] * y + matrices[matrixOffset + 9] * z + matrices[matrixOffset + 13];
        pz += matrices[matrixOffset + 2] * x + matrices[matrixOffset + 6] * y + matrices[matrixOffset + 10] * z + matrices[matrixOffset + 14];
      }

      if (valid) {
        const inverseBones = 1 / bones;

        px *= inverseBones;
        py *= inverseBones;
        pz *= inverseBones;
        valid = Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz);
      }

      if (valid) {
        posed[sourceOffset] = px;
        posed[sourceOffset + 1] = py;
        posed[sourceOffset + 2] = pz;
      } else {
        invalidSkinVertices += 1;
        transformFallback(posed, sourceOffset, instance, x, y, z);
      }
    }

    return { invalidSkinVertices, vertices: posed };
  }

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const sourceOffset = vertex * 3;

    transformFallback(posed, sourceOffset, instance, source[sourceOffset], source[sourceOffset + 1], source[sourceOffset + 2]);
  }

  return { invalidSkinVertices, vertices: posed };
}

function isGeosetVisible(instance: MdxModelInstance, geosetIndex: number): boolean {
  const model = <MdxModel>instance.model;
  const geosetColor = instance.geosetColors[geosetIndex];
  const geosetAlpha = geosetColor ? geosetColor[3] : 1;
  let foundBatch = false;

  for (const batch of model.batches) {
    if (batch.geoset.index === geosetIndex) {
      foundBatch = true;

      const layerAlpha = instance.layerAlphas[batch.layer.index];

      if (batch.isHd) {
        if (layerAlpha * geosetAlpha > 0) {
          return true;
        }
      } else if (geosetAlpha > 0.01 && layerAlpha > 0.01) {
        return true;
      }
    }
  }

  return !foundBatch;
}

function triangleNormal(vertices: Float32Array, faces: Uint16Array, faceOffset: number, out: Float32Array): boolean {
  const i0 = faces[faceOffset] * 3;
  const i1 = faces[faceOffset + 1] * 3;
  const i2 = faces[faceOffset + 2] * 3;

  if (i0 + 2 >= vertices.length || i1 + 2 >= vertices.length || i2 + 2 >= vertices.length) {
    return false;
  }

  const ax = vertices[i0];
  const ay = vertices[i0 + 1];
  const az = vertices[i0 + 2];
  const ux = vertices[i1] - ax;
  const uy = vertices[i1 + 1] - ay;
  const uz = vertices[i1 + 2] - az;
  const vx = vertices[i2] - ax;
  const vy = vertices[i2 + 1] - ay;
  const vz = vertices[i2 + 2] - az;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const lengthSquared = nx * nx + ny * ny + nz * nz;

  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)
    || !Number.isFinite(ux) || !Number.isFinite(uy) || !Number.isFinite(uz)
    || !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)
    || !Number.isFinite(lengthSquared) || lengthSquared <= DEGENERATE_EPSILON) {
    return false;
  }

  const inverseLength = 1 / Math.sqrt(lengthSquared);

  out[0] = nx * inverseLength;
  out[1] = ny * inverseLength;
  out[2] = nz * inverseLength;

  return true;
}

function writeHeader(view: DataView, header: string): void {
  const length = Math.min(header.length, STL_HEADER_BYTES);

  for (let i = 0; i < length; i++) {
    const character = header.charCodeAt(i);

    view.setUint8(i, character >= 32 && character <= 126 ? character : 32);
  }
}

/**
 * Bake the currently evaluated MDX pose into a binary, Z-up STL mesh.
 * Textures, particles, ribbons, and collision/debug overlays are intentionally
 * not part of STL and are not included.
 */
export function buildPosedStl(parser: MdlxModel, instance: MdxModelInstance, header = 'mdx-m3-viewer posed frame'): PosedStlResult {
  const posedGeosets: PosedGeoset[] = [];
  const normal = new Float32Array(3);
  let renderedGeosetIndex = 0;
  let invalidSkinVertices = 0;

  for (const geoset of parser.geosets) {
    if (geoset.lod === 0 || geoset.lod === -1) {
      const geosetIndex = renderedGeosetIndex++;

      if (geoset.faceTypeGroups[0] === TRIANGLES && isGeosetVisible(instance, geosetIndex)) {
        const posed = poseGeosetVertices(geoset, instance);

        invalidSkinVertices += posed.invalidSkinVertices;
        posedGeosets.push({ faces: geoset.faces, vertices: posed.vertices });
      }
    }
  }

  let triangleCount = 0;
  let skippedTriangles = 0;

  for (const geoset of posedGeosets) {
    for (let face = 0; face + 2 < geoset.faces.length; face += 3) {
      if (triangleNormal(geoset.vertices, geoset.faces, face, normal)) {
        triangleCount += 1;
      } else {
        skippedTriangles += 1;
      }
    }
  }

  const buffer = new ArrayBuffer(STL_HEADER_BYTES + STL_COUNT_BYTES + triangleCount * TRIANGLE_BYTES);
  const view = new DataView(buffer);

  writeHeader(view, header);
  view.setUint32(STL_HEADER_BYTES, triangleCount, true);

  let offset = STL_HEADER_BYTES + STL_COUNT_BYTES;

  for (const geoset of posedGeosets) {
    const vertices = geoset.vertices;
    const faces = geoset.faces;

    for (let face = 0; face + 2 < faces.length; face += 3) {
      if (triangleNormal(vertices, faces, face, normal)) {
        for (let axis = 0; axis < 3; axis++) {
          view.setFloat32(offset, normal[axis], true);
          offset += 4;
        }

        for (let corner = 0; corner < 3; corner++) {
          const vertexOffset = faces[face + corner] * 3;

          for (let axis = 0; axis < 3; axis++) {
            view.setFloat32(offset, vertices[vertexOffset + axis], true);
            offset += 4;
          }
        }

        view.setUint16(offset, 0, true);
        offset += 2;
      }
    }
  }

  return {
    buffer,
    geosetCount: posedGeosets.length,
    invalidSkinVertices,
    skippedTriangles,
    triangleCount,
  };
}

function mappedUvDelta(a: number, b: number, wrap: boolean): number {
  if (wrap) {
    // The GPU interpolates the authored UVs first and wraps each resulting
    // sample. A face spanning repeated tiles therefore traverses the full raw
    // delta; shortening it to the nearest wrapped coordinate underallocates
    // relief triangles and skips every intervening repeat.
    return b - a;
  }

  return Math.max(0, Math.min(1, b)) - Math.max(0, Math.min(1, a));
}

function pairedVertexKey(a: number, b: number): number {
  const lower = Math.min(a, b);
  const upper = Math.max(a, b);

  // A Cantor pairing stays exact for the vertex counts practical for an STL
  // export while avoiding millions of temporary string keys.
  return upper * (upper + 1) * 0.5 + lower;
}

function sourceWeldIds(vertices: Float32Array, nextWeldId: { value: number }): number[] {
  const ids: number[] = [];
  const positions = new Map<string, number>();

  for (let vertex = 0; vertex < vertices.length / 3; vertex++) {
    const offset = vertex * 3;
    // Exact parsed Float32 coordinates identify intentional duplicate vertices
    // at UV and hard-normal seams without welding merely nearby surfaces.
    const key = `${vertices[offset]}:${vertices[offset + 1]}:${vertices[offset + 2]}`;
    let id = positions.get(key);

    if (id === undefined) {
      id = nextWeldId.value++;
      positions.set(key, id);
    }

    ids.push(id);
  }

  return ids;
}

function edgeMapTexels(geoset: DetailedGeoset, map: StlScalarMap | null, vertexA: number, vertexB: number): number {
  if (!map || !geoset.hasUvs) {
    return 0;
  }

  const uvA = vertexA * 2;
  const uvB = vertexB * 2;
  // Subdivision follows the decoded scalar field actually sampled below.
  // Refining to the larger source DDS size after mip selection cannot reveal
  // additional relief and unfairly starves other materials.
  const du = mappedUvDelta(geoset.uvs[uvA], geoset.uvs[uvB], map.wrapS) * map.width;
  const dv = mappedUvDelta(geoset.uvs[uvA + 1], geoset.uvs[uvB + 1], map.wrapT) * map.height;
  const length = Math.hypot(du, dv);

  return Number.isFinite(length) ? length : 0;
}

function mapImportanceLevels(map: StlScalarMap): ImportanceLevel[] {
  const cached = importanceLevelCache.get(map);

  if (cached) {
    return cached;
  }

  const source = (<ImportanceScalarMap>map).importancePixels;
  const levels: ImportanceLevel[] = [];

  if (!source || source.length !== map.width * map.height) {
    importanceLevelCache.set(map, levels);
    return levels;
  }

  levels.push({ height: map.height, pixels: source, width: map.width });

  while (levels[levels.length - 1].width > 1 || levels[levels.length - 1].height > 1) {
    const previous = levels[levels.length - 1];
    const width = Math.max(1, Math.ceil(previous.width / 2));
    const height = Math.max(1, Math.ceil(previous.height / 2));
    const pixels = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let maximum = 0;

        for (let offsetY = 0; offsetY < 2; offsetY++) {
          const sourceY = Math.min(previous.height - 1, y * 2 + offsetY);

          for (let offsetX = 0; offsetX < 2; offsetX++) {
            const sourceX = Math.min(previous.width - 1, x * 2 + offsetX);

            maximum = Math.max(maximum, previous.pixels[sourceY * previous.width + sourceX]);
          }
        }

        pixels[y * width + x] = maximum;
      }
    }

    levels.push({ height, pixels, width });
  }

  importanceLevelCache.set(map, levels);
  return levels;
}

function segmentIntersectsRectangle(
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  minimumU: number,
  maximumU: number,
  minimumV: number,
  maximumV: number,
): boolean {
  const du = u1 - u0;
  const dv = v1 - v0;
  let minimumT = 0;
  let maximumT = 1;

  if (Math.abs(du) <= UV_INTERSECTION_EPSILON) {
    if (u0 < minimumU - UV_INTERSECTION_EPSILON || u0 > maximumU + UV_INTERSECTION_EPSILON) {
      return false;
    }
  } else {
    let entry = (minimumU - u0) / du;
    let exit = (maximumU - u0) / du;

    if (entry > exit) {
      const temporary = entry;

      entry = exit;
      exit = temporary;
    }

    minimumT = Math.max(minimumT, entry);
    maximumT = Math.min(maximumT, exit);

    if (minimumT > maximumT + UV_INTERSECTION_EPSILON) {
      return false;
    }
  }

  if (Math.abs(dv) <= UV_INTERSECTION_EPSILON) {
    return v0 >= minimumV - UV_INTERSECTION_EPSILON && v0 <= maximumV + UV_INTERSECTION_EPSILON;
  }

  let entry = (minimumV - v0) / dv;
  let exit = (maximumV - v0) / dv;

  if (entry > exit) {
    const temporary = entry;

    entry = exit;
    exit = temporary;
  }

  minimumT = Math.max(minimumT, entry);
  maximumT = Math.min(maximumT, exit);
  return minimumT <= maximumT + UV_INTERSECTION_EPSILON;
}

function pointInTriangle(
  u: number,
  v: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
): boolean {
  const cross0 = (u1 - u0) * (v - v0) - (v1 - v0) * (u - u0);
  const cross1 = (u2 - u1) * (v - v1) - (v2 - v1) * (u - u1);
  const cross2 = (u0 - u2) * (v - v2) - (v0 - v2) * (u - u2);
  const hasNegative = cross0 < -UV_INTERSECTION_EPSILON
    || cross1 < -UV_INTERSECTION_EPSILON
    || cross2 < -UV_INTERSECTION_EPSILON;
  const hasPositive = cross0 > UV_INTERSECTION_EPSILON
    || cross1 > UV_INTERSECTION_EPSILON
    || cross2 > UV_INTERSECTION_EPSILON;

  return !(hasNegative && hasPositive);
}

function primitiveIntersectsRectangle(
  triangle: boolean,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
  minimumU: number,
  maximumU: number,
  minimumV: number,
  maximumV: number,
): boolean {
  if (segmentIntersectsRectangle(u0, v0, u1, v1, minimumU, maximumU, minimumV, maximumV)) {
    return true;
  }

  if (!triangle) {
    return false;
  }

  if (segmentIntersectsRectangle(u1, v1, u2, v2, minimumU, maximumU, minimumV, maximumV)
    || segmentIntersectsRectangle(u2, v2, u0, v0, minimumU, maximumU, minimumV, maximumV)) {
    return true;
  }

  const twiceArea = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0);

  if (Math.abs(twiceArea) <= UV_INTERSECTION_EPSILON) {
    return false;
  }

  // If no triangle edge reaches the rectangle, the rectangle can still be
  // wholly enclosed by the triangle.
  return pointInTriangle(minimumU, minimumV, u0, v0, u1, v1, u2, v2)
    || pointInTriangle(maximumU, minimumV, u0, v0, u1, v1, u2, v2)
    || pointInTriangle(minimumU, maximumV, u0, v0, u1, v1, u2, v2)
    || pointInTriangle(maximumU, maximumV, u0, v0, u1, v1, u2, v2);
}

function primitiveIntersectsMapNode(
  map: StlScalarMap,
  levelIndex: number,
  x: number,
  y: number,
  triangle: boolean,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
): boolean {
  const blockSize = Math.pow(2, levelIndex);
  const startX = x * blockSize;
  const endX = Math.min(map.width, startX + blockSize);
  const startY = y * blockSize;
  const endY = Math.min(map.height, startY + blockSize);
  const uDenominator = Math.max(1, map.width - 1);
  const vDenominator = Math.max(1, map.height - 1);
  const nodeMinimumU = map.width > 1 ? Math.max(0, (startX - 0.5) / uDenominator) : 0;
  const nodeMaximumU = map.width > 1 ? Math.min(1, (endX - 0.5) / uDenominator) : 1;
  const nodeMinimumV = map.height > 1 ? Math.max(0, (startY - 0.5) / vDenominator) : 0;
  const nodeMaximumV = map.height > 1 ? Math.min(1, (endY - 0.5) / vDenominator) : 1;
  const primitiveMinimumU = triangle ? Math.min(u0, u1, u2) : Math.min(u0, u1);
  const primitiveMaximumU = triangle ? Math.max(u0, u1, u2) : Math.max(u0, u1);
  const primitiveMinimumV = triangle ? Math.min(v0, v1, v2) : Math.min(v0, v1);
  const primitiveMaximumV = triangle ? Math.max(v0, v1, v2) : Math.max(v0, v1);
  let minimumTileU = 0;
  let maximumTileU = 0;
  let minimumTileV = 0;
  let maximumTileV = 0;

  if (map.wrapS) {
    minimumTileU = Math.ceil(primitiveMinimumU - nodeMaximumU - UV_INTERSECTION_EPSILON);
    maximumTileU = Math.floor(primitiveMaximumU - nodeMinimumU + UV_INTERSECTION_EPSILON);

    if (minimumTileU > maximumTileU) {
      return false;
    }
  }

  if (map.wrapT) {
    minimumTileV = Math.ceil(primitiveMinimumV - nodeMaximumV - UV_INTERSECTION_EPSILON);
    maximumTileV = Math.floor(primitiveMaximumV - nodeMinimumV + UV_INTERSECTION_EPSILON);

    if (minimumTileV > maximumTileV) {
      return false;
    }
  }

  const tileCount = (maximumTileU - minimumTileU + 1) * (maximumTileV - minimumTileV + 1);

  // Pathological UVs can cross hundreds of repeated tiles. Treating those
  // nodes conservatively avoids an unbounded per-face search; ordinary seams
  // and authored repeats still take the exact intersection path below.
  if (tileCount > MAX_PERIODIC_RECTANGLE_COPIES) {
    return true;
  }

  for (let tileV = minimumTileV; tileV <= maximumTileV; tileV++) {
    const minimumV = map.wrapT
      ? nodeMinimumV + tileV
      : (startY === 0 ? primitiveMinimumV : nodeMinimumV);
    const maximumV = map.wrapT
      ? nodeMaximumV + tileV
      : (endY === map.height ? primitiveMaximumV : nodeMaximumV);

    if (maximumV < primitiveMinimumV - UV_INTERSECTION_EPSILON
      || minimumV > primitiveMaximumV + UV_INTERSECTION_EPSILON) {
      continue;
    }

    for (let tileU = minimumTileU; tileU <= maximumTileU; tileU++) {
      const minimumU = map.wrapS
        ? nodeMinimumU + tileU
        : (startX === 0 ? primitiveMinimumU : nodeMinimumU);
      const maximumU = map.wrapS
        ? nodeMaximumU + tileU
        : (endX === map.width ? primitiveMaximumU : nodeMaximumU);

      if (maximumU >= primitiveMinimumU - UV_INTERSECTION_EPSILON
        && minimumU <= primitiveMaximumU + UV_INTERSECTION_EPSILON
        && primitiveIntersectsRectangle(
          triangle,
          u0,
          v0,
          u1,
          v1,
          u2,
          v2,
          minimumU,
          maximumU,
          minimumV,
          maximumV,
        )) {
        return true;
      }
    }
  }

  return false;
}

function maximumMapImportanceInPrimitive(
  map: StlScalarMap | null,
  scratch: ImportanceQueryScratch,
  triangle: boolean,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2 = u1,
  v2 = v1,
): number {
  if (!map || !Number.isFinite(u0) || !Number.isFinite(v0)
    || !Number.isFinite(u1) || !Number.isFinite(v1)
    || !Number.isFinite(u2) || !Number.isFinite(v2)) {
    return 0;
  }

  const levels = mapImportanceLevels(map);

  if (levels.length === 0) {
    return 0;
  }

  const topLevelIndex = levels.length - 1;
  const levelIndices = scratch.levelIndices;
  const xs = scratch.xs;
  const ys = scratch.ys;
  let stackLength = 1;
  let maximum = 0;

  levelIndices[0] = topLevelIndex;
  xs[0] = 0;
  ys[0] = 0;

  while (stackLength > 0 && maximum < 255) {
    stackLength -= 1;

    const levelIndex = levelIndices[stackLength];
    const x = xs[stackLength];
    const y = ys[stackLength];
    const level = levels[levelIndex];
    const value = level.pixels[y * level.width + x];

    if (value <= maximum || !primitiveIntersectsMapNode(
      map,
      levelIndex,
      x,
      y,
      triangle,
      u0,
      v0,
      u1,
      v1,
      u2,
      v2,
    )) {
      continue;
    }

    if (levelIndex === 0) {
      maximum = value;
      continue;
    }

    const childLevelIndex = levelIndex - 1;
    const childLevel = levels[childLevelIndex];

    for (let offsetY = 0; offsetY < 2; offsetY++) {
      const childY = y * 2 + offsetY;

      if (childY >= childLevel.height) {
        continue;
      }

      for (let offsetX = 0; offsetX < 2; offsetX++) {
        const childX = x * 2 + offsetX;

        if (childX < childLevel.width
          && childLevel.pixels[childY * childLevel.width + childX] > maximum) {
          levelIndices[stackLength] = childLevelIndex;
          xs[stackLength] = childX;
          ys[stackLength] = childY;
          stackLength += 1;
        }
      }
    }
  }

  return maximum / 255;
}

function hasMapImportance(map: StlScalarMap | null): boolean {
  const importanceMap = <ImportanceScalarMap | null>map;

  return Boolean(importanceMap && importanceMap.importancePixels
    && importanceMap.importancePixels.length === importanceMap.width * importanceMap.height);
}

function vertexUv(geoset: DetailedGeoset, vertex: number, axis: number): number {
  return geoset.hasUvs ? geoset.uvs[vertex * 2 + axis] : 0;
}

function detailedFaceImportance(
  geoset: DetailedGeoset,
  scratch: ImportanceQueryScratch,
  a: number,
  b: number,
  c: number,
): number {
  if (!geoset.hasUvs || !geoset.hasImportance) {
    return 0;
  }

  const u0 = vertexUv(geoset, a, 0);
  const v0 = vertexUv(geoset, a, 1);
  const u1 = vertexUv(geoset, b, 0);
  const v1 = vertexUv(geoset, b, 1);
  const u2 = vertexUv(geoset, c, 0);
  const v2 = vertexUv(geoset, c, 1);

  return Math.max(
    maximumMapImportanceInPrimitive(geoset.relief, scratch, true, u0, v0, u1, v1, u2, v2),
    maximumMapImportanceInPrimitive(geoset.coverage, scratch, true, u0, v0, u1, v1, u2, v2),
  );
}

function detailedEdgeTexelDemand(geoset: DetailedGeoset, vertexA: number, vertexB: number): number {
  return Math.max(
    edgeMapTexels(geoset, geoset.relief, vertexA, vertexB),
    edgeMapTexels(geoset, geoset.coverage, vertexA, vertexB),
  );
}

function detailedDirectEdgeImportance(
  geoset: DetailedGeoset,
  scratch: ImportanceQueryScratch,
  vertexA: number,
  vertexB: number,
): number {
  if (!geoset.hasImportance) {
    return 0;
  }

  const u0 = vertexUv(geoset, vertexA, 0);
  const v0 = vertexUv(geoset, vertexA, 1);
  const u1 = vertexUv(geoset, vertexB, 0);
  const v1 = vertexUv(geoset, vertexB, 1);
  return Math.max(
    maximumMapImportanceInPrimitive(geoset.relief, scratch, false, u0, v0, u1, v1),
    maximumMapImportanceInPrimitive(geoset.coverage, scratch, false, u0, v0, u1, v1),
  );
}

interface RefinementFamily {
  key: number;
  occurrences: number[];
  score: number;
  targetTier: number;
}

interface RefinementFamilies {
  families: RefinementFamily[];
  maximumCoreTexelDemand: number;
  maximumSupportTexelDemand: number;
  maximumTexelDemand: number;
  scoredOccurrences: number;
  triangleCount: number;
}

function refinementFamilies(geosets: DetailedGeoset[], scratch: ImportanceQueryScratch): RefinementFamilies {
  const familyMap = new Map<number, RefinementFamily>();
  let triangleOffset = 0;
  let maximumCoreTexelDemand = 0;
  let maximumSupportTexelDemand = 0;
  let maximumTexelDemand = 0;
  let scoredOccurrences = 0;

  for (const geoset of geosets) {
    const faces = geoset.refinedFaces;

    for (let face = 0; face + 2 < faces.length; face += 3) {
      const localTriangle = Math.floor(face / 3);
      const globalTriangle = triangleOffset + localTriangle;
      let faceImportance = geoset.faceImportances[localTriangle];

      if (!Number.isFinite(faceImportance)) {
        faceImportance = detailedFaceImportance(geoset, scratch, faces[face], faces[face + 1], faces[face + 2]);
        geoset.faceImportances[localTriangle] = faceImportance;
      }
      const demand0 = detailedEdgeTexelDemand(geoset, faces[face], faces[face + 1]);
      const demand1 = detailedEdgeTexelDemand(geoset, faces[face + 1], faces[face + 2]);
      const demand2 = detailedEdgeTexelDemand(geoset, faces[face + 2], faces[face]);
      let longestEdge = demand1 > demand0 ? 1 : 0;

      if (demand2 > (longestEdge === 0 ? demand0 : demand1)) {
        longestEdge = 2;
      }

      for (let edge = 0; edge < 3; edge++) {
        const vertexA = faces[face + edge];
        const vertexB = faces[face + (edge + 1) % 3];
        const texelDemand = edge === 0 ? demand0 : (edge === 1 ? demand1 : demand2);
        // A segment is contained by its face, so it cannot exceed the face's
        // maximum. Only run the more specific segment query when its result
        // can still activate one of the pitch tiers.
        const canActivateCoreTarget = faceImportance >= CORE_IMPORTANCE_THRESHOLD
          && texelDemand > CORE_TARGET_TEXEL_PITCH;
        const canActivateSupportTarget = faceImportance >= SUPPORT_IMPORTANCE_THRESHOLD
          && texelDemand > SUPPORT_TARGET_TEXEL_PITCH;
        const directEdgeImportance = edge !== longestEdge
          && (canActivateCoreTarget || canActivateSupportTarget)
          ? detailedDirectEdgeImportance(geoset, scratch, vertexA, vertexB)
          : 0;
        const edgeImportance = Math.max(faceImportance, directEdgeImportance);
        const targetImportance = Math.max(
          directEdgeImportance,
          edge === longestEdge ? faceImportance : 0,
        );
        const score = geoset.hasImportance
          ? texelDemand * (BACKGROUND_IMPORTANCE_WEIGHT + edgeImportance * IMPORTANCE_SCORE_WEIGHT)
          : texelDemand;
        // An importance cell wholly inside a face cannot intersect an edge
        // yet. Bisect that face's longest UV edge to expose it, while also
        // splitting any edge that directly crosses the confirmed support.
        let targetTier = 0;

        if (targetImportance >= CORE_IMPORTANCE_THRESHOLD && texelDemand > CORE_TARGET_TEXEL_PITCH) {
          targetTier = 2;
        } else if (targetImportance >= SUPPORT_IMPORTANCE_THRESHOLD
          && texelDemand > SUPPORT_TARGET_TEXEL_PITCH) {
          targetTier = 1;
        }

        if (targetImportance >= CORE_IMPORTANCE_THRESHOLD) {
          maximumCoreTexelDemand = Math.max(maximumCoreTexelDemand, texelDemand);
        }

        if (targetImportance >= SUPPORT_IMPORTANCE_THRESHOLD) {
          maximumSupportTexelDemand = Math.max(maximumSupportTexelDemand, texelDemand);
        }

        if (score > 0) {
          const key = pairedVertexKey(geoset.weldIds[vertexA], geoset.weldIds[vertexB]);
          let family = familyMap.get(key);

          if (!family) {
            family = { key, occurrences: [], score: 0, targetTier: 0 };
            familyMap.set(key, family);
          }

          // Four leaves one spare low bit while retaining an exact integer for
          // every practical triangle count. Decode with /4 and %4 below.
          family.occurrences.push(globalTriangle * 4 + edge);
          family.score = Math.max(family.score, score);
          family.targetTier = Math.max(family.targetTier, targetTier);
          maximumTexelDemand = Math.max(maximumTexelDemand, texelDemand);
          scoredOccurrences += 1;
        }
      }
    }

    triangleOffset += Math.floor(faces.length / 3);
  }

  return {
    families: Array.from(familyMap.values()),
    maximumCoreTexelDemand,
    maximumSupportTexelDemand,
    maximumTexelDemand,
    scoredOccurrences,
    triangleCount: triangleOffset,
  };
}

function appendMidpoint(
  geoset: DetailedGeoset,
  vertexA: number,
  vertexB: number,
  smoothFactor: number,
  weldMidpoints: Map<number, number>,
  nextWeldId: { value: number },
): number {
  const edgeKey = pairedVertexKey(vertexA, vertexB);
  const cached = geoset.midpointVertices.get(edgeKey);

  if (cached !== undefined) {
    return cached;
  }

  const vertex = Math.floor(geoset.baseVertices.length / 3);
  const offsetA = vertexA * 3;
  const offsetB = vertexB * 3;
  let px = (geoset.baseVertices[offsetA] + geoset.baseVertices[offsetB]) * 0.5;
  let py = (geoset.baseVertices[offsetA + 1] + geoset.baseVertices[offsetB + 1]) * 0.5;
  let pz = (geoset.baseVertices[offsetA + 2] + geoset.baseVertices[offsetB + 2]) * 0.5;

  if (smoothFactor > 0) {
    const ax = geoset.baseVertices[offsetA];
    const ay = geoset.baseVertices[offsetA + 1];
    const az = geoset.baseVertices[offsetA + 2];
    const bx = geoset.baseVertices[offsetB];
    const by = geoset.baseVertices[offsetB + 1];
    const bz = geoset.baseVertices[offsetB + 2];
    const distanceA = (px - ax) * geoset.normals[offsetA]
      + (py - ay) * geoset.normals[offsetA + 1]
      + (pz - az) * geoset.normals[offsetA + 2];
    const distanceB = (px - bx) * geoset.normals[offsetB]
      + (py - by) * geoset.normals[offsetB + 1]
      + (pz - bz) * geoset.normals[offsetB + 2];
    const smoothX = (px - geoset.normals[offsetA] * distanceA
      + px - geoset.normals[offsetB] * distanceB) * 0.5;
    const smoothY = (py - geoset.normals[offsetA + 1] * distanceA
      + py - geoset.normals[offsetB + 1] * distanceB) * 0.5;
    const smoothZ = (pz - geoset.normals[offsetA + 2] * distanceA
      + pz - geoset.normals[offsetB + 2] * distanceB) * 0.5;

    px += (smoothX - px) * smoothFactor;
    py += (smoothY - py) * smoothFactor;
    pz += (smoothZ - pz) * smoothFactor;
  }

  geoset.baseVertices.push(px, py, pz);

  let nx = geoset.normals[offsetA] + geoset.normals[offsetB];
  let ny = geoset.normals[offsetA + 1] + geoset.normals[offsetB + 1];
  let nz = geoset.normals[offsetA + 2] + geoset.normals[offsetB + 2];
  const normalLength = Math.hypot(nx, ny, nz);

  if (normalLength > 1e-8) {
    nx /= normalLength;
    ny /= normalLength;
    nz /= normalLength;
  } else {
    nx = geoset.normals[offsetA];
    ny = geoset.normals[offsetA + 1];
    nz = geoset.normals[offsetA + 2];
  }

  geoset.normals.push(nx, ny, nz);

  if (geoset.hasUvs) {
    const uvA = vertexA * 2;
    const uvB = vertexB * 2;

    geoset.uvs.push(
      (geoset.uvs[uvA] + geoset.uvs[uvB]) * 0.5,
      (geoset.uvs[uvA + 1] + geoset.uvs[uvB + 1]) * 0.5,
    );
  }

  const weldEdgeKey = pairedVertexKey(geoset.weldIds[vertexA], geoset.weldIds[vertexB]);
  let weldId = weldMidpoints.get(weldEdgeKey);

  if (weldId === undefined) {
    weldId = nextWeldId.value++;
    weldMidpoints.set(weldEdgeKey, weldId);
  }

  geoset.weldIds.push(weldId);
  geoset.midpointVertices.set(edgeKey, vertex);
  return vertex;
}

function appendRefinedFace(
  faces: number[],
  faceImportances: number[],
  a: number,
  b: number,
  c: number,
  importance = Number.NaN,
): void {
  faces.push(a, b, c);
  faceImportances.push(importance);
}

function refineMarkedFaces(
  geosets: DetailedGeoset[],
  marks: Uint8Array,
  smoothFactor: number,
  weldMidpoints: Map<number, number>,
  nextWeldId: { value: number },
): void {
  let triangleOffset = 0;

  for (const geoset of geosets) {
    const sourceFaces = geoset.refinedFaces;
    const sourceFaceImportances = geoset.faceImportances;
    const refinedFaces: number[] = [];
    const refinedFaceImportances: number[] = [];

    for (let face = 0; face + 2 < sourceFaces.length; face += 3) {
      const localTriangle = Math.floor(face / 3);
      const mark = marks[triangleOffset + localTriangle];
      const a = sourceFaces[face];
      const b = sourceFaces[face + 1];
      const c = sourceFaces[face + 2];
      const ab = mark & 1 ? appendMidpoint(geoset, a, b, smoothFactor, weldMidpoints, nextWeldId) : -1;
      const bc = mark & 2 ? appendMidpoint(geoset, b, c, smoothFactor, weldMidpoints, nextWeldId) : -1;
      const ca = mark & 4 ? appendMidpoint(geoset, c, a, smoothFactor, weldMidpoints, nextWeldId) : -1;

      if (mark === 0) {
        appendRefinedFace(refinedFaces, refinedFaceImportances, a, b, c, sourceFaceImportances[localTriangle]);
      } else if (mark === 1) {
        appendRefinedFace(refinedFaces, refinedFaceImportances, a, ab, c);
        appendRefinedFace(refinedFaces, refinedFaceImportances, ab, b, c);
      } else if (mark === 2) {
        appendRefinedFace(refinedFaces, refinedFaceImportances, b, bc, a);
        appendRefinedFace(refinedFaces, refinedFaceImportances, bc, c, a);
      } else if (mark === 4) {
        appendRefinedFace(refinedFaces, refinedFaceImportances, c, ca, b);
        appendRefinedFace(refinedFaces, refinedFaceImportances, ca, a, b);
      } else if (mark === 3) {
        appendRefinedFace(refinedFaces, refinedFaceImportances, b, bc, ab);
        appendRefinedFace(refinedFaces, refinedFaceImportances, a, ab, c);
        appendRefinedFace(refinedFaces, refinedFaceImportances, ab, bc, c);
      } else if (mark === 6) {
        appendRefinedFace(refinedFaces, refinedFaceImportances, c, ca, bc);
        appendRefinedFace(refinedFaces, refinedFaceImportances, b, bc, a);
        appendRefinedFace(refinedFaces, refinedFaceImportances, bc, ca, a);
      } else if (mark === 5) {
        appendRefinedFace(refinedFaces, refinedFaceImportances, a, ab, ca);
        appendRefinedFace(refinedFaces, refinedFaceImportances, c, ca, b);
        appendRefinedFace(refinedFaces, refinedFaceImportances, ca, ab, b);
      } else {
        appendRefinedFace(refinedFaces, refinedFaceImportances, a, ab, ca);
        appendRefinedFace(refinedFaces, refinedFaceImportances, ab, b, bc);
        appendRefinedFace(refinedFaces, refinedFaceImportances, ca, bc, c);
        appendRefinedFace(refinedFaces, refinedFaceImportances, ab, bc, ca);
      }
    }

    triangleOffset += Math.floor(sourceFaces.length / 3);
    geoset.faceImportances = refinedFaceImportances;
    geoset.refinedFaces = refinedFaces;
  }
}

interface DetailedSubdivisionPlan {
  candidateTriangleCount: number;
  completeRefinementPasses: number;
  coreTexelPitch: number;
  featureBudgetLimited: boolean;
  maximumSubdivision: number;
  minimumSubdivision: number;
  refinementPasses: number;
  supportTexelPitch: number;
  texelPitch: number;
}

function planDetailedSubdivisions(
  geosets: DetailedGeoset[],
  requestedMaximumTriangles: number,
  requestedSmoothFactor: number,
): DetailedSubdivisionPlan {
  let baseTriangleCount = 0;
  const nextWeldId = { value: 0 };

  for (const geoset of geosets) {
    baseTriangleCount += Math.floor(geoset.refinedFaces.length / 3);

    for (const weldId of geoset.weldIds) {
      nextWeldId.value = Math.max(nextWeldId.value, weldId + 1);
    }
  }

  const maximumTriangles = Math.max(baseTriangleCount, Math.floor(requestedMaximumTriangles));
  const importanceScratch = new ImportanceQueryScratch();
  const weldMidpoints = new Map<number, number>();
  let completeRounds = 0;
  let rounds = 0;

  while (baseTriangleCount < maximumTriangles) {
    const refinement = refinementFamilies(geosets, importanceScratch);
    const remaining = maximumTriangles - refinement.triangleCount;

    if (remaining <= 0 || refinement.families.length === 0) {
      break;
    }

    // Confirmed feature cells get their requested sampling pitch before
    // ordinary normal-map tessellation competes for the remaining budget.
    refinement.families.sort((a, b) => b.targetTier - a.targetTier
      || b.score - a.score
      || a.key - b.key);

    const marks = new Uint8Array(refinement.triangleCount);
    const activeTargetTier = refinement.families.length > 0 ? refinement.families[0].targetTier : 0;
    let selectedOccurrences = 0;

    for (const family of refinement.families) {
      // Refining neutral regions now must not spend the capacity needed to
      // expose important child faces in the next round. Finish the confirmed
      // feature pitch as a separate phase, then fill the leftover budget.
      if (activeTargetTier > 0 && family.targetTier < activeTargetTier) {
        break;
      }

      const cost = family.occurrences.length;

      if (cost <= remaining - selectedOccurrences) {
        selectedOccurrences += cost;

        for (const occurrence of family.occurrences) {
          const edge = occurrence % 4;
          const triangle = Math.floor(occurrence / 4);

          marks[triangle] |= 1 << edge;
        }
      }
    }

    if (selectedOccurrences === 0) {
      break;
    }

    const smoothFactor = Math.max(0, Math.min(1, requestedSmoothFactor));

    refineMarkedFaces(geosets, marks, smoothFactor, weldMidpoints, nextWeldId);
    baseTriangleCount += selectedOccurrences;
    rounds += 1;

    if (selectedOccurrences === refinement.scoredOccurrences) {
      completeRounds += 1;
    }
  }

  const finalRefinement = refinementFamilies(geosets, importanceScratch);
  const coreTexelPitch = finalRefinement.maximumCoreTexelDemand;
  const supportTexelPitch = finalRefinement.maximumSupportTexelDemand;

  return {
    candidateTriangleCount: finalRefinement.triangleCount,
    completeRefinementPasses: completeRounds,
    coreTexelPitch,
    featureBudgetLimited: coreTexelPitch > CORE_TARGET_TEXEL_PITCH + UV_INTERSECTION_EPSILON
      || supportTexelPitch > SUPPORT_TARGET_TEXEL_PITCH + UV_INTERSECTION_EPSILON,
    maximumSubdivision: Math.pow(2, rounds),
    minimumSubdivision: Math.pow(2, completeRounds),
    refinementPasses: rounds,
    supportTexelPitch,
    texelPitch: finalRefinement.maximumTexelDemand || Number.POSITIVE_INFINITY,
  };
}

function detailedVertexPoint(
  geoset: DetailedGeoset,
  vertex: number,
  reliefDepth: number,
  invertRelief: boolean,
  out: Float32Array,
): void {
  const vertexOffset = vertex * 3;
  const uvOffset = vertex * 2;
  let px = geoset.baseVertices[vertexOffset];
  let py = geoset.baseVertices[vertexOffset + 1];
  let pz = geoset.baseVertices[vertexOffset + 2];
  let u = 0;
  let v = 0;

  if (geoset.hasUvs) {
    u = geoset.uvs[uvOffset];
    v = geoset.uvs[uvOffset + 1];
  }

  if (geoset.relief && reliefDepth !== 0) {
    const reliefScale = invertRelief ? -reliefDepth : reliefDepth;
    const height = sampleStlScalarMap(geoset.relief, u, v) * reliefScale;

    // This includes source-edge midpoints. Unlike the old boundary chord
    // workaround, real relief samples now continue across conforming faces.
    px += geoset.normals[vertexOffset] * height;
    py += geoset.normals[vertexOffset + 1] * height;
    pz += geoset.normals[vertexOffset + 2] * height;
  }

  out[0] = px;
  out[1] = py;
  out[2] = pz;
  out[3] = u;
  out[4] = v;
}

function detailedTriangleVisible(geoset: DetailedGeoset, a: Float32Array, b: Float32Array, c: Float32Array): boolean {
  if (!geoset.coverage) {
    return true;
  }

  const u = (a[3] + b[3] + c[3]) / 3;
  const v = (a[4] + b[4] + c[4]) / 3;

  return sampleStlScalarMap(geoset.coverage, u, v) >= 0.75;
}

function detailedTriangleNormal(a: Float32Array, b: Float32Array, c: Float32Array, out: Float32Array): boolean {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const lengthSquared = nx * nx + ny * ny + nz * nz;

  if (!Number.isFinite(a[0]) || !Number.isFinite(a[1]) || !Number.isFinite(a[2])
    || !Number.isFinite(b[0]) || !Number.isFinite(b[1]) || !Number.isFinite(b[2])
    || !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || !Number.isFinite(c[2])
    || !Number.isFinite(lengthSquared) || lengthSquared <= DEGENERATE_EPSILON) {
    return false;
  }

  const inverseLength = 1 / Math.sqrt(lengthSquared);

  out[0] = nx * inverseLength;
  out[1] = ny * inverseLength;
  out[2] = nz * inverseLength;
  return true;
}

function forEachDetailedTriangle(
  geoset: DetailedGeoset,
  options: DetailedPosedStlOptions,
  callback: (a: Float32Array, b: Float32Array, c: Float32Array) => void,
): void {
  const pointA = new Float32Array(5);
  const pointB = new Float32Array(5);
  const pointC = new Float32Array(5);
  const invertRelief = Boolean(options.invertRelief);
  const faces = geoset.refinedFaces;

  for (let face = 0; face + 2 < faces.length; face += 3) {
    detailedVertexPoint(geoset, faces[face], options.reliefDepth, invertRelief, pointA);
    detailedVertexPoint(geoset, faces[face + 1], options.reliefDepth, invertRelief, pointB);
    detailedVertexPoint(geoset, faces[face + 2], options.reliefDepth, invertRelief, pointC);
    callback(pointA, pointB, pointC);
  }
}

/**
 * Tessellate the currently evaluated pose and convert decoded normal-map
 * slopes into actual STL relief. This is deliberately opt-in: normal maps do
 * not contain authored absolute height, so their reconstructed depth is an
 * approximation controlled by the caller.
 */
export function buildDetailedPosedStl(
  parser: MdlxModel,
  instance: MdxModelInstance,
  options: DetailedPosedStlOptions,
  header = 'mdx-m3-viewer detailed posed frame',
): DetailedPosedStlResult {
  const geosets: DetailedGeoset[] = [];
  let renderedGeosetIndex = 0;
  let baseTriangleCount = 0;
  let detailedGeosetCount = 0;
  let invalidSkinVertices = 0;
  const nextSourceWeldId = { value: 0 };

  for (const geoset of parser.geosets) {
    if (geoset.lod === 0 || geoset.lod === -1) {
      const geosetIndex = renderedGeosetIndex++;

      if (geoset.faceTypeGroups[0] === TRIANGLES && isGeosetVisible(instance, geosetIndex)) {
        const posed = poseGeosetVertices(geoset, instance);
        const detail = options.materialDetails.get(geoset.materialId);
        const uvs = geoset.uvSets[detail && detail.coordId !== undefined ? detail.coordId : 0] || new Float32Array();

        invalidSkinVertices += posed.invalidSkinVertices;
        baseTriangleCount += Math.floor(geoset.faces.length / 3);

        if (detail && detail.relief) {
          detailedGeosetCount += 1;
        }

        const detailedGeoset: DetailedGeoset = {
          baseVertices: Array.from(posed.vertices),
          coverage: detail && detail.coverage ? detail.coverage : null,
          faceImportances: new Array(Math.floor(geoset.faces.length / 3)).fill(Number.NaN),
          faces: geoset.faces,
          hasImportance: hasMapImportance(detail && detail.relief ? detail.relief : null)
            || hasMapImportance(detail && detail.coverage ? detail.coverage : null),
          hasUvs: uvs.length >= (geoset.vertices.length / 3) * 2,
          materialId: geoset.materialId,
          midpointVertices: new Map<number, number>(),
          normals: Array.from(poseGeosetNormals(geoset, instance)),
          refinedFaces: Array.from(geoset.faces),
          relief: detail && detail.relief ? detail.relief : null,
          uvs: Array.from(uvs),
          vertices: posed.vertices,
          weldIds: sourceWeldIds(geoset.vertices, nextSourceWeldId),
        };

        geosets.push(detailedGeoset);
      }
    }
  }

  const subdivisionPlan = planDetailedSubdivisions(
    geosets,
    options.maximumTriangles,
    options.smoothFactor === undefined ? 1 : options.smoothFactor,
  );
  const normal = new Float32Array(3);
  let triangleCount = 0;
  let skippedTriangles = 0;
  let alphaCutTriangles = 0;

  for (const geoset of geosets) {
    forEachDetailedTriangle(geoset, options, (a, b, c) => {
      if (!detailedTriangleVisible(geoset, a, b, c)) {
        alphaCutTriangles += 1;
      } else if (detailedTriangleNormal(a, b, c, normal)) {
        triangleCount += 1;
      } else {
        skippedTriangles += 1;
      }
    });
  }

  const buffer = new ArrayBuffer(STL_HEADER_BYTES + STL_COUNT_BYTES + triangleCount * TRIANGLE_BYTES);
  const view = new DataView(buffer);

  writeHeader(view, header);
  view.setUint32(STL_HEADER_BYTES, triangleCount, true);

  let offset = STL_HEADER_BYTES + STL_COUNT_BYTES;

  for (const geoset of geosets) {
    forEachDetailedTriangle(geoset, options, (a, b, c) => {
      if (detailedTriangleVisible(geoset, a, b, c) && detailedTriangleNormal(a, b, c, normal)) {
        for (let axis = 0; axis < 3; axis++) {
          view.setFloat32(offset, normal[axis], true);
          offset += 4;
        }

        for (let pointIndex = 0; pointIndex < 3; pointIndex++) {
          const point = pointIndex === 0 ? a : (pointIndex === 1 ? b : c);

          for (let axis = 0; axis < 3; axis++) {
            view.setFloat32(offset, point[axis], true);
            offset += 4;
          }
        }

        view.setUint16(offset, 0, true);
        offset += 2;
      }
    });
  }

  return {
    alphaCutTriangles,
    baseTriangleCount,
    buffer,
    candidateTriangleCount: subdivisionPlan.candidateTriangleCount,
    completeRefinementPasses: subdivisionPlan.completeRefinementPasses,
    detailedGeosetCount,
    coreTexelPitch: subdivisionPlan.coreTexelPitch,
    featureBudgetLimited: subdivisionPlan.featureBudgetLimited,
    geosetTriangleCounts: geosets.map((geoset) => Math.floor(geoset.refinedFaces.length / 3)),
    geosetCount: geosets.length,
    invalidSkinVertices,
    minimumSubdivision: subdivisionPlan.minimumSubdivision,
    refinementPasses: subdivisionPlan.refinementPasses,
    skippedTriangles,
    subdivision: subdivisionPlan.maximumSubdivision,
    supportTexelPitch: subdivisionPlan.supportTexelPitch,
    texelPitch: subdivisionPlan.texelPitch,
    triangleCount,
  };
}
