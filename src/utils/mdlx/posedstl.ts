import type MdlxGeoset from '../../parsers/mdlx/geoset';
import type MdlxModel from '../../parsers/mdlx/model';
import type MdxModel from '../../viewer/handlers/mdx/model';
import type MdxModelInstance from '../../viewer/handlers/mdx/modelinstance';
import { buildHdSkinBonePalette, resolveHdSkinBoneIndex } from './hdskin';
import { sampleStlScalarMap, StlScalarMap } from './stldetail';
import { broadOpenSheetFaceMask, reinforceLocalWallThickness } from './stllocalthickness';
import { smoothStlRelief } from './stlsmoothing';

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
const SOURCE_CREASE_COSINE = 0.8191520442889918; // cos(35 degrees)
const SOURCE_EXTREME_CREASE_COSINE = 0.25881904510252074; // cos(75 degrees)
const MAXIMUM_CURVED_MIDPOINT_RATIO = 0.1;
const POSED_HEIGHT_EPSILON = 1e-7;
const ADAPTIVE_CURVATURE_ERROR_MM = 0.01;
const ADAPTIVE_CURVATURE_MAXIMUM_PASSES = 2;
const ADAPTIVE_CURVATURE_MAXIMUM_GROWTH_RATIO = 0.5;
const ADAPTIVE_CURVATURE_MICROBATCH_MAXIMUM_EDGES = 512;
const ADAPTIVE_CURVATURE_MICROBATCH_MAXIMUM_GROWTH_RATIO = 0.05;
const COMPONENT_FAIRNESS_MAXIMUM_GROWTH_RATIO = 0.05;
const COMPONENT_FAIRNESS_SMALL_COMPONENT_TRIANGLES = 8192;
const COMPONENT_FAIRNESS_LAMBDA = 0.42;
const COMPONENT_FAIRNESS_MU = -0.10;
const COMPONENT_FAIRNESS_RELAXATION_PAIRS = 2;
const COMPONENT_FAIRNESS_MAXIMUM_DISPLACEMENT_MM = 0.025;
const COMPONENT_FAIRNESS_MAXIMUM_EDGE_DISPLACEMENT_RATIO = 0.15;
const COMPONENT_FAIRNESS_MAXIMUM_P90_ANGLE_DEGREES = 2;
const COVERAGE_ALPHA_THRESHOLD = 0.75;
const LARGE_SURFACE_FAIRNESS_MINIMUM_FACES = 256;
const LARGE_SURFACE_FAIRNESS_MAXIMUM_PATCHES = 64;
// x64 subdivision makes the local edges very small. A 20% edge cap left
// visible source bands on rounded character parts even though the export had
// ample polygons. Keep the physical motion modest, but allow organic regions
// such as limbs and bone ornaments to use enough of those tiny edges to fair.
const LARGE_SURFACE_FAIRNESS_MAXIMUM_DISPLACEMENT_MM = 0.15;
const LARGE_SURFACE_FAIRNESS_MAXIMUM_EDGE_DISPLACEMENT_RATIO = 0.30;
const LARGE_SURFACE_FAIRNESS_RELAXATION_PAIRS = 5;
// Reserve the slightly stronger pass for genuinely broad torso/limb patches.
// At Resin x64 this corresponds to at least 256 source triangles, keeping
// faces, fingers, cloth edges, and other compact parts on the standard organic
// profile above while covering broad torso panels and large bone ornaments.
const LARGE_SURFACE_FAIRNESS_VERY_LARGE_MINIMUM_FACES = 16384;
const LARGE_SURFACE_FAIRNESS_VERY_LARGE_MAXIMUM_DISPLACEMENT_MM = 0.18;
const LARGE_SURFACE_FAIRNESS_VERY_LARGE_MAXIMUM_EDGE_DISPLACEMENT_RATIO = 0.35;
const LARGE_SURFACE_FAIRNESS_VERY_LARGE_RELAXATION_PAIRS = 5;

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
  hasBackgroundDetail: boolean;
  hasImportance: boolean;
  hasUvs: boolean;
  materialId: number;
  midpointVertices: Map<number, number>;
  normals: number[];
  protectedEdges: Set<number>;
  protectedVertices: number[];
  refinedFaces: number[];
  relief: StlScalarMap | null;
  rigidVertices: number[];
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
  baseSubdivisionPasses?: number;
  invertRelief?: boolean;
  materialDetails: Map<number, PosedStlSurfaceDetail>;
  maximumTriangles: number;
  printFinalHeightMm?: number;
  printBroadSheetThicknessMm?: number;
  printMinimumThicknessMm?: number;
  printSheetThicknessMm?: number;
  refinementMaximumTriangles?: number;
  reliefDepth: number;
  smoothFactor?: number;
  smoothingPasses?: number;
}

/** Internal STL serialization controls used by the background solid-union pass. */
export interface DetailedPosedStlSerializationOptions {
  includeComponentIds?: boolean;
  unscaled?: boolean;
}

export interface DetailedPosedStlResult extends PosedStlResult {
  adaptiveCurvatureAddedTriangles: number;
  adaptiveCurvatureCandidateEdges: number;
  adaptiveCurvatureLimited: boolean;
  adaptiveCurvaturePasses: number;
  adaptiveCurvatureRefinedEdges: number;
  alphaSplitBoundaryVertices: number;
  alphaCutTriangles: number;
  baseTriangleCount: number;
  baseSubdivisionLimited: boolean;
  baseSubdivisionPasses: number;
  baseSubdividedTriangleCount: number;
  candidateTriangleCount: number;
  completeRefinementPasses: number;
  componentFairnessAddedTriangles: number;
  componentFairnessBendingEnergyAfter: number;
  componentFairnessBendingEnergyBefore: number;
  componentFairnessCandidateComponents: number;
  componentFairnessLimited: boolean;
  componentFairnessMaximumDisplacement: number;
  componentFairnessMaximumDisplacementMm: number;
  componentFairnessMovedVertices: number;
  componentFairnessParentEdges: number;
  componentFairnessRefinedComponents: number;
  coreTexelPitch: number;
  detailedGeosetCount: number;
  featureBudgetLimited: boolean;
  geosetTriangleCounts: number[];
  largeSurfaceFairnessBendingEnergyAfter: number;
  largeSurfaceFairnessBendingEnergyBefore: number;
  largeSurfaceFairnessCandidatePatches: number;
  largeSurfaceFairnessMaximumDisplacement: number;
  largeSurfaceFairnessMaximumDisplacementMm: number;
  largeSurfaceFairnessMovedVertices: number;
  largeSurfaceFairnessRelaxedPatches: number;
  minimumSubdivision: number;
  posedHeight: number;
  printFinalHeightMm: number;
  printBroadSheetThickness: number;
  printBroadSheetThicknessMm: number;
  printMinimumThickness: number;
  printMinimumThicknessMm: number;
  printSheetThickness: number;
  printSheetThicknessMm: number;
  printPrepAddedTriangles: number;
  printPrepAmbiguousComponents: number;
  printPrepBroadOpenComponents: number;
  printPrepRemovedNestedInteriorComponents: number;
  printPrepRemovedNestedInteriorTriangles: number;
  printPrepSealedOpenVolumeComponents: number;
  printPrepSealedOpenVolumeCapTriangles: number;
  printPrepThickenedOpenSheetComponents: number;
  printPrepAttenuatedLocalAdjustmentComponents: number;
  printPrepAttenuatedThinFacePairs: number;
  printPrepAdjustedLocalComponents: number;
  printPrepAdjustedThinFacePairs: number;
  printPrepCapLimitedComponents: number;
  printPrepComponentCount: number;
  printPrepCreaseSplitComponents: number;
  printPrepCreaseSplitEdges: number;
  printPrepCreaseSplitPatches: number;
  printPrepFailedLocalRepairComponents: number;
  printPrepFailedLocalThinFacePairs: number;
  printPrepHitSamples: number;
  printPrepLimited: boolean;
  printPrepLocalThinFacePairs: number;
  printPrepLocalThinFaces: number;
  printPrepMaximumDisplacement: number;
  printPrepMaximumDisplacementMm: number;
  printPrepMiterLimitedComponents: number;
  printPrepMiterLimitedFaces: number;
  printPrepMiterLimitedWeldVertices: number;
  printPrepMovedWeldVertices: number;
  printPrepNonManifoldComponents: number;
  printPrepRecoveredEdgeFans: number;
  printPrepReorientedOpenComponents: number;
  printPrepReorientedOpenFaces: number;
  printPrepSolidifiedOpenComponents: number;
  printPrepTestedSamples: number;
  printScale: number;
  refinementPasses: number;
  smoothedGeosetCount: number;
  smoothedVertexCount: number;
  smoothingPasses: number;
  solidUnionApplied: boolean;
  solidUnionAttachmentConnectors: number;
  solidUnionInputComponents: number;
  solidUnionInputTriangles: number;
  solidUnionOutputTriangles: number;
  solidUnionRepairedComponents: number;
  solidUnionRepairedInputTriangles: number;
  solidUnionVolumeMm3: number;
  sourceCoincidentTriangles: number;
  sourceDegenerateTriangles: number;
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
    const bonePalette = buildHdSkinBonePalette(geoset);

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
          const bone = resolveHdSkinBoneIndex(bonePalette, skin[skinOffset + influence]);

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
    const bonePalette = buildHdSkinBonePalette(geoset);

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
          const bone = resolveHdSkinBoneIndex(bonePalette, skin[skinOffset + influence]);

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

function triangleNormal(
  vertices: ArrayLike<number>,
  faces: ArrayLike<number>,
  faceOffset: number,
  out: Float32Array,
): boolean {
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

function validPosedSourceFaces(
  faces: ArrayLike<number>,
  vertices: ArrayLike<number>,
  removeCoincidentFaces = false,
): { coincidentTriangles: number; faces: number[]; skippedTriangles: number } {
  const validFaces: number[] = [];
  const normal = new Float32Array(3);
  const positionalFaces = new Set<string>();
  let coincidentTriangles = 0;
  let skippedTriangles = 0;

  for (let face = 0; face + 2 < faces.length; face += 3) {
    if (triangleNormal(vertices, faces, face, normal)) {
      if (removeCoincidentFaces) {
        const positions = [0, 1, 2].map((corner) => {
          const offset = Math.floor(faces[face + corner]) * 3;

          return `${vertices[offset]},${vertices[offset + 1]},${vertices[offset + 2]}`;
        }).sort();
        const key = positions.join('|');

        // Two-sided Warcraft surfaces are often authored as coincident copies
        // with reversed winding. They are useful to a rasterizer but are the
        // same physical triangle in an STL. Keeping both creates four-use
        // edges, and subdivision multiplies that defect into hundreds of
        // thousands of non-manifold triangles. Retain one geometric face;
        // print preparation will give an open surface its real back and rim.
        if (positionalFaces.has(key)) {
          coincidentTriangles += 1;
          continue;
        }
        positionalFaces.add(key);
      }
      validFaces.push(faces[face], faces[face + 1], faces[face + 2]);
    } else {
      skippedTriangles += 1;
    }
  }

  return { coincidentTriangles, faces: validFaces, skippedTriangles };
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

interface SourceEdgeOccurrence {
  a: number;
  b: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  opposite: number;
  validNormal: boolean;
}

interface SourceEdgeInfo {
  hard: boolean;
  occurrences: SourceEdgeOccurrence[];
  weldA: number;
  weldB: number;
}

function compatibleSourceSeamEndpoint(
  vertices: Float32Array,
  normals: Float32Array,
  vertexA: number,
  vertexB: number,
  positionTolerance: number,
): boolean {
  const offsetA = vertexA * 3;
  const offsetB = vertexB * 3;
  const dx = vertices[offsetA] - vertices[offsetB];
  const dy = vertices[offsetA + 1] - vertices[offsetB + 1];
  const dz = vertices[offsetA + 2] - vertices[offsetB + 2];

  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)
    || Math.hypot(dx, dy, dz) > positionTolerance) {
    return false;
  }

  const normalAx = normals[offsetA];
  const normalAy = normals[offsetA + 1];
  const normalAz = normals[offsetA + 2];
  const normalBx = normals[offsetB];
  const normalBy = normals[offsetB + 1];
  const normalBz = normals[offsetB + 2];
  const normalLengthA = Math.hypot(normalAx, normalAy, normalAz);
  const normalLengthB = Math.hypot(normalBx, normalBy, normalBz);

  return Number.isFinite(normalLengthA) && normalLengthA > 1e-8
    && Number.isFinite(normalLengthB) && normalLengthB > 1e-8
    && (normalAx * normalBx + normalAy * normalBy + normalAz * normalBz)
      / (normalLengthA * normalLengthB) >= SOURCE_CREASE_COSINE;
}

function occurrenceVertexAtWeld(
  occurrence: SourceEdgeOccurrence,
  weldId: number,
  weldIds: number[],
): number {
  return weldIds[occurrence.a] === weldId ? occurrence.a : occurrence.b;
}

function sourceProtectedTopology(
  faces: ArrayLike<number>,
  vertices: Float32Array,
  normals: Float32Array,
  weldIds: number[],
): {
  edges: Set<number>;
  rigidVertices: number[];
  vertices: number[];
} {
  const edgeInfo = new Map<number, SourceEdgeInfo>();
  const protectedEdges = new Set<number>();
  const protectedVertices = new Array(Math.floor(vertices.length / 3)).fill(0);
  const rigidVertices = new Array(Math.floor(vertices.length / 3)).fill(0);

  for (let face = 0; face + 2 < faces.length; face += 3) {
    const a = faces[face];
    const b = faces[face + 1];
    const c = faces[face + 2];
    const offsetA = a * 3;
    const offsetB = b * 3;
    const offsetC = c * 3;
    const abx = vertices[offsetB] - vertices[offsetA];
    const aby = vertices[offsetB + 1] - vertices[offsetA + 1];
    const abz = vertices[offsetB + 2] - vertices[offsetA + 2];
    const acx = vertices[offsetC] - vertices[offsetA];
    const acy = vertices[offsetC + 1] - vertices[offsetA + 1];
    const acz = vertices[offsetC + 2] - vertices[offsetA + 2];
    let normalX = aby * acz - abz * acy;
    let normalY = abz * acx - abx * acz;
    let normalZ = abx * acy - aby * acx;
    const normalLength = Math.hypot(normalX, normalY, normalZ);
    const validNormal = Number.isFinite(normalLength) && normalLength > 1e-8;

    if (validNormal) {
      normalX /= normalLength;
      normalY /= normalLength;
      normalZ /= normalLength;
    }

    const edgeVertices = [[a, b, c], [b, c, a], [c, a, b]];

    for (const [edgeA, edgeB, opposite] of edgeVertices) {
      const weldA = weldIds[edgeA];
      const weldB = weldIds[edgeB];
      const key = pairedVertexKey(weldA, weldB);
      const existing = edgeInfo.get(key);
      const occurrence = {
        a: edgeA,
        b: edgeB,
        normalX,
        normalY,
        normalZ,
        opposite,
        validNormal,
      };

      if (!existing) {
        edgeInfo.set(key, {
          hard: !validNormal,
          occurrences: [occurrence],
          weldA,
          weldB,
        });
      } else {
        const first = existing.occurrences[0];

        existing.occurrences.push(occurrence);

        if (!validNormal || !first.validNormal
          || first.normalX * normalX + first.normalY * normalY + first.normalZ * normalZ
            < SOURCE_EXTREME_CREASE_COSINE) {
          existing.hard = true;
        }
      }
    }
  }

  for (const [key, edge] of edgeInfo) {
    const occurrences = edge.occurrences;
    const first = occurrences[0];
    const second = occurrences[1];
    const firstOppositeWeld = first ? weldIds[first.opposite] : -1;
    const secondOppositeWeld = second ? weldIds[second.opposite] : -1;
    const isolatedCardDiagonal = occurrences.length === 2
      && firstOppositeWeld !== secondOppositeWeld
      && edgeInfo.get(pairedVertexKey(edge.weldA, firstOppositeWeld))?.occurrences.length === 1
      && edgeInfo.get(pairedVertexKey(edge.weldB, firstOppositeWeld))?.occurrences.length === 1
      && edgeInfo.get(pairedVertexKey(edge.weldA, secondOppositeWeld))?.occurrences.length === 1
      && edgeInfo.get(pairedVertexKey(edge.weldB, secondOppositeWeld))?.occurrences.length === 1;
    let incompatibleSeam = false;

    if (occurrences.length === 2
      && pairedVertexKey(first.a, first.b) !== pairedVertexKey(second.a, second.b)) {
      const edgeLength = Math.hypot(
        vertices[first.a * 3] - vertices[first.b * 3],
        vertices[first.a * 3 + 1] - vertices[first.b * 3 + 1],
        vertices[first.a * 3 + 2] - vertices[first.b * 3 + 2],
      );
      const positionTolerance = Math.max(1, edgeLength) * 1e-5;

      for (const weldId of [edge.weldA, edge.weldB]) {
        incompatibleSeam = incompatibleSeam || !compatibleSourceSeamEndpoint(
          vertices,
          normals,
          occurrenceVertexAtWeld(first, weldId, weldIds),
          occurrenceVertexAtWeld(second, weldId, weldIds),
          positionTolerance,
        );
      }
    }

    if (occurrences.length !== 2 || edge.hard || incompatibleSeam || isolatedCardDiagonal) {
      for (const occurrence of occurrences) {
        protectedEdges.add(pairedVertexKey(occurrence.a, occurrence.b));
        protectedVertices[occurrence.a] = 1;
        protectedVertices[occurrence.b] = 1;
      }
    }

    if (isolatedCardDiagonal) {
      for (const occurrence of occurrences) {
        rigidVertices[occurrence.a] = 1;
        rigidVertices[occurrence.b] = 1;
        rigidVertices[occurrence.opposite] = 1;
      }
    }
  }

  return { edges: protectedEdges, rigidVertices, vertices: protectedVertices };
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
        const backgroundWeight = geoset.hasBackgroundDetail
          ? (geoset.hasImportance ? BACKGROUND_IMPORTANCE_WEIGHT : 1)
          : 0;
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

        // Coverage-only maps stop once their silhouette pitch is satisfied.
        // Relief maps retain a small background score because their slopes
        // need sampling across the entire printable surface.
        const score = texelDemand * (backgroundWeight
          + (geoset.hasBackgroundDetail || targetTier > 0
            ? edgeImportance * IMPORTANCE_SCORE_WEIGHT
            : 0));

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

interface WeldMidpointInfo {
  position: [number, number, number];
  synchronizePosition: boolean;
  weldId: number;
}

function appendMidpoint(
  geoset: DetailedGeoset,
  vertexA: number,
  vertexB: number,
  smoothFactor: number,
  weldMidpoints: Map<number, WeldMidpointInfo>,
  nextWeldId: { value: number },
): number {
  const edgeKey = pairedVertexKey(vertexA, vertexB);
  const cached = geoset.midpointVertices.get(edgeKey);

  if (cached !== undefined) {
    return cached;
  }

  const protectedEdge = geoset.protectedEdges.has(edgeKey)
    || Boolean(geoset.rigidVertices[vertexA] && geoset.rigidVertices[vertexB]);
  const vertex = Math.floor(geoset.baseVertices.length / 3);
  const offsetA = vertexA * 3;
  const offsetB = vertexB * 3;
  const weldEdgeKey = pairedVertexKey(geoset.weldIds[vertexA], geoset.weldIds[vertexB]);
  const sharedMidpoint = weldMidpoints.get(weldEdgeKey);
  const synchronizedMidpoint = sharedMidpoint && sharedMidpoint.synchronizePosition && !protectedEdge
    ? sharedMidpoint
    : undefined;
  let px = synchronizedMidpoint
    ? synchronizedMidpoint.position[0]
    : (geoset.baseVertices[offsetA] + geoset.baseVertices[offsetB]) * 0.5;
  let py = synchronizedMidpoint
    ? synchronizedMidpoint.position[1]
    : (geoset.baseVertices[offsetA + 1] + geoset.baseVertices[offsetB + 1]) * 0.5;
  let pz = synchronizedMidpoint
    ? synchronizedMidpoint.position[2]
    : (geoset.baseVertices[offsetA + 2] + geoset.baseVertices[offsetB + 2]) * 0.5;

  if (!synchronizedMidpoint && smoothFactor > 0 && !protectedEdge) {
    const ax = geoset.baseVertices[offsetA];
    const ay = geoset.baseVertices[offsetA + 1];
    const az = geoset.baseVertices[offsetA + 2];
    const bx = geoset.baseVertices[offsetB];
    const by = geoset.baseVertices[offsetB + 1];
    const bz = geoset.baseVertices[offsetB + 2];
    let normalAx = geoset.normals[offsetA];
    let normalAy = geoset.normals[offsetA + 1];
    let normalAz = geoset.normals[offsetA + 2];
    let normalBx = geoset.normals[offsetB];
    let normalBy = geoset.normals[offsetB + 1];
    let normalBz = geoset.normals[offsetB + 2];
    const normalLengthA = Math.hypot(normalAx, normalAy, normalAz);
    const normalLengthB = Math.hypot(normalBx, normalBy, normalBz);
    const edgeX = bx - ax;
    const edgeY = by - ay;
    const edgeZ = bz - az;
    const edgeLength = Math.hypot(edgeX, edgeY, edgeZ);

    if (Number.isFinite(normalLengthA) && normalLengthA > 1e-8
      && Number.isFinite(normalLengthB) && normalLengthB > 1e-8
      && Number.isFinite(edgeLength) && edgeLength > 1e-8) {
      normalAx /= normalLengthA;
      normalAy /= normalLengthA;
      normalAz /= normalLengthA;
      normalBx /= normalLengthB;
      normalBy /= normalLengthB;
      normalBz /= normalLengthB;

      const normalDot = normalAx * normalBx + normalAy * normalBy + normalAz * normalBz;

      if (normalDot > 0) {
        // Interpolating PN/Hermite midpoint. Unlike positional Laplacian
        // smoothing, this never moves an authored vertex or shrinks an open
        // character shell. Clamp noisy source normals to a small fraction of
        // the edge so malformed assets cannot produce spikes.
        const distanceA = edgeX * normalAx + edgeY * normalAy + edgeZ * normalAz;
        const distanceB = -edgeX * normalBx - edgeY * normalBy - edgeZ * normalBz;
        let correctionX = -0.125 * (normalAx * distanceA + normalBx * distanceB) * smoothFactor;
        let correctionY = -0.125 * (normalAy * distanceA + normalBy * distanceB) * smoothFactor;
        let correctionZ = -0.125 * (normalAz * distanceA + normalBz * distanceB) * smoothFactor;
        const correctionLength = Math.hypot(correctionX, correctionY, correctionZ);
        const maximumCorrection = edgeLength * MAXIMUM_CURVED_MIDPOINT_RATIO;

        if (Number.isFinite(correctionLength) && correctionLength > maximumCorrection) {
          const scale = maximumCorrection / correctionLength;

          correctionX *= scale;
          correctionY *= scale;
          correctionZ *= scale;
        }

        if (Number.isFinite(correctionX) && Number.isFinite(correctionY) && Number.isFinite(correctionZ)) {
          px += correctionX;
          py += correctionY;
          pz += correctionZ;
        }
      }
    }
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

  let weldId = sharedMidpoint ? sharedMidpoint.weldId : undefined;

  if (weldId === undefined) {
    weldId = nextWeldId.value++;
    weldMidpoints.set(weldEdgeKey, {
      position: [px, py, pz],
      synchronizePosition: !protectedEdge,
      weldId,
    });
  } else if (protectedEdge) {
    sharedMidpoint!.synchronizePosition = false;
  }

  geoset.weldIds.push(weldId);
  geoset.protectedVertices.push(protectedEdge ? 1 : 0);
  geoset.rigidVertices.push(geoset.rigidVertices[vertexA] && geoset.rigidVertices[vertexB] ? 1 : 0);

  if (protectedEdge) {
    geoset.protectedEdges.add(pairedVertexKey(vertexA, vertex));
    geoset.protectedEdges.add(pairedVertexKey(vertex, vertexB));
  }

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

function resetMidpointToChord(geoset: DetailedGeoset, midpoint: number, a: number, b: number): void {
  const midpointOffset = midpoint * 3;
  const offsetA = a * 3;
  const offsetB = b * 3;

  geoset.baseVertices[midpointOffset] = (geoset.baseVertices[offsetA] + geoset.baseVertices[offsetB]) * 0.5;
  geoset.baseVertices[midpointOffset + 1] = (geoset.baseVertices[offsetA + 1]
    + geoset.baseVertices[offsetB + 1]) * 0.5;
  geoset.baseVertices[midpointOffset + 2] = (geoset.baseVertices[offsetA + 2]
    + geoset.baseVertices[offsetB + 2]) * 0.5;
}

function triangleOrientationAgainst(
  vertices: number[],
  a: number,
  b: number,
  c: number,
  referenceX: number,
  referenceY: number,
  referenceZ: number,
): number {
  const offsetA = a * 3;
  const offsetB = b * 3;
  const offsetC = c * 3;
  const abx = vertices[offsetB] - vertices[offsetA];
  const aby = vertices[offsetB + 1] - vertices[offsetA + 1];
  const abz = vertices[offsetB + 2] - vertices[offsetA + 2];
  const acx = vertices[offsetC] - vertices[offsetA];
  const acy = vertices[offsetC + 1] - vertices[offsetA + 1];
  const acz = vertices[offsetC + 2] - vertices[offsetA + 2];
  const normalX = aby * acz - abz * acy;
  const normalY = abz * acx - abx * acz;
  const normalZ = abx * acy - aby * acx;

  return normalX * referenceX + normalY * referenceY + normalZ * referenceZ;
}

function keepCurvedChildrenValid(
  geoset: DetailedGeoset,
  a: number,
  b: number,
  c: number,
  ab: number,
  bc: number,
  ca: number,
): void {
  const offsetA = a * 3;
  const offsetB = b * 3;
  const offsetC = c * 3;
  const abx = geoset.baseVertices[offsetB] - geoset.baseVertices[offsetA];
  const aby = geoset.baseVertices[offsetB + 1] - geoset.baseVertices[offsetA + 1];
  const abz = geoset.baseVertices[offsetB + 2] - geoset.baseVertices[offsetA + 2];
  const acx = geoset.baseVertices[offsetC] - geoset.baseVertices[offsetA];
  const acy = geoset.baseVertices[offsetC + 1] - geoset.baseVertices[offsetA + 1];
  const acz = geoset.baseVertices[offsetC + 2] - geoset.baseVertices[offsetA + 2];
  const referenceX = aby * acz - abz * acy;
  const referenceY = abz * acx - abx * acz;
  const referenceZ = abx * acy - aby * acx;
  const referenceLengthSquared = referenceX * referenceX + referenceY * referenceY + referenceZ * referenceZ;

  if (!Number.isFinite(referenceLengthSquared) || referenceLengthSquared <= DEGENERATE_EPSILON) {
    return;
  }

  const valid = triangleOrientationAgainst(geoset.baseVertices, a, ab, ca, referenceX, referenceY, referenceZ) > 0
    && triangleOrientationAgainst(geoset.baseVertices, ab, b, bc, referenceX, referenceY, referenceZ) > 0
    && triangleOrientationAgainst(geoset.baseVertices, ca, bc, c, referenceX, referenceY, referenceZ) > 0
    && triangleOrientationAgainst(geoset.baseVertices, ab, bc, ca, referenceX, referenceY, referenceZ) > 0;

  if (!valid) {
    resetMidpointToChord(geoset, ab, a, b);
    resetMidpointToChord(geoset, bc, b, c);
    resetMidpointToChord(geoset, ca, c, a);

    // Keep every later level linear in a region whose source normals would
    // otherwise invert a child. This may conservatively flatten a neighboring
    // face sharing the same edge, which is preferable to emitting a folded STL.
    for (const vertex of [a, b, c, ab, bc, ca]) {
      geoset.protectedVertices[vertex] = 1;
      geoset.rigidVertices[vertex] = 1;
    }
  }
}

function synchronizeWeldedMidpoints(
  geosets: DetailedGeoset[],
  weldMidpoints: Map<number, WeldMidpointInfo>,
): void {
  const midpointByWeld = new Map<number, WeldMidpointInfo>();
  const protectedWelds = new Set<number>();
  const rigidWelds = new Set<number>();
  const rigidPositions = new Set<number>();

  for (const midpoint of weldMidpoints.values()) {
    if (midpoint.synchronizePosition) {
      midpointByWeld.set(midpoint.weldId, midpoint);
    }
  }

  for (const geoset of geosets) {
    for (let vertex = 0; vertex < geoset.weldIds.length; vertex++) {
      const weldId = geoset.weldIds[vertex];

      if (geoset.protectedVertices[vertex]) {
        protectedWelds.add(weldId);
      }

      if (geoset.rigidVertices[vertex]) {
        rigidWelds.add(weldId);

        const midpoint = midpointByWeld.get(weldId);

        if (midpoint && !rigidPositions.has(weldId)) {
          const offset = vertex * 3;

          midpoint.position = [
            geoset.baseVertices[offset],
            geoset.baseVertices[offset + 1],
            geoset.baseVertices[offset + 2],
          ];
          rigidPositions.add(weldId);
        }
      }
    }
  }

  for (const geoset of geosets) {
    for (let vertex = 0; vertex < geoset.weldIds.length; vertex++) {
      const weldId = geoset.weldIds[vertex];
      const midpoint = midpointByWeld.get(weldId);

      if (midpoint) {
        const offset = vertex * 3;

        geoset.baseVertices[offset] = midpoint.position[0];
        geoset.baseVertices[offset + 1] = midpoint.position[1];
        geoset.baseVertices[offset + 2] = midpoint.position[2];
      }

      if (protectedWelds.has(weldId)) {
        geoset.protectedVertices[vertex] = 1;
      }

      if (rigidWelds.has(weldId)) {
        geoset.rigidVertices[vertex] = 1;
      }
    }
  }
}

function refineMarkedFaces(
  geosets: DetailedGeoset[],
  marks: Uint8Array,
  smoothFactor: number,
  weldMidpoints: Map<number, WeldMidpointInfo>,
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

      if (mark === 7 && smoothFactor > 0) {
        keepCurvedChildrenValid(geoset, a, b, c, ab, bc, ca);
      }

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

  synchronizeWeldedMidpoints(geosets, weldMidpoints);
}

interface BaseSubdivisionPlan {
  limited: boolean;
  passes: number;
}

function subdivideBaseSurface(
  geosets: DetailedGeoset[],
  requestedPasses: number,
  requestedMaximumTriangles: number,
  requestedSmoothFactor: number,
): BaseSubdivisionPlan {
  const targetPasses = Math.max(0, Math.min(3, Math.floor(requestedPasses)));
  const smoothFactor = Math.max(0, Math.min(1, requestedSmoothFactor));
  const maximumTriangles = Math.max(0, Math.floor(requestedMaximumTriangles));
  const nextWeldId = { value: 0 };
  const weldMidpoints = new Map<number, WeldMidpointInfo>();
  let passes = 0;

  for (const geoset of geosets) {
    for (const weldId of geoset.weldIds) {
      nextWeldId.value = Math.max(nextWeldId.value, weldId + 1);
    }
  }

  while (passes < targetPasses) {
    let triangleCount = 0;

    for (const geoset of geosets) {
      triangleCount += Math.floor(geoset.refinedFaces.length / 3);
    }

    if (triangleCount === 0 || triangleCount * 4 > maximumTriangles) {
      break;
    }

    const marks = new Uint8Array(triangleCount);

    marks.fill(7);
    refineMarkedFaces(geosets, marks, smoothFactor, weldMidpoints, nextWeldId);
    passes += 1;
  }

  return { limited: passes < targetPasses, passes };
}

interface AdaptiveCurvatureEdgeRecord {
  count: number;
  firstA: number;
  firstAltitude: number;
  firstB: number;
  firstNormalX: number;
  firstNormalY: number;
  firstNormalZ: number;
  firstOccurrence: number;
  firstOpposite: number;
  protected: boolean;
  secondA: number;
  secondB: number;
  secondNormalX: number;
  secondNormalY: number;
  secondNormalZ: number;
  secondAltitude: number;
  secondOccurrence: number;
  secondOpposite: number;
  smoothEndpointNormals: boolean;
  validNormals: boolean;
  visibleOccurrences: number;
}

interface AdaptiveCurvatureEdgeFamily {
  errorMm: number;
  key: number;
  lockedWelds: number[];
  occurrences: [number, number];
  weldA: number;
  weldB: number;
}

interface AdaptiveCurvaturePlan {
  addedTriangles: number;
  candidateEdges: number;
  limited: boolean;
  passes: number;
  refinedEdges: number;
}

interface AdaptiveCurvatureEdgeMetric {
  angleDegrees: number;
  errorMm: number;
}

interface AdaptiveCurvatureValidationSample {
  baselineCount: number;
  baselineMetric: AdaptiveCurvatureEdgeMetric | null;
  key: number;
  selectedFamily: AdaptiveCurvatureEdgeFamily | null;
}

interface AdaptiveCurvatureValidationPlan {
  baseline: AdaptiveCurvatureValidationSummary;
  samples: AdaptiveCurvatureValidationSample[];
}

interface AdaptiveCurvatureValidationSummary {
  errorMaximum: number;
  errorNinetieth: number;
  errorNinetyNinth: number;
  errorSum: number;
  metricCount: number;
  overFiveDegrees: number;
  overTenDegrees: number;
}

function adaptiveFaceNormal(
  vertices: number[],
  a: number,
  b: number,
  c: number,
): [number, number, number] | null {
  const offsetA = a * 3;
  const offsetB = b * 3;
  const offsetC = c * 3;
  const abx = vertices[offsetB] - vertices[offsetA];
  const aby = vertices[offsetB + 1] - vertices[offsetA + 1];
  const abz = vertices[offsetB + 2] - vertices[offsetA + 2];
  const acx = vertices[offsetC] - vertices[offsetA];
  const acy = vertices[offsetC + 1] - vertices[offsetA + 1];
  const acz = vertices[offsetC + 2] - vertices[offsetA + 2];
  const normalX = aby * acz - abz * acy;
  const normalY = abz * acx - abx * acz;
  const normalZ = abx * acy - aby * acx;
  const length = Math.hypot(normalX, normalY, normalZ);

  if (!Number.isFinite(length) || length * length <= DEGENERATE_EPSILON) {
    return null;
  }

  return [normalX / length, normalY / length, normalZ / length];
}

function adaptiveEndpointNormalsSmooth(geoset: DetailedGeoset, a: number, b: number): boolean {
  const offsetA = a * 3;
  const offsetB = b * 3;
  const normalAx = geoset.normals[offsetA];
  const normalAy = geoset.normals[offsetA + 1];
  const normalAz = geoset.normals[offsetA + 2];
  const normalBx = geoset.normals[offsetB];
  const normalBy = geoset.normals[offsetB + 1];
  const normalBz = geoset.normals[offsetB + 2];
  const lengthA = Math.hypot(normalAx, normalAy, normalAz);
  const lengthB = Math.hypot(normalBx, normalBy, normalBz);

  return Number.isFinite(lengthA) && lengthA > 1e-8
    && Number.isFinite(lengthB) && lengthB > 1e-8
    && (normalAx * normalBx + normalAy * normalBy + normalAz * normalBz)
      / (lengthA * lengthB) >= SOURCE_CREASE_COSINE;
}

function recordAdaptiveCurvatureEdge(
  records: Map<number, AdaptiveCurvatureEdgeRecord>,
  geoset: DetailedGeoset,
  a: number,
  b: number,
  opposite: number,
  edge: number,
  globalTriangle: number,
  normal: [number, number, number] | null,
  visible: boolean,
): void {
  const weldA = geoset.weldIds[a];
  const weldB = geoset.weldIds[b];

  if (weldA === weldB) return;

  const key = pairedVertexKey(weldA, weldB);
  const offsetA = a * 3;
  const offsetB = b * 3;
  const oppositeOffset = opposite * 3;
  const edgeX = geoset.baseVertices[offsetB] - geoset.baseVertices[offsetA];
  const edgeY = geoset.baseVertices[offsetB + 1] - geoset.baseVertices[offsetA + 1];
  const edgeZ = geoset.baseVertices[offsetB + 2] - geoset.baseVertices[offsetA + 2];
  const oppositeX = geoset.baseVertices[oppositeOffset] - geoset.baseVertices[offsetA];
  const oppositeY = geoset.baseVertices[oppositeOffset + 1] - geoset.baseVertices[offsetA + 1];
  const oppositeZ = geoset.baseVertices[oppositeOffset + 2] - geoset.baseVertices[offsetA + 2];
  const edgeLength = Math.hypot(edgeX, edgeY, edgeZ);
  const crossX = edgeY * oppositeZ - edgeZ * oppositeY;
  const crossY = edgeZ * oppositeX - edgeX * oppositeZ;
  const crossZ = edgeX * oppositeY - edgeY * oppositeX;
  const altitude = edgeLength > 1e-8 ? Math.hypot(crossX, crossY, crossZ) / edgeLength : 0;
  const protectedEdge = geoset.protectedEdges.has(pairedVertexKey(a, b))
    || Boolean(geoset.rigidVertices[a] && geoset.rigidVertices[b]);
  const occurrence = globalTriangle * 4 + edge;
  let record = records.get(key);

  if (!record) {
    record = {
      count: 1,
      firstA: a,
      firstAltitude: altitude,
      firstB: b,
      firstNormalX: normal ? normal[0] : 0,
      firstNormalY: normal ? normal[1] : 0,
      firstNormalZ: normal ? normal[2] : 0,
      firstOccurrence: occurrence,
      firstOpposite: opposite,
      protected: protectedEdge,
      secondA: -1,
      secondB: -1,
      secondNormalX: 0,
      secondNormalY: 0,
      secondNormalZ: 0,
      secondAltitude: 0,
      secondOccurrence: -1,
      secondOpposite: -1,
      smoothEndpointNormals: adaptiveEndpointNormalsSmooth(geoset, a, b),
      validNormals: !!normal && Number.isFinite(altitude) && altitude > 1e-8,
      visibleOccurrences: visible ? 1 : 0,
    };
    records.set(key, record);
    return;
  }

  record.count += 1;
  record.protected = record.protected || protectedEdge;
  record.smoothEndpointNormals = record.smoothEndpointNormals
    && adaptiveEndpointNormalsSmooth(geoset, a, b);
  record.validNormals = record.validNormals && !!normal
    && Number.isFinite(altitude) && altitude > 1e-8;
  record.visibleOccurrences += visible ? 1 : 0;

  if (record.count === 2 && normal) {
    record.secondA = a;
    record.secondB = b;
    record.secondNormalX = normal[0];
    record.secondNormalY = normal[1];
    record.secondNormalZ = normal[2];
    record.secondAltitude = altitude;
    record.secondOccurrence = occurrence;
    record.secondOpposite = opposite;
  }
}

function adaptiveVertexPoint(geoset: DetailedGeoset, vertex: number): [number, number, number] {
  const offset = vertex * 3;

  return [
    geoset.baseVertices[offset],
    geoset.baseVertices[offset + 1],
    geoset.baseVertices[offset + 2],
  ];
}

function adaptiveNormalFromPoints(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  c: ArrayLike<number>,
): [number, number, number] | null {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const acx = c[0] - a[0];
  const acy = c[1] - a[1];
  const acz = c[2] - a[2];
  const normalX = aby * acz - abz * acy;
  const normalY = abz * acx - abx * acz;
  const normalZ = abx * acy - aby * acx;
  const length = Math.hypot(normalX, normalY, normalZ);

  if (!Number.isFinite(length) || length * length <= DEGENERATE_EPSILON) return null;

  return [normalX / length, normalY / length, normalZ / length];
}

function adaptiveSimulatedMidpoint(
  geoset: DetailedGeoset,
  vertexA: number,
  vertexB: number,
): [number, number, number] {
  const offsetA = vertexA * 3;
  const offsetB = vertexB * 3;
  const ax = geoset.baseVertices[offsetA];
  const ay = geoset.baseVertices[offsetA + 1];
  const az = geoset.baseVertices[offsetA + 2];
  const bx = geoset.baseVertices[offsetB];
  const by = geoset.baseVertices[offsetB + 1];
  const bz = geoset.baseVertices[offsetB + 2];
  let normalAx = geoset.normals[offsetA];
  let normalAy = geoset.normals[offsetA + 1];
  let normalAz = geoset.normals[offsetA + 2];
  let normalBx = geoset.normals[offsetB];
  let normalBy = geoset.normals[offsetB + 1];
  let normalBz = geoset.normals[offsetB + 2];
  const normalLengthA = Math.hypot(normalAx, normalAy, normalAz);
  const normalLengthB = Math.hypot(normalBx, normalBy, normalBz);
  const edgeX = bx - ax;
  const edgeY = by - ay;
  const edgeZ = bz - az;
  const edgeLength = Math.hypot(edgeX, edgeY, edgeZ);
  const midpoint: [number, number, number] = [
    (ax + bx) * 0.5,
    (ay + by) * 0.5,
    (az + bz) * 0.5,
  ];

  if (!Number.isFinite(normalLengthA) || normalLengthA <= 1e-8
    || !Number.isFinite(normalLengthB) || normalLengthB <= 1e-8
    || !Number.isFinite(edgeLength) || edgeLength <= 1e-8) {
    return midpoint;
  }

  normalAx /= normalLengthA;
  normalAy /= normalLengthA;
  normalAz /= normalLengthA;
  normalBx /= normalLengthB;
  normalBy /= normalLengthB;
  normalBz /= normalLengthB;

  if (normalAx * normalBx + normalAy * normalBy + normalAz * normalBz <= 0) return midpoint;

  const distanceA = edgeX * normalAx + edgeY * normalAy + edgeZ * normalAz;
  const distanceB = -edgeX * normalBx - edgeY * normalBy - edgeZ * normalBz;
  let correctionX = -0.125 * (normalAx * distanceA + normalBx * distanceB);
  let correctionY = -0.125 * (normalAy * distanceA + normalBy * distanceB);
  let correctionZ = -0.125 * (normalAz * distanceA + normalBz * distanceB);
  const correctionLength = Math.hypot(correctionX, correctionY, correctionZ);
  const maximumCorrection = edgeLength * MAXIMUM_CURVED_MIDPOINT_RATIO;

  if (Number.isFinite(correctionLength) && correctionLength > maximumCorrection) {
    const scale = maximumCorrection / correctionLength;

    correctionX *= scale;
    correctionY *= scale;
    correctionZ *= scale;
  }

  if (Number.isFinite(correctionX) && Number.isFinite(correctionY) && Number.isFinite(correctionZ)) {
    midpoint[0] += correctionX;
    midpoint[1] += correctionY;
    midpoint[2] += correctionZ;
  }

  return midpoint;
}

function adaptiveMidpointImprovesDihedral(
  geoset: DetailedGeoset,
  record: AdaptiveCurvatureEdgeRecord,
  sourceNormalDot: number,
): boolean {
  const midpoint = adaptiveSimulatedMidpoint(geoset, record.firstA, record.firstB);
  const firstA = adaptiveNormalFromPoints(
    adaptiveVertexPoint(geoset, record.firstA),
    midpoint,
    adaptiveVertexPoint(geoset, record.firstOpposite),
  );
  const firstB = adaptiveNormalFromPoints(
    midpoint,
    adaptiveVertexPoint(geoset, record.firstB),
    adaptiveVertexPoint(geoset, record.firstOpposite),
  );
  const secondA = adaptiveNormalFromPoints(
    adaptiveVertexPoint(geoset, record.secondA),
    midpoint,
    adaptiveVertexPoint(geoset, record.secondOpposite),
  );
  const secondB = adaptiveNormalFromPoints(
    midpoint,
    adaptiveVertexPoint(geoset, record.secondB),
    adaptiveVertexPoint(geoset, record.secondOpposite),
  );

  if (!firstA || !firstB || !secondA || !secondB) return false;

  const sourceFirst: [number, number, number] = [
    record.firstNormalX, record.firstNormalY, record.firstNormalZ,
  ];
  const sourceSecond: [number, number, number] = [
    record.secondNormalX, record.secondNormalY, record.secondNormalZ,
  ];
  const firstWeldA = geoset.weldIds[record.firstA];
  const firstWeldB = geoset.weldIds[record.firstB];
  const secondWeldA = geoset.weldIds[record.secondA];
  const secondWeldB = geoset.weldIds[record.secondB];

  if (!((secondWeldA === firstWeldA && secondWeldB === firstWeldB)
    || (secondWeldA === firstWeldB && secondWeldB === firstWeldA))) {
    return false;
  }

  const secondAtA = geoset.weldIds[record.secondA] === firstWeldA ? secondA : secondB;
  const secondAtB = geoset.weldIds[record.secondA] === firstWeldB ? secondA : secondB;
  const childDots = [
    firstA[0] * secondAtA[0] + firstA[1] * secondAtA[1] + firstA[2] * secondAtA[2],
    firstB[0] * secondAtB[0] + firstB[1] * secondAtB[1] + firstB[2] * secondAtB[2],
    firstA[0] * firstB[0] + firstA[1] * firstB[1] + firstA[2] * firstB[2],
    secondA[0] * secondB[0] + secondA[1] * secondB[1] + secondA[2] * secondB[2],
  ];
  const orientations = [
    firstA[0] * sourceFirst[0] + firstA[1] * sourceFirst[1] + firstA[2] * sourceFirst[2],
    firstB[0] * sourceFirst[0] + firstB[1] * sourceFirst[1] + firstB[2] * sourceFirst[2],
    secondA[0] * sourceSecond[0] + secondA[1] * sourceSecond[1] + secondA[2] * sourceSecond[2],
    secondB[0] * sourceSecond[0] + secondB[1] * sourceSecond[1] + secondB[2] * sourceSecond[2],
  ];

  return orientations.every((value) => value > 0)
    && Math.min(...childDots) > sourceNormalDot + 1e-6;
}

function adaptiveCurvatureFamilies(
  geosets: DetailedGeoset[],
  printScale: number,
): {
    families: AdaptiveCurvatureEdgeFamily[];
    triangleCount: number;
  } {
  const families: AdaptiveCurvatureEdgeFamily[] = [];
  let triangleOffset = 0;

  // Source weld ids are unique between geosets, so retaining only one
  // geoset's edge map at a time sharply bounds peak memory on x64 exports.
  for (const geoset of geosets) {
    const records = new Map<number, AdaptiveCurvatureEdgeRecord>();
    const faces = geoset.refinedFaces;

    for (let face = 0; face + 2 < faces.length; face += 3) {
      const localTriangle = Math.floor(face / 3);
      const globalTriangle = triangleOffset + localTriangle;
      const a = faces[face];
      const b = faces[face + 1];
      const c = faces[face + 2];
      const normal = adaptiveFaceNormal(geoset.baseVertices, a, b, c);
      const visible = detailedFaceVisibleAtVertices(geoset, a, b, c);

      recordAdaptiveCurvatureEdge(records, geoset, a, b, c, 0, globalTriangle, normal, visible);
      recordAdaptiveCurvatureEdge(records, geoset, b, c, a, 1, globalTriangle, normal, visible);
      recordAdaptiveCurvatureEdge(records, geoset, c, a, b, 2, globalTriangle, normal, visible);
    }

    for (const [key, record] of records) {
      if (record.count !== 2 || record.protected || !record.smoothEndpointNormals
        || !record.validNormals || record.visibleOccurrences !== 2
        || Math.floor(record.firstOccurrence / 4) === Math.floor(record.secondOccurrence / 4)) {
        continue;
      }

      const normalDot = Math.max(-1, Math.min(1,
        record.firstNormalX * record.secondNormalX
          + record.firstNormalY * record.secondNormalY
          + record.firstNormalZ * record.secondNormalZ,
      ));

      if (normalDot <= SOURCE_EXTREME_CREASE_COSINE) continue;

      const angle = Math.acos(normalDot);

      // The bend is sampled across the edge, so use the two incident
      // altitudes rather than the shared edge length. This avoids refining a
      // tall, narrow strip merely because its triangles have a long axis.
      const transverseLength = (record.firstAltitude + record.secondAltitude) * 0.5;
      const errorMm = transverseLength * printScale * 0.5 * Math.tan(angle * 0.25);

      if (Number.isFinite(errorMm) && errorMm > ADAPTIVE_CURVATURE_ERROR_MM
        && adaptiveMidpointImprovesDihedral(geoset, record, normalDot)) {
        const weldA = geoset.weldIds[record.firstA];
        const weldB = geoset.weldIds[record.firstB];

        families.push({
          errorMm,
          key,
          lockedWelds: Array.from(new Set([
            weldA,
            weldB,
            geoset.weldIds[record.firstOpposite],
            geoset.weldIds[record.secondOpposite],
          ])),
          occurrences: [record.firstOccurrence, record.secondOccurrence],
          weldA,
          weldB,
        });
      }
    }

    triangleOffset += Math.floor(faces.length / 3);
  }

  return { families, triangleCount: triangleOffset };
}

interface AdaptiveCurvatureGeosetSnapshot {
  baseVerticesLength: number;
  faceImportances: number[];
  midpointKeys: number[];
  normalsLength: number;
  protectedVerticesLength: number;
  refinedFaces: number[];
  rigidVerticesLength: number;
  uvsLength: number;
  weldIdsLength: number;
}

function adaptiveEdgeMetric(
  record: AdaptiveCurvatureEdgeRecord | undefined,
  printScale: number,
): AdaptiveCurvatureEdgeMetric | null {
  if (!record || record.count !== 2 || !record.validNormals || record.visibleOccurrences !== 2
    || Math.floor(record.firstOccurrence / 4) === Math.floor(record.secondOccurrence / 4)) {
    return null;
  }

  const normalDot = Math.max(-1, Math.min(1,
    record.firstNormalX * record.secondNormalX
      + record.firstNormalY * record.secondNormalY
      + record.firstNormalZ * record.secondNormalZ,
  ));

  if (normalDot <= SOURCE_EXTREME_CREASE_COSINE) return null;

  const angle = Math.acos(normalDot);
  const transverseLength = (record.firstAltitude + record.secondAltitude) * 0.5;
  const errorMm = transverseLength * printScale * 0.5 * Math.tan(angle * 0.25);

  if (!Number.isFinite(errorMm)) return null;

  return {
    angleDegrees: angle * 180 / Math.PI,
    errorMm,
  };
}

function adaptiveTargetEdgeRecords(
  geosets: DetailedGeoset[],
  targetKeys: Set<number>,
): Map<number, AdaptiveCurvatureEdgeRecord> {
  const records = new Map<number, AdaptiveCurvatureEdgeRecord>();
  let triangleOffset = 0;

  for (const geoset of geosets) {
    const faces = geoset.refinedFaces;

    for (let face = 0; face + 2 < faces.length; face += 3) {
      const a = faces[face];
      const b = faces[face + 1];
      const c = faces[face + 2];
      const weldA = geoset.weldIds[a];
      const weldB = geoset.weldIds[b];
      const weldC = geoset.weldIds[c];
      const keyAB = weldA === weldB ? -1 : pairedVertexKey(weldA, weldB);
      const keyBC = weldB === weldC ? -1 : pairedVertexKey(weldB, weldC);
      const keyCA = weldC === weldA ? -1 : pairedVertexKey(weldC, weldA);
      const useAB = targetKeys.has(keyAB);
      const useBC = targetKeys.has(keyBC);
      const useCA = targetKeys.has(keyCA);

      if (!useAB && !useBC && !useCA) continue;

      const globalTriangle = triangleOffset + Math.floor(face / 3);
      const normal = adaptiveFaceNormal(geoset.baseVertices, a, b, c);
      const visible = detailedFaceVisibleAtVertices(geoset, a, b, c);

      if (useAB) {
        recordAdaptiveCurvatureEdge(records, geoset, a, b, c, 0, globalTriangle, normal, visible);
      }

      if (useBC) {
        recordAdaptiveCurvatureEdge(records, geoset, b, c, a, 1, globalTriangle, normal, visible);
      }

      if (useCA) {
        recordAdaptiveCurvatureEdge(records, geoset, c, a, b, 2, globalTriangle, normal, visible);
      }
    }

    triangleOffset += Math.floor(faces.length / 3);
  }

  return records;
}

function adaptiveQuantile(values: number[], quantile: number): number {
  if (values.length === 0) return 0;

  const sorted = values.slice().sort((a, b) => a - b);
  const index = Math.floor((sorted.length - 1) * Math.max(0, Math.min(1, quantile)));

  return sorted[index];
}

function adaptiveValidationSummary(
  metrics: AdaptiveCurvatureEdgeMetric[],
): AdaptiveCurvatureValidationSummary {
  const errors = metrics.map((metric) => metric.errorMm);
  let errorMaximum = 0;

  for (const error of errors) errorMaximum = Math.max(errorMaximum, error);

  return {
    errorMaximum,
    errorNinetieth: adaptiveQuantile(errors, 0.9),
    errorNinetyNinth: adaptiveQuantile(errors, 0.99),
    errorSum: errors.reduce((sum, error) => sum + error, 0),
    metricCount: metrics.length,
    overFiveDegrees: metrics.reduce(
      (count, metric) => count + (metric.angleDegrees > 5 ? 1 : 0),
      0,
    ),
    overTenDegrees: metrics.reduce(
      (count, metric) => count + (metric.angleDegrees > 10 ? 1 : 0),
      0,
    ),
  };
}

function adaptiveValidationPlan(
  geosets: DetailedGeoset[],
  families: AdaptiveCurvatureEdgeFamily[],
  printScale: number,
): AdaptiveCurvatureValidationPlan {
  const affectedTriangles = new Set<number>();
  const selectedByKey = new Map<number, AdaptiveCurvatureEdgeFamily>();
  const targetKeys = new Set<number>();
  let triangleOffset = 0;

  for (const family of families) {
    selectedByKey.set(family.key, family);

    for (const occurrence of family.occurrences) {
      affectedTriangles.add(Math.floor(occurrence / 4));
    }
  }

  // Freeze the selected two-face neighborhoods before subdivision. Validation
  // then measures the same welded edges after subdivision instead of comparing
  // against the larger and inherently different child-edge population.
  for (const geoset of geosets) {
    const faces = geoset.refinedFaces;

    for (let face = 0; face + 2 < faces.length; face += 3) {
      const globalTriangle = triangleOffset + Math.floor(face / 3);

      if (!affectedTriangles.has(globalTriangle)) continue;

      const a = faces[face];
      const b = faces[face + 1];
      const c = faces[face + 2];
      const weldA = geoset.weldIds[a];
      const weldB = geoset.weldIds[b];
      const weldC = geoset.weldIds[c];

      if (weldA !== weldB) targetKeys.add(pairedVertexKey(weldA, weldB));
      if (weldB !== weldC) targetKeys.add(pairedVertexKey(weldB, weldC));
      if (weldC !== weldA) targetKeys.add(pairedVertexKey(weldC, weldA));
    }

    triangleOffset += Math.floor(faces.length / 3);
  }

  const records = adaptiveTargetEdgeRecords(geosets, targetKeys);
  const samples = Array.from(targetKeys)
    .sort((a, b) => a - b)
    .map((key): AdaptiveCurvatureValidationSample => {
      const record = records.get(key);

      return {
        baselineCount: record ? record.count : 0,
        baselineMetric: adaptiveEdgeMetric(record, printScale),
        key,
        selectedFamily: selectedByKey.get(key) || null,
      };
    });

  return {
    baseline: adaptiveValidationSummary(
      samples.flatMap((sample) => sample.baselineMetric ? [sample.baselineMetric] : []),
    ),
    samples,
  };
}

function adaptivePassImprovesFixedSamples(
  geosets: DetailedGeoset[],
  plan: AdaptiveCurvatureValidationPlan,
  weldMidpoints: Map<number, WeldMidpointInfo>,
  printScale: number,
): boolean {
  const descendantKeys = new Map<number, [number, number]>();
  const targetKeys = new Set<number>();

  for (const sample of plan.samples) {
    targetKeys.add(sample.key);

    if (!sample.selectedFamily) continue;

    const midpoint = weldMidpoints.get(sample.selectedFamily.key);

    if (!midpoint) return false;

    const firstKey = pairedVertexKey(sample.selectedFamily.weldA, midpoint.weldId);
    const secondKey = pairedVertexKey(midpoint.weldId, sample.selectedFamily.weldB);

    descendantKeys.set(sample.key, [firstKey, secondKey]);
    targetKeys.add(firstKey);
    targetKeys.add(secondKey);
  }

  const records = adaptiveTargetEdgeRecords(geosets, targetKeys);
  const metrics: AdaptiveCurvatureEdgeMetric[] = [];

  for (const sample of plan.samples) {
    if (sample.selectedFamily) {
      const descendants = descendantKeys.get(sample.key);

      if (sample.baselineCount !== 2 || records.has(sample.key) || !descendants) return false;

      const firstRecord = records.get(descendants[0]);
      const secondRecord = records.get(descendants[1]);

      if (!firstRecord || firstRecord.count !== 2 || !secondRecord || secondRecord.count !== 2) {
        return false;
      }

      if (sample.baselineMetric) {
        const firstMetric = adaptiveEdgeMetric(firstRecord, printScale);
        const secondMetric = adaptiveEdgeMetric(secondRecord, printScale);

        if (!firstMetric || !secondMetric) return false;

        metrics.push({
          angleDegrees: Math.max(firstMetric.angleDegrees, secondMetric.angleDegrees),
          errorMm: Math.max(firstMetric.errorMm, secondMetric.errorMm),
        });
      }
    } else {
      const record = records.get(sample.key);

      if ((record ? record.count : 0) !== sample.baselineCount) return false;

      if (sample.baselineMetric) {
        const metric = adaptiveEdgeMetric(record, printScale);

        if (!metric) return false;
        metrics.push(metric);
      }
    }
  }

  const after = adaptiveValidationSummary(metrics);
  const before = plan.baseline;

  return after.metricCount === before.metricCount
    && after.overFiveDegrees <= before.overFiveDegrees
    && after.overTenDegrees <= before.overTenDegrees
    && after.errorNinetieth <= before.errorNinetieth + 1e-12
    && after.errorNinetyNinth <= before.errorNinetyNinth + 1e-12
    && after.errorMaximum <= before.errorMaximum + 1e-12
    && after.errorSum < before.errorSum - 1e-12;
}

function adaptivePassSnapshots(
  geosets: DetailedGeoset[],
  marks: Uint8Array,
): AdaptiveCurvatureGeosetSnapshot[] {
  const snapshots: AdaptiveCurvatureGeosetSnapshot[] = [];
  let triangleOffset = 0;

  for (const geoset of geosets) {
    const faces = geoset.refinedFaces;
    const midpointKeys: number[] = [];

    for (let face = 0; face + 2 < faces.length; face += 3) {
      const mark = marks[triangleOffset + Math.floor(face / 3)];
      const a = faces[face];
      const b = faces[face + 1];
      const c = faces[face + 2];

      if (mark & 1) {
        const key = pairedVertexKey(a, b);

        if (!geoset.midpointVertices.has(key)) midpointKeys.push(key);
      }

      if (mark & 2) {
        const key = pairedVertexKey(b, c);

        if (!geoset.midpointVertices.has(key)) midpointKeys.push(key);
      }

      if (mark & 4) {
        const key = pairedVertexKey(c, a);

        if (!geoset.midpointVertices.has(key)) midpointKeys.push(key);
      }
    }

    snapshots.push({
      baseVerticesLength: geoset.baseVertices.length,
      faceImportances: geoset.faceImportances,
      midpointKeys,
      normalsLength: geoset.normals.length,
      protectedVerticesLength: geoset.protectedVertices.length,
      refinedFaces: geoset.refinedFaces,
      rigidVerticesLength: geoset.rigidVertices.length,
      uvsLength: geoset.uvs.length,
      weldIdsLength: geoset.weldIds.length,
    });
    triangleOffset += Math.floor(faces.length / 3);
  }

  return snapshots;
}

function rollbackAdaptivePass(
  geosets: DetailedGeoset[],
  snapshots: AdaptiveCurvatureGeosetSnapshot[],
): void {
  for (let geosetIndex = 0; geosetIndex < geosets.length; geosetIndex++) {
    const geoset = geosets[geosetIndex];
    const snapshot = snapshots[geosetIndex];

    geoset.baseVertices.length = snapshot.baseVerticesLength;
    geoset.faceImportances = snapshot.faceImportances;
    geoset.normals.length = snapshot.normalsLength;
    geoset.protectedVertices.length = snapshot.protectedVerticesLength;
    geoset.refinedFaces = snapshot.refinedFaces;
    geoset.rigidVertices.length = snapshot.rigidVerticesLength;
    geoset.uvs.length = snapshot.uvsLength;
    geoset.weldIds.length = snapshot.weldIdsLength;

    for (const key of snapshot.midpointKeys) geoset.midpointVertices.delete(key);
  }
}

function refineAdaptiveCurvature(
  geosets: DetailedGeoset[],
  requestedMaximumTriangles: number,
  printScale: number,
): AdaptiveCurvaturePlan {
  const initialTriangleCount = geosets.reduce(
    (total, geoset) => total + Math.floor(geoset.refinedFaces.length / 3),
    0,
  );
  const requestedMaximum = Number.isFinite(requestedMaximumTriangles)
    ? Math.max(initialTriangleCount, Math.floor(requestedMaximumTriangles))
    : initialTriangleCount;
  const growthMaximum = initialTriangleCount
    + Math.floor(initialTriangleCount * ADAPTIVE_CURVATURE_MAXIMUM_GROWTH_RATIO);
  const maximumTriangles = Math.min(requestedMaximum, growthMaximum);
  const safePrintScale = Number.isFinite(printScale) && printScale > 0 ? printScale : 1;
  const nextWeldId = { value: 0 };
  const weldMidpoints = new Map<number, WeldMidpointInfo>();
  let addedTriangles = 0;
  let candidateEdges = 0;
  let passes = 0;
  let refinedEdges = 0;
  let rejectedValidationPass = false;

  for (const geoset of geosets) {
    for (const weldId of geoset.weldIds) {
      nextWeldId.value = Math.max(nextWeldId.value, weldId + 1);
    }
  }

  let refinement = adaptiveCurvatureFamilies(geosets, safePrintScale);

  candidateEdges = refinement.families.length;

  while (passes < ADAPTIVE_CURVATURE_MAXIMUM_PASSES) {

    if (refinement.families.length === 0) break;

    const remaining = maximumTriangles - refinement.triangleCount;

    if (remaining < 2) break;

    refinement.families.sort((a, b) => b.errorMm - a.errorMm || a.key - b.key);

    const maximumBatchAddedTriangles = Math.max(
      2,
      Math.floor(
        refinement.triangleCount * ADAPTIVE_CURVATURE_MICROBATCH_MAXIMUM_GROWTH_RATIO,
      ),
    );
    let batchMaximumEdges = Math.min(
      ADAPTIVE_CURVATURE_MICROBATCH_MAXIMUM_EDGES,
      Math.floor(maximumBatchAddedTriangles / 2),
      Math.floor(remaining / 2),
    );
    let selectedOccurrences = 0;
    let selectedEdges = 0;
    let acceptedBatch = false;

    while (batchMaximumEdges > 0) {
      const marks = new Uint8Array(refinement.triangleCount);
      const lockedWelds = new Set<number>();
      const selectedFamilies: AdaptiveCurvatureEdgeFamily[] = [];

      selectedOccurrences = 0;
      selectedEdges = 0;

      for (const family of refinement.families) {
        if (selectedEdges >= batchMaximumEdges) break;
        if (family.lockedWelds.some((weldId) => lockedWelds.has(weldId))) continue;

        const firstTriangle = Math.floor(family.occurrences[0] / 4);
        const secondTriangle = Math.floor(family.occurrences[1] / 4);

        // A single split per face keeps the locally simulated two-child
        // topology exact and avoids an accidental near-global x256 round.
        if (marks[firstTriangle] || marks[secondTriangle]) continue;

        for (const occurrence of family.occurrences) {
          const edge = occurrence % 4;
          const triangle = Math.floor(occurrence / 4);

          marks[triangle] |= 1 << edge;
        }

        for (const weldId of family.lockedWelds) lockedWelds.add(weldId);

        selectedFamilies.push(family);
        selectedOccurrences += family.occurrences.length;
        selectedEdges += 1;
      }

      if (selectedEdges === 0) break;

      const validation = adaptiveValidationPlan(geosets, selectedFamilies, safePrintScale);
      const snapshots = adaptivePassSnapshots(geosets, marks);
      const previousNextWeldId = nextWeldId.value;
      const previousWeldMidpointKeys = new Set(weldMidpoints.keys());

      refineMarkedFaces(geosets, marks, 1, weldMidpoints, nextWeldId);

      if (adaptivePassImprovesFixedSamples(
        geosets,
        validation,
        weldMidpoints,
        safePrintScale,
      )) {
        acceptedBatch = true;
        break;
      }

      rollbackAdaptivePass(geosets, snapshots);
      nextWeldId.value = previousNextWeldId;

      for (const key of weldMidpoints.keys()) {
        if (!previousWeldMidpointKeys.has(key)) weldMidpoints.delete(key);
      }

      // A bad neighborhood must not veto unrelated high-error edges. Retry
      // the same deterministic prefix in progressively smaller independent
      // batches, always from the exact pre-attempt surface.
      batchMaximumEdges = selectedEdges > 1 ? Math.floor(selectedEdges / 2) : 0;
    }

    if (!acceptedBatch) {
      rejectedValidationPass = selectedEdges > 0;
      break;
    }

    addedTriangles += selectedOccurrences;
    refinedEdges += selectedEdges;
    passes += 1;
    refinement = adaptiveCurvatureFamilies(geosets, safePrintScale);
  }

  return {
    addedTriangles,
    candidateEdges,
    limited: rejectedValidationPass || refinement.families.length > 0,
    passes,
    refinedEdges,
  };
}

interface ComponentFairnessCandidate {
  addedTriangles: number;
  baseline: AdaptiveCurvatureValidationSummary;
  benefitPerTriangle: number;
  boundaryEdges: number;
  faces: number[];
  geosetIndex: number;
  records: Map<number, AdaptiveCurvatureEdgeRecord>;
}

interface ComponentFairnessDiscoveryGroup {
  boundaryEdges: number;
  faces: number[];
  metrics: AdaptiveCurvatureEdgeMetric[];
  tailBenefit: number;
  valid: boolean;
}

interface ComponentFairnessPlan {
  addedTriangles: number;
  bendingEnergyAfter: number;
  bendingEnergyBefore: number;
  candidateComponents: number;
  limited: boolean;
  maximumDisplacement: number;
  movedVertices: number;
  parentEdges: number;
  refinedComponents: number;
}

function componentFairnessFind(parent: Int32Array, value: number): number {
  let root = value;

  while (parent[root] !== root) root = parent[root];

  while (parent[value] !== value) {
    const next = parent[value];

    parent[value] = root;
    value = next;
  }

  return root;
}

function componentFairnessUnion(
  parent: Int32Array,
  ranks: Uint8Array,
  a: number,
  b: number,
): void {
  let rootA = componentFairnessFind(parent, a);
  let rootB = componentFairnessFind(parent, b);

  if (rootA === rootB) return;

  if (ranks[rootA] < ranks[rootB]) {
    [rootA, rootB] = [rootB, rootA];
  }

  parent[rootB] = rootA;

  if (ranks[rootA] === ranks[rootB]) ranks[rootA] += 1;
}

function componentFairnessCandidatesForGeoset(
  geoset: DetailedGeoset,
  geosetIndex: number,
  printScale: number,
): ComponentFairnessCandidate[] {
  const faces = geoset.refinedFaces;
  const faceCount = Math.floor(faces.length / 3);

  if (faceCount === 0) return [];

  const parent = new Int32Array(faceCount);
  const ranks = new Uint8Array(faceCount);
  const validFaces = new Uint8Array(faceCount);
  const records = new Map<number, AdaptiveCurvatureEdgeRecord>();

  for (let faceIndex = 0; faceIndex < faceCount; faceIndex++) parent[faceIndex] = faceIndex;

  for (let faceIndex = 0; faceIndex < faceCount; faceIndex++) {
    const face = faceIndex * 3;
    const a = faces[face];
    const b = faces[face + 1];
    const c = faces[face + 2];
    const normal = adaptiveFaceNormal(geoset.baseVertices, a, b, c);
    const visible = detailedFaceVisibleAtVertices(geoset, a, b, c);

    validFaces[faceIndex] = normal && visible
      && !geoset.rigidVertices[a] && !geoset.rigidVertices[b] && !geoset.rigidVertices[c]
      ? 1
      : 0;

    const edgeVertices: [number, number, number, number][] = [
      [a, b, c, 0],
      [b, c, a, 1],
      [c, a, b, 2],
    ];

    for (const [edgeA, edgeB, opposite, edge] of edgeVertices) {
      const weldA = geoset.weldIds[edgeA];
      const weldB = geoset.weldIds[edgeB];

      if (weldA === weldB) {
        validFaces[faceIndex] = 0;
        continue;
      }

      const key = pairedVertexKey(weldA, weldB);

      recordAdaptiveCurvatureEdge(
        records,
        geoset,
        edgeA,
        edgeB,
        opposite,
        edge,
        faceIndex,
        normal,
        visible,
      );

      const record = records.get(key);

      if (record && record.count > 1) {
        componentFairnessUnion(
          parent,
          ranks,
          faceIndex,
          Math.floor(record.firstOccurrence / 4),
        );
      }
    }
  }

  const groups = new Map<number, ComponentFairnessDiscoveryGroup>();

  for (let faceIndex = 0; faceIndex < faceCount; faceIndex++) {
    const root = componentFairnessFind(parent, faceIndex);
    let group = groups.get(root);

    if (!group) {
      group = {
        boundaryEdges: 0,
        faces: [],
        metrics: [],
        tailBenefit: 0,
        valid: true,
      };
      groups.set(root, group);
    }

    group.faces.push(faceIndex);
    group.valid = group.valid && validFaces[faceIndex] === 1;
  }

  for (const record of records.values()) {
    const firstFace = Math.floor(record.firstOccurrence / 4);
    const root = componentFairnessFind(parent, firstFace);
    const group = groups.get(root)!;

    if (record.count === 1) {
      group.boundaryEdges += 1;
      // A true open rim must remain a chord. Alpha cuts, divergent seams,
      // and authored silhouette boundaries are all protected upstream.
      group.valid = group.valid && record.protected && record.visibleOccurrences === 1;
      continue;
    }

    if (record.count !== 2) {
      group.valid = false;
      continue;
    }

    const secondFace = Math.floor(record.secondOccurrence / 4);

    group.valid = group.valid
      && componentFairnessFind(parent, secondFace) === root
      && !record.protected
      && record.smoothEndpointNormals
      && record.validNormals
      && record.visibleOccurrences === 2
      && firstFace !== secondFace;

    const metric = adaptiveEdgeMetric(record, printScale);

    if (!metric) {
      group.valid = false;
      continue;
    }

    group.metrics.push(metric);
    group.tailBenefit += Math.max(0, metric.errorMm - ADAPTIVE_CURVATURE_ERROR_MM);
  }

  const candidateByRoot = new Map<number, ComponentFairnessCandidate>();

  for (const [root, group] of groups) {
    const baseline = adaptiveValidationSummary(group.metrics);
    const addedTriangles = group.faces.length * 3;

    if (!group.valid || group.boundaryEdges === 0 || group.metrics.length === 0
      || group.tailBenefit <= 0 || baseline.errorMaximum <= ADAPTIVE_CURVATURE_ERROR_MM) {
      continue;
    }

    candidateByRoot.set(root, {
      addedTriangles,
      baseline,
      benefitPerTriangle: group.tailBenefit / addedTriangles,
      boundaryEdges: group.boundaryEdges,
      faces: group.faces,
      geosetIndex,
      records: new Map<number, AdaptiveCurvatureEdgeRecord>(),
    });
  }

  if (candidateByRoot.size === 0) return [];

  for (const [key, record] of records) {
    const root = componentFairnessFind(parent, Math.floor(record.firstOccurrence / 4));
    const candidate = candidateByRoot.get(root);

    if (candidate) candidate.records.set(key, record);
  }

  return Array.from(candidateByRoot.values());
}

function discoverComponentFairnessCandidates(
  geosets: DetailedGeoset[],
  printScale: number,
): ComponentFairnessCandidate[] {
  const candidates: ComponentFairnessCandidate[] = [];

  for (let geosetIndex = 0; geosetIndex < geosets.length; geosetIndex++) {
    candidates.push(...componentFairnessCandidatesForGeoset(
      geosets[geosetIndex],
      geosetIndex,
      printScale,
    ));
  }

  // Small disconnected accessories otherwise lose every global error sort to
  // a character body with thousands of merely adequate edges. They receive a
  // fair first tier, while benefit per added triangle still ranks each tier.
  candidates.sort((a, b) => {
    const aSmall = a.addedTriangles <= COMPONENT_FAIRNESS_SMALL_COMPONENT_TRIANGLES;
    const bSmall = b.addedTriangles <= COMPONENT_FAIRNESS_SMALL_COMPONENT_TRIANGLES;

    if (aSmall !== bSmall) return aSmall ? -1 : 1;

    return b.benefitPerTriangle - a.benefitPerTriangle
      || a.addedTriangles - b.addedTriangles
      || a.geosetIndex - b.geosetIndex
      || a.faces[0] - b.faces[0];
  });

  return candidates;
}

interface ComponentFairnessBounds {
  maximum: [number, number, number];
  minimum: [number, number, number];
}

interface ComponentFairnessTrialSnapshot {
  baseVerticesLength: number;
  componentPositions: Map<number, [number, number, number]>;
  componentProtected: Map<number, number>;
  componentRigid: Map<number, number>;
  faceImportances: number[][];
  midpointKeys: number[];
  normalsLength: number;
  protectedEdges: Set<number>;
  protectedVerticesLength: number;
  refinedFaces: number[][];
  rigidVerticesLength: number;
  uvsLength: number;
  weldIdsLength: number;
}

interface ComponentFairnessAngleSummary {
  bendingEnergy: number;
  maximum: number;
  ninetieth: number;
  ninetyNinth: number;
  overFiveDegrees: number;
  overTenDegrees: number;
}

function componentFairnessDirectVertices(
  geoset: DetailedGeoset,
  faces: number[],
): Set<number> {
  const vertices = new Set<number>();

  for (const faceIndex of faces) {
    const face = faceIndex * 3;

    vertices.add(geoset.refinedFaces[face]);
    vertices.add(geoset.refinedFaces[face + 1]);
    vertices.add(geoset.refinedFaces[face + 2]);
  }

  return vertices;
}

function componentFairnessVertices(
  geoset: DetailedGeoset,
  faces: number[],
): Set<number> {
  const vertices = componentFairnessDirectVertices(geoset, faces);
  const welds = new Set<number>();

  for (const faceIndex of faces) {
    const face = faceIndex * 3;

    for (let corner = 0; corner < 3; corner++) {
      const vertex = geoset.refinedFaces[face + corner];

      vertices.add(vertex);
      welds.add(geoset.weldIds[vertex]);
    }
  }

  // Protection and fairing are weld-conforming. Include duplicate authored
  // seam occurrences in exact-state snapshots even when they meet the patch
  // only at a vertex rather than across an edge.
  for (let vertex = 0; vertex < geoset.weldIds.length; vertex++) {
    if (welds.has(geoset.weldIds[vertex])) vertices.add(vertex);
  }

  return vertices;
}

function componentFairnessBounds(
  geoset: DetailedGeoset,
  vertices: Iterable<number>,
): ComponentFairnessBounds {
  const minimum: [number, number, number] = [Infinity, Infinity, Infinity];
  const maximum: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (const vertex of vertices) {
    const offset = vertex * 3;

    for (let axis = 0; axis < 3; axis++) {
      minimum[axis] = Math.min(minimum[axis], geoset.baseVertices[offset + axis]);
      maximum[axis] = Math.max(maximum[axis], geoset.baseVertices[offset + axis]);
    }
  }

  return { maximum, minimum };
}

function componentFairnessSameBounds(
  a: ComponentFairnessBounds,
  b: ComponentFairnessBounds,
): boolean {
  return a.minimum.every((value, axis) => value === b.minimum[axis])
    && a.maximum.every((value, axis) => value === b.maximum[axis]);
}

function componentFairnessRecords(
  geoset: DetailedGeoset,
  faces: number[],
): Map<number, AdaptiveCurvatureEdgeRecord> {
  const records = new Map<number, AdaptiveCurvatureEdgeRecord>();

  for (let index = 0; index < faces.length; index++) {
    const face = faces[index] * 3;
    const a = geoset.refinedFaces[face];
    const b = geoset.refinedFaces[face + 1];
    const c = geoset.refinedFaces[face + 2];
    const normal = adaptiveFaceNormal(geoset.baseVertices, a, b, c);
    const visible = detailedFaceVisibleAtVertices(geoset, a, b, c);

    recordAdaptiveCurvatureEdge(records, geoset, a, b, c, 0, index, normal, visible);
    recordAdaptiveCurvatureEdge(records, geoset, b, c, a, 1, index, normal, visible);
    recordAdaptiveCurvatureEdge(records, geoset, c, a, b, 2, index, normal, visible);
  }

  return records;
}

function componentFairnessAngleSummary(
  records: Map<number, AdaptiveCurvatureEdgeRecord>,
  printScale: number,
): ComponentFairnessAngleSummary {
  const angles: number[] = [];
  let maximum = 0;

  for (const record of records.values()) {
    const metric = adaptiveEdgeMetric(record, printScale);

    if (metric) {
      angles.push(metric.angleDegrees);
      maximum = Math.max(maximum, metric.angleDegrees);
    }
  }

  return {
    bendingEnergy: angles.reduce((sum, angle) => {
      const radians = angle * Math.PI / 180;

      return sum + radians * radians;
    }, 0),
    maximum,
    ninetieth: adaptiveQuantile(angles, 0.9),
    ninetyNinth: adaptiveQuantile(angles, 0.99),
    overFiveDegrees: angles.reduce((count, angle) => count + (angle > 5 ? 1 : 0), 0),
    overTenDegrees: angles.reduce((count, angle) => count + (angle > 10 ? 1 : 0), 0),
  };
}

function componentFairnessChildFaces(faces: number[]): number[] {
  const sorted = faces.slice().sort((a, b) => a - b);
  const children: number[] = [];

  for (let rank = 0; rank < sorted.length; rank++) {
    const start = sorted[rank] + rank * 3;

    children.push(start, start + 1, start + 2, start + 3);
  }

  return children;
}

function componentFairnessTrialSnapshot(
  geosets: DetailedGeoset[],
  candidate: ComponentFairnessCandidate,
  marks: Uint8Array,
): ComponentFairnessTrialSnapshot {
  const geoset = geosets[candidate.geosetIndex];
  const vertices = componentFairnessVertices(geoset, candidate.faces);
  const componentPositions = new Map<number, [number, number, number]>();
  const componentProtected = new Map<number, number>();
  const componentRigid = new Map<number, number>();
  const adaptiveSnapshot = adaptivePassSnapshots(geosets, marks)[candidate.geosetIndex];

  for (const vertex of vertices) {
    const offset = vertex * 3;

    componentPositions.set(vertex, [
      geoset.baseVertices[offset],
      geoset.baseVertices[offset + 1],
      geoset.baseVertices[offset + 2],
    ]);
    componentProtected.set(vertex, geoset.protectedVertices[vertex]);
    componentRigid.set(vertex, geoset.rigidVertices[vertex]);
  }

  return {
    baseVerticesLength: geoset.baseVertices.length,
    componentPositions,
    componentProtected,
    componentRigid,
    faceImportances: geosets.map((item) => item.faceImportances),
    midpointKeys: adaptiveSnapshot.midpointKeys,
    normalsLength: geoset.normals.length,
    protectedEdges: new Set<number>(geoset.protectedEdges),
    protectedVerticesLength: geoset.protectedVertices.length,
    refinedFaces: geosets.map((item) => item.refinedFaces),
    rigidVerticesLength: geoset.rigidVertices.length,
    uvsLength: geoset.uvs.length,
    weldIdsLength: geoset.weldIds.length,
  };
}

function rollbackComponentFairnessTrial(
  geosets: DetailedGeoset[],
  candidate: ComponentFairnessCandidate,
  snapshot: ComponentFairnessTrialSnapshot,
): void {
  const geoset = geosets[candidate.geosetIndex];

  for (let index = 0; index < geosets.length; index++) {
    geosets[index].faceImportances = snapshot.faceImportances[index];
    geosets[index].refinedFaces = snapshot.refinedFaces[index];
  }

  geoset.baseVertices.length = snapshot.baseVerticesLength;
  geoset.normals.length = snapshot.normalsLength;
  geoset.protectedEdges = new Set<number>(snapshot.protectedEdges);
  geoset.protectedVertices.length = snapshot.protectedVerticesLength;
  geoset.rigidVertices.length = snapshot.rigidVerticesLength;
  geoset.uvs.length = snapshot.uvsLength;
  geoset.weldIds.length = snapshot.weldIdsLength;

  for (const [vertex, position] of snapshot.componentPositions) {
    const offset = vertex * 3;

    geoset.baseVertices[offset] = position[0];
    geoset.baseVertices[offset + 1] = position[1];
    geoset.baseVertices[offset + 2] = position[2];
    geoset.protectedVertices[vertex] = snapshot.componentProtected.get(vertex)!;
    geoset.rigidVertices[vertex] = snapshot.componentRigid.get(vertex)!;
  }

  for (const key of snapshot.midpointKeys) geoset.midpointVertices.delete(key);
}

function componentFairnessFixedEdgesImprove(
  geoset: DetailedGeoset,
  candidate: ComponentFairnessCandidate,
  childRecords: Map<number, AdaptiveCurvatureEdgeRecord>,
  printScale: number,
): boolean {
  const metrics: AdaptiveCurvatureEdgeMetric[] = [];
  let boundaryEdges = 0;

  for (const record of childRecords.values()) {
    if (record.count === 1) boundaryEdges += 1;
    else if (record.count !== 2) return false;
  }

  if (boundaryEdges !== candidate.boundaryEdges * 2) return false;

  for (const [key, record] of candidate.records) {
    const midpoint = geoset.midpointVertices.get(pairedVertexKey(record.firstA, record.firstB));

    if (midpoint === undefined || childRecords.has(key)) return false;

    const weldA = geoset.weldIds[record.firstA];
    const weldB = geoset.weldIds[record.firstB];
    const weldMidpoint = geoset.weldIds[midpoint];
    const first = childRecords.get(pairedVertexKey(weldA, weldMidpoint));
    const second = childRecords.get(pairedVertexKey(weldMidpoint, weldB));

    if (!first || first.count !== record.count || !second || second.count !== record.count) {
      return false;
    }

    const baselineMetric = adaptiveEdgeMetric(record, printScale);

    if (baselineMetric) {
      const firstMetric = adaptiveEdgeMetric(first, printScale);
      const secondMetric = adaptiveEdgeMetric(second, printScale);

      if (!firstMetric || !secondMetric) return false;

      metrics.push({
        angleDegrees: Math.max(firstMetric.angleDegrees, secondMetric.angleDegrees),
        errorMm: Math.max(firstMetric.errorMm, secondMetric.errorMm),
      });
    }
  }

  const after = adaptiveValidationSummary(metrics);
  const before = candidate.baseline;

  return after.metricCount === before.metricCount
    && after.overFiveDegrees <= before.overFiveDegrees
    && after.overTenDegrees <= before.overTenDegrees
    && after.errorNinetieth <= before.errorNinetieth + 1e-12
    && after.errorNinetyNinth <= before.errorNinetyNinth + 1e-12
    && after.errorMaximum <= before.errorMaximum + 1e-12
    && after.errorSum < before.errorSum - 1e-12;
}

interface ComponentFairnessRelaxationResult {
  after: ComponentFairnessAngleSummary;
  before: ComponentFairnessAngleSummary;
  maximumDisplacement: number;
  movedVertices: number;
  valid: boolean;
}

function componentFairnessMedian(values: number[]): number {
  if (values.length === 0) return 0;

  values.sort((a, b) => a - b);

  const middle = Math.floor(values.length / 2);

  return values.length % 2 === 0
    ? (values[middle - 1] + values[middle]) * 0.5
    : values[middle];
}

function componentFairnessFaceOrientationsValid(
  geoset: DetailedGeoset,
  faces: number[],
  references: Map<number, [number, number, number]>,
): boolean {
  for (const faceIndex of faces) {
    const face = faceIndex * 3;
    const a = geoset.refinedFaces[face];
    const b = geoset.refinedFaces[face + 1];
    const c = geoset.refinedFaces[face + 2];
    const reference = references.get(faceIndex);

    if (!reference || !adaptiveFaceNormal(geoset.baseVertices, a, b, c)
      || triangleOrientationAgainst(
        geoset.baseVertices,
        a,
        b,
        c,
        reference[0],
        reference[1],
        reference[2],
      ) <= 0) {
      return false;
    }
  }

  return true;
}

function relaxComponentFairnessPatch(
  geoset: DetailedGeoset,
  faces: number[],
  bounds: ComponentFairnessBounds,
  printScale: number,
  maximumDisplacementMm = COMPONENT_FAIRNESS_MAXIMUM_DISPLACEMENT_MM,
  maximumEdgeDisplacementRatio = COMPONENT_FAIRNESS_MAXIMUM_EDGE_DISPLACEMENT_RATIO,
  relaxationPairs = COMPONENT_FAIRNESS_RELAXATION_PAIRS,
  requireNonWorseningP90 = false,
): ComponentFairnessRelaxationResult {
  const patchVertices = new Set<number>();
  const verticesByWeld = new Map<number, number[]>();
  const neighbors = new Map<number, Set<number>>();
  const references = new Map<number, [number, number, number]>();

  for (const faceIndex of faces) {
    const face = faceIndex * 3;
    const a = geoset.refinedFaces[face];
    const b = geoset.refinedFaces[face + 1];
    const c = geoset.refinedFaces[face + 2];
    const normal = adaptiveFaceNormal(geoset.baseVertices, a, b, c);

    if (!normal || !detailedFaceVisibleAtVertices(geoset, a, b, c)) {
      return {
        after: componentFairnessAngleSummary(new Map(), printScale),
        before: componentFairnessAngleSummary(new Map(), printScale),
        maximumDisplacement: 0,
        movedVertices: 0,
        valid: false,
      };
    }

    references.set(faceIndex, normal);

    for (const vertex of [a, b, c]) patchVertices.add(vertex);

    const weldA = geoset.weldIds[a];
    const weldB = geoset.weldIds[b];
    const weldC = geoset.weldIds[c];

    if (weldA === weldB || weldB === weldC || weldC === weldA) {
      return {
        after: componentFairnessAngleSummary(new Map(), printScale),
        before: componentFairnessAngleSummary(new Map(), printScale),
        maximumDisplacement: 0,
        movedVertices: 0,
        valid: false,
      };
    }

    for (const weld of [weldA, weldB, weldC]) {
      if (!neighbors.has(weld)) neighbors.set(weld, new Set<number>());
    }

    neighbors.get(weldA)!.add(weldB);
    neighbors.get(weldA)!.add(weldC);
    neighbors.get(weldB)!.add(weldA);
    neighbors.get(weldB)!.add(weldC);
    neighbors.get(weldC)!.add(weldA);
    neighbors.get(weldC)!.add(weldB);
  }

  for (const vertex of patchVertices) {
    const weld = geoset.weldIds[vertex];
    let vertices = verticesByWeld.get(weld);

    if (!vertices) {
      vertices = [];
      verticesByWeld.set(weld, vertices);
    }

    vertices.push(vertex);
  }

  const recordsBefore = componentFairnessRecords(geoset, faces);
  const before = componentFairnessAngleSummary(recordsBefore, printScale);
  const pinnedWelds = new Set<number>();

  for (const record of recordsBefore.values()) {
    if (record.count === 1 || record.count !== 2 || record.protected
      || !record.smoothEndpointNormals || !record.validNormals
      || record.visibleOccurrences !== record.count) {
      pinnedWelds.add(geoset.weldIds[record.firstA]);
      pinnedWelds.add(geoset.weldIds[record.firstB]);
    }
  }

  const patchOccurrences = new Set<number>(patchVertices);

  for (let vertex = 0; vertex < geoset.weldIds.length; vertex++) {
    const weld = geoset.weldIds[vertex];

    if (!verticesByWeld.has(weld)) continue;

    const offset = vertex * 3;

    if (!patchOccurrences.has(vertex)
      || geoset.protectedVertices[vertex]
      || geoset.rigidVertices[vertex]
      || geoset.baseVertices[offset] === bounds.minimum[0]
      || geoset.baseVertices[offset] === bounds.maximum[0]
      || geoset.baseVertices[offset + 1] === bounds.minimum[1]
      || geoset.baseVertices[offset + 1] === bounds.maximum[1]
      || geoset.baseVertices[offset + 2] === bounds.minimum[2]
      || geoset.baseVertices[offset + 2] === bounds.maximum[2]) {
      pinnedWelds.add(weld);
    }
  }

  const original = new Map<number, [number, number, number]>();
  const maximumDisplacements = new Map<number, number>();
  const safePrintScale = Number.isFinite(printScale) && printScale > 0 ? printScale : 1;

  for (const [weld, vertices] of verticesByWeld) {
    const vertex = vertices[0];
    const offset = vertex * 3;
    const position: [number, number, number] = [
      geoset.baseVertices[offset],
      geoset.baseVertices[offset + 1],
      geoset.baseVertices[offset + 2],
    ];

    original.set(weld, position);

    const lengths: number[] = [];

    for (const neighbor of neighbors.get(weld) || []) {
      const neighborVertices = verticesByWeld.get(neighbor);

      if (!neighborVertices) continue;

      const neighborOffset = neighborVertices[0] * 3;
      const length = Math.hypot(
        geoset.baseVertices[neighborOffset] - position[0],
        geoset.baseVertices[neighborOffset + 1] - position[1],
        geoset.baseVertices[neighborOffset + 2] - position[2],
      );

      if (Number.isFinite(length) && length > 1e-8) lengths.push(length);
    }

    maximumDisplacements.set(weld, pinnedWelds.has(weld) ? 0 : Math.min(
      maximumDisplacementMm / safePrintScale,
      componentFairnessMedian(lengths) * maximumEdgeDisplacementRatio,
    ));
  }

  const relaxationCoefficients: number[] = [];

  for (let pair = 0; pair < relaxationPairs; pair++) {
    relaxationCoefficients.push(COMPONENT_FAIRNESS_LAMBDA, COMPONENT_FAIRNESS_MU);
  }

  for (const coefficient of relaxationCoefficients) {
    const normalSums = new Map<number, [number, number, number]>();

    for (const weld of verticesByWeld.keys()) normalSums.set(weld, [0, 0, 0]);

    for (const faceIndex of faces) {
      const face = faceIndex * 3;
      const a = geoset.refinedFaces[face];
      const b = geoset.refinedFaces[face + 1];
      const c = geoset.refinedFaces[face + 2];
      const offsetA = a * 3;
      const offsetB = b * 3;
      const offsetC = c * 3;
      const abx = geoset.baseVertices[offsetB] - geoset.baseVertices[offsetA];
      const aby = geoset.baseVertices[offsetB + 1] - geoset.baseVertices[offsetA + 1];
      const abz = geoset.baseVertices[offsetB + 2] - geoset.baseVertices[offsetA + 2];
      const acx = geoset.baseVertices[offsetC] - geoset.baseVertices[offsetA];
      const acy = geoset.baseVertices[offsetC + 1] - geoset.baseVertices[offsetA + 1];
      const acz = geoset.baseVertices[offsetC + 2] - geoset.baseVertices[offsetA + 2];
      const crossX = aby * acz - abz * acy;
      const crossY = abz * acx - abx * acz;
      const crossZ = abx * acy - aby * acx;

      for (const weld of [geoset.weldIds[a], geoset.weldIds[b], geoset.weldIds[c]]) {
        const sum = normalSums.get(weld)!;

        sum[0] += crossX;
        sum[1] += crossY;
        sum[2] += crossZ;
      }
    }

    const next = new Map<number, [number, number, number]>();

    for (const [weld, vertices] of verticesByWeld) {
      const vertex = vertices[0];
      const offset = vertex * 3;
      const current: [number, number, number] = [
        geoset.baseVertices[offset],
        geoset.baseVertices[offset + 1],
        geoset.baseVertices[offset + 2],
      ];
      const maximumDisplacement = maximumDisplacements.get(weld) || 0;
      const adjacent = neighbors.get(weld);
      const normal = normalSums.get(weld)!;
      const normalLength = Math.hypot(normal[0], normal[1], normal[2]);

      if (maximumDisplacement <= 0 || !adjacent || adjacent.size === 0
        || !Number.isFinite(normalLength) || normalLength <= 1e-8) {
        next.set(weld, current);
        continue;
      }

      normal[0] /= normalLength;
      normal[1] /= normalLength;
      normal[2] /= normalLength;

      const average: [number, number, number] = [0, 0, 0];
      let count = 0;

      for (const neighbor of adjacent) {
        const neighborVertices = verticesByWeld.get(neighbor);

        if (!neighborVertices) continue;

        const neighborOffset = neighborVertices[0] * 3;

        average[0] += geoset.baseVertices[neighborOffset];
        average[1] += geoset.baseVertices[neighborOffset + 1];
        average[2] += geoset.baseVertices[neighborOffset + 2];
        count += 1;
      }

      if (count === 0) {
        next.set(weld, current);
        continue;
      }

      average[0] /= count;
      average[1] /= count;
      average[2] /= count;

      const projection = (average[0] - current[0]) * normal[0]
        + (average[1] - current[1]) * normal[1]
        + (average[2] - current[2]) * normal[2];
      const proposed: [number, number, number] = [
        current[0] + normal[0] * projection * coefficient,
        current[1] + normal[1] * projection * coefficient,
        current[2] + normal[2] * projection * coefficient,
      ];
      const source = original.get(weld)!;
      const dx = proposed[0] - source[0];
      const dy = proposed[1] - source[1];
      const dz = proposed[2] - source[2];
      const displacement = Math.hypot(dx, dy, dz);

      if (Number.isFinite(displacement) && displacement > maximumDisplacement) {
        const scale = maximumDisplacement / displacement;

        proposed[0] = source[0] + dx * scale;
        proposed[1] = source[1] + dy * scale;
        proposed[2] = source[2] + dz * scale;
      }

      for (let axis = 0; axis < 3; axis++) {
        proposed[axis] = Math.max(bounds.minimum[axis], Math.min(bounds.maximum[axis], proposed[axis]));
      }

      next.set(weld, proposed);
    }

    for (const [weld, position] of next) {
      for (const vertex of verticesByWeld.get(weld)!) {
        const offset = vertex * 3;

        geoset.baseVertices[offset] = position[0];
        geoset.baseVertices[offset + 1] = position[1];
        geoset.baseVertices[offset + 2] = position[2];
      }
    }

    if (!componentFairnessFaceOrientationsValid(geoset, faces, references)) {
      return {
        after: before,
        before,
        maximumDisplacement: 0,
        movedVertices: 0,
        valid: false,
      };
    }
  }

  let maximumDisplacement = 0;
  let movedVertices = 0;

  for (const [weld, vertices] of verticesByWeld) {
    const vertex = vertices[0];
    const offset = vertex * 3;
    const source = original.get(weld)!;
    const displacement = Math.hypot(
      geoset.baseVertices[offset] - source[0],
      geoset.baseVertices[offset + 1] - source[1],
      geoset.baseVertices[offset + 2] - source[2],
    );

    if (displacement > 1e-12) {
      movedVertices += vertices.length;
      maximumDisplacement = Math.max(maximumDisplacement, displacement);
    }

    if (displacement > (maximumDisplacements.get(weld) || 0) + 1e-12) {
      return { after: before, before, maximumDisplacement, movedVertices, valid: false };
    }

    if (pinnedWelds.has(weld) && (
      geoset.baseVertices[offset] !== source[0]
      || geoset.baseVertices[offset + 1] !== source[1]
      || geoset.baseVertices[offset + 2] !== source[2]
    )) {
      return { after: before, before, maximumDisplacement, movedVertices, valid: false };
    }
  }

  const afterBounds = componentFairnessBounds(geoset, patchVertices);
  const recordsAfter = componentFairnessRecords(geoset, faces);
  const after = componentFairnessAngleSummary(recordsAfter, printScale);
  const p90Valid = requireNonWorseningP90
    ? after.ninetieth <= before.ninetieth + 1e-12
    : after.ninetieth < COMPONENT_FAIRNESS_MAXIMUM_P90_ANGLE_DEGREES;
  const valid = movedVertices > 0
    && componentFairnessSameBounds(bounds, afterBounds)
    && p90Valid
    && after.ninetyNinth <= before.ninetyNinth + 1e-12
    && after.maximum <= before.maximum + 1e-12
    && after.overFiveDegrees <= before.overFiveDegrees
    && after.overTenDegrees <= before.overTenDegrees
    && after.bendingEnergy < before.bendingEnergy - 1e-12;

  return { after, before, maximumDisplacement, movedVertices, valid };
}

interface LargeSurfaceFairnessCandidate {
  bendingEnergy: number;
  faces: number[];
  geosetIndex: number;
}

interface LargeSurfaceFairnessPlan {
  bendingEnergyAfter: number;
  bendingEnergyBefore: number;
  candidatePatches: number;
  maximumDisplacement: number;
  movedVertices: number;
  relaxedPatches: number;
}

/**
 * Split a posed geoset into smooth face patches. Unlike component fairness,
 * this deliberately cuts at protected seams and hard edges instead of
 * rejecting the whole connected object. The pass only moves existing x64
 * vertices, so those cuts cannot create T-junctions; every cut weld is pinned
 * bit-exact by relaxComponentFairnessPatch.
 */
function largeSurfaceFairnessCandidatesForGeoset(
  geoset: DetailedGeoset,
  geosetIndex: number,
  printScale: number,
): LargeSurfaceFairnessCandidate[] {
  const faces = geoset.refinedFaces;
  const faceCount = Math.floor(faces.length / 3);

  if (faceCount < LARGE_SURFACE_FAIRNESS_MINIMUM_FACES) return [];

  const parent = new Int32Array(faceCount);
  const ranks = new Uint8Array(faceCount);
  const eligibleFaces = new Uint8Array(faceCount);
  const records = new Map<number, AdaptiveCurvatureEdgeRecord>();

  for (let faceIndex = 0; faceIndex < faceCount; faceIndex++) {
    parent[faceIndex] = faceIndex;
    const face = faceIndex * 3;
    const a = faces[face];
    const b = faces[face + 1];
    const c = faces[face + 2];
    const normal = adaptiveFaceNormal(geoset.baseVertices, a, b, c);
    const visible = detailedFaceVisibleAtVertices(geoset, a, b, c);

    eligibleFaces[faceIndex] = normal && visible ? 1 : 0;

    const edgeVertices: [number, number, number, number][] = [
      [a, b, c, 0],
      [b, c, a, 1],
      [c, a, b, 2],
    ];

    for (const [edgeA, edgeB, opposite, edge] of edgeVertices) {
      if (geoset.weldIds[edgeA] === geoset.weldIds[edgeB]) {
        eligibleFaces[faceIndex] = 0;
        continue;
      }

      recordAdaptiveCurvatureEdge(
        records,
        geoset,
        edgeA,
        edgeB,
        opposite,
        edge,
        faceIndex,
        normal,
        visible,
      );
    }
  }

  for (const record of records.values()) {
    if (record.count !== 2 || record.protected || !record.smoothEndpointNormals
      || !record.validNormals || record.visibleOccurrences !== 2) {
      continue;
    }

    const firstFace = Math.floor(record.firstOccurrence / 4);
    const secondFace = Math.floor(record.secondOccurrence / 4);

    if (firstFace !== secondFace && eligibleFaces[firstFace] && eligibleFaces[secondFace]) {
      componentFairnessUnion(parent, ranks, firstFace, secondFace);
    }
  }

  const groups = new Map<number, number[]>();

  for (let faceIndex = 0; faceIndex < faceCount; faceIndex++) {
    if (!eligibleFaces[faceIndex]) continue;

    const root = componentFairnessFind(parent, faceIndex);
    let group = groups.get(root);

    if (!group) {
      group = [];
      groups.set(root, group);
    }

    group.push(faceIndex);
  }

  const candidates: LargeSurfaceFairnessCandidate[] = [];

  for (const groupFaces of groups.values()) {
    if (groupFaces.length < LARGE_SURFACE_FAIRNESS_MINIMUM_FACES) continue;

    const patchVertices = componentFairnessDirectVertices(geoset, groupFaces);
    let movable = false;

    for (const vertex of patchVertices) {
      if (!geoset.protectedVertices[vertex] && !geoset.rigidVertices[vertex]) {
        movable = true;
        break;
      }
    }

    if (!movable) continue;

    const summary = componentFairnessAngleSummary(
      componentFairnessRecords(geoset, groupFaces),
      printScale,
    );

    if (summary.bendingEnergy <= 1e-12 || summary.maximum <= 0) continue;

    candidates.push({
      bendingEnergy: summary.bendingEnergy,
      faces: groupFaces,
      geosetIndex,
    });
  }

  return candidates;
}

function refineLargeSurfaceFairness(
  geosets: DetailedGeoset[],
  printScale: number,
): LargeSurfaceFairnessPlan {
  const safePrintScale = Number.isFinite(printScale) && printScale > 0 ? printScale : 1;
  const candidates: LargeSurfaceFairnessCandidate[] = [];

  for (let geosetIndex = 0; geosetIndex < geosets.length; geosetIndex++) {
    candidates.push(...largeSurfaceFairnessCandidatesForGeoset(
      geosets[geosetIndex],
      geosetIndex,
      safePrintScale,
    ));
  }

  // Broad surfaces are the target. Process them before small curved patches;
  // the hard cap keeps pathological assets from multiplying export time.
  candidates.sort((a, b) => b.faces.length - a.faces.length
    || b.bendingEnergy - a.bendingEnergy
    || a.geosetIndex - b.geosetIndex
    || a.faces[0] - b.faces[0]);

  let bendingEnergyAfter = 0;
  let bendingEnergyBefore = 0;
  let maximumDisplacement = 0;
  let movedVertices = 0;
  let relaxedPatches = 0;

  for (const candidate of candidates.slice(0, LARGE_SURFACE_FAIRNESS_MAXIMUM_PATCHES)) {
    const geoset = geosets[candidate.geosetIndex];
    const vertices = componentFairnessDirectVertices(geoset, candidate.faces);
    const bounds = componentFairnessBounds(geoset, vertices);
    const positions = new Map<number, [number, number, number]>();

    for (const vertex of vertices) {
      const offset = vertex * 3;

      positions.set(vertex, [
        geoset.baseVertices[offset],
        geoset.baseVertices[offset + 1],
        geoset.baseVertices[offset + 2],
      ]);
    }

    // Try the small organic-surface improvement first, then fall back
    // deterministically until every existing orientation/roughness guard is
    // satisfied. Hard seams and patch bounds remain pinned in every profile.
    const standardProfile: readonly [number, number, number] = [
      LARGE_SURFACE_FAIRNESS_MAXIMUM_DISPLACEMENT_MM,
      LARGE_SURFACE_FAIRNESS_MAXIMUM_EDGE_DISPLACEMENT_RATIO,
      LARGE_SURFACE_FAIRNESS_RELAXATION_PAIRS,
    ];
    const primaryProfile: readonly [number, number, number] = candidate.faces.length
      >= LARGE_SURFACE_FAIRNESS_VERY_LARGE_MINIMUM_FACES
      ? [LARGE_SURFACE_FAIRNESS_VERY_LARGE_MAXIMUM_DISPLACEMENT_MM,
        LARGE_SURFACE_FAIRNESS_VERY_LARGE_MAXIMUM_EDGE_DISPLACEMENT_RATIO,
        LARGE_SURFACE_FAIRNESS_VERY_LARGE_RELAXATION_PAIRS]
      : standardProfile;
    const profiles: ReadonlyArray<readonly [number, number, number]> = [
      primaryProfile,
      ...(primaryProfile === standardProfile ? [] : [standardProfile]),
      [0.125, 0.275, 5],
      [0.10, 0.25, 4],
      [0.075, 0.20, 3],
      [0.05, 0.18, 3],
      [0.025, 0.15, 2],
    ];
    let relaxation: ComponentFairnessRelaxationResult | null = null;

    for (const [displacementMm, edgeRatio, pairs] of profiles) {
      const trial = relaxComponentFairnessPatch(
        geoset,
        candidate.faces,
        bounds,
        safePrintScale,
        displacementMm,
        edgeRatio,
        pairs,
        true,
      );

      if (trial.valid) {
        relaxation = trial;
        break;
      }

      for (const [vertex, position] of positions) {
        const offset = vertex * 3;

        geoset.baseVertices[offset] = position[0];
        geoset.baseVertices[offset + 1] = position[1];
        geoset.baseVertices[offset + 2] = position[2];
      }
    }

    if (!relaxation) continue;

    bendingEnergyAfter += relaxation.after.bendingEnergy;
    bendingEnergyBefore += relaxation.before.bendingEnergy;
    maximumDisplacement = Math.max(maximumDisplacement, relaxation.maximumDisplacement);
    movedVertices += relaxation.movedVertices;
    relaxedPatches += 1;
  }

  return {
    bendingEnergyAfter,
    bendingEnergyBefore,
    candidatePatches: candidates.length,
    maximumDisplacement,
    movedVertices,
    relaxedPatches,
  };
}

function componentFairnessRefinementOrientationsValid(
  geoset: DetailedGeoset,
  sourceNormals: [number, number, number][],
  childFaces: number[],
): boolean {
  for (let source = 0; source < sourceNormals.length; source++) {
    const reference = sourceNormals[source];

    for (let child = 0; child < 4; child++) {
      const face = childFaces[source * 4 + child] * 3;
      const a = geoset.refinedFaces[face];
      const b = geoset.refinedFaces[face + 1];
      const c = geoset.refinedFaces[face + 2];

      if (!adaptiveFaceNormal(geoset.baseVertices, a, b, c)
        || triangleOrientationAgainst(
          geoset.baseVertices,
          a,
          b,
          c,
          reference[0],
          reference[1],
          reference[2],
        ) <= 0) {
        return false;
      }
    }
  }

  return true;
}

function componentFairnessRemapFace(face: number, refinedFaces: number[]): number {
  let minimum = 0;
  let maximum = refinedFaces.length;

  while (minimum < maximum) {
    const middle = Math.floor((minimum + maximum) * 0.5);

    if (refinedFaces[middle] < face) minimum = middle + 1;
    else maximum = middle;
  }

  return face + minimum * 3;
}

function refineComponentFairness(
  geosets: DetailedGeoset[],
  requestedMaximumTriangles: number,
  printScale: number,
): ComponentFairnessPlan {
  const initialTriangleCount = geosets.reduce(
    (sum, geoset) => sum + Math.floor(geoset.refinedFaces.length / 3),
    0,
  );
  const requestedMaximum = Number.isFinite(requestedMaximumTriangles)
    ? Math.max(initialTriangleCount, Math.floor(requestedMaximumTriangles))
    : initialTriangleCount;
  const growthMaximum = initialTriangleCount
    + Math.floor(initialTriangleCount * COMPONENT_FAIRNESS_MAXIMUM_GROWTH_RATIO);
  const maximumTriangles = Math.min(requestedMaximum, growthMaximum);
  const safePrintScale = Number.isFinite(printScale) && printScale > 0 ? printScale : 1;
  const candidates = discoverComponentFairnessCandidates(geosets, safePrintScale);
  const nextWeldId = { value: 0 };
  let triangleCount = initialTriangleCount;
  let addedTriangles = 0;
  let bendingEnergyAfter = 0;
  let bendingEnergyBefore = 0;
  let limited = false;
  let maximumDisplacement = 0;
  let movedVertices = 0;
  let parentEdges = 0;
  let refinedComponents = 0;

  for (const geoset of geosets) {
    for (const weldId of geoset.weldIds) {
      nextWeldId.value = Math.max(nextWeldId.value, weldId + 1);
    }
  }

  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
    const candidate = candidates[candidateIndex];

    if (triangleCount + candidate.addedTriangles > maximumTriangles) {
      limited = true;
      continue;
    }

    const geoset = geosets[candidate.geosetIndex];
    const sourceFaces = candidate.faces.slice().sort((a, b) => a - b);
    const sourceVertices = componentFairnessDirectVertices(geoset, sourceFaces);
    const sourceBounds = componentFairnessBounds(geoset, sourceVertices);
    const sourceNormals: [number, number, number][] = [];
    let sourceValid = true;

    for (const faceIndex of sourceFaces) {
      const face = faceIndex * 3;
      const normal = adaptiveFaceNormal(
        geoset.baseVertices,
        geoset.refinedFaces[face],
        geoset.refinedFaces[face + 1],
        geoset.refinedFaces[face + 2],
      );

      if (!normal) {
        sourceValid = false;
        break;
      }

      sourceNormals.push(normal);
    }

    if (!sourceValid) {
      limited = true;
      continue;
    }

    const marks = new Uint8Array(triangleCount);
    let triangleOffset = 0;

    for (let geosetIndex = 0; geosetIndex < geosets.length; geosetIndex++) {
      if (geosetIndex === candidate.geosetIndex) {
        for (const face of sourceFaces) marks[triangleOffset + face] = 7;
      }

      triangleOffset += Math.floor(geosets[geosetIndex].refinedFaces.length / 3);
    }

    const snapshot = componentFairnessTrialSnapshot(geosets, candidate, marks);
    const previousNextWeldId = nextWeldId.value;

    refineMarkedFaces(geosets, marks, 1, new Map<number, WeldMidpointInfo>(), nextWeldId);

    const childFaces = componentFairnessChildFaces(sourceFaces);
    const childVertices = componentFairnessDirectVertices(geoset, childFaces);
    let valid = componentFairnessRefinementOrientationsValid(
      geoset,
      sourceNormals,
      childFaces,
    ) && componentFairnessSameBounds(
      sourceBounds,
      componentFairnessBounds(geoset, childVertices),
    );

    if (valid) {
      for (const [vertex, position] of snapshot.componentPositions) {
        const offset = vertex * 3;

        if (geoset.baseVertices[offset] !== position[0]
          || geoset.baseVertices[offset + 1] !== position[1]
          || geoset.baseVertices[offset + 2] !== position[2]) {
          valid = false;
          break;
        }
      }
    }

    let childRecords = componentFairnessRecords(geoset, childFaces);

    valid = valid && componentFairnessFixedEdgesImprove(
      geoset,
      candidate,
      childRecords,
      safePrintScale,
    );

    const relaxation = valid
      ? relaxComponentFairnessPatch(geoset, childFaces, sourceBounds, safePrintScale)
      : {
        after: componentFairnessAngleSummary(childRecords, safePrintScale),
        before: componentFairnessAngleSummary(childRecords, safePrintScale),
        maximumDisplacement: 0,
        movedVertices: 0,
        valid: false,
      };

    if (valid && relaxation.valid) {
      childRecords = componentFairnessRecords(geoset, childFaces);
      valid = componentFairnessFixedEdgesImprove(
        geoset,
        candidate,
        childRecords,
        safePrintScale,
      );
    } else {
      valid = false;
    }

    if (!valid) {
      rollbackComponentFairnessTrial(geosets, candidate, snapshot);
      nextWeldId.value = previousNextWeldId;
      limited = true;
      continue;
    }

    triangleCount += candidate.addedTriangles;
    addedTriangles += candidate.addedTriangles;
    bendingEnergyAfter += relaxation.after.bendingEnergy;
    bendingEnergyBefore += relaxation.before.bendingEnergy;
    maximumDisplacement = Math.max(maximumDisplacement, relaxation.maximumDisplacement);
    movedVertices += relaxation.movedVertices;
    parentEdges += candidate.records.size;
    refinedComponents += 1;

    // Each marked parent is replaced inline by four children. Remap every
    // still-pending disconnected component in this geoset deterministically.
    for (let later = candidateIndex + 1; later < candidates.length; later++) {
      const pending = candidates[later];

      if (pending.geosetIndex === candidate.geosetIndex) {
        pending.faces = pending.faces.map((face) => componentFairnessRemapFace(face, sourceFaces));
      }
    }
  }

  return {
    addedTriangles,
    bendingEnergyAfter,
    bendingEnergyBefore,
    candidateComponents: candidates.length,
    limited,
    maximumDisplacement,
    movedVertices,
    parentEdges,
    refinedComponents,
  };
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
  const weldMidpoints = new Map<number, WeldMidpointInfo>();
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

function sampledImportance(map: ImportanceScalarMap | null, u: number, v: number): number {
  const pixels = map && map.importancePixels;

  if (!map || !pixels || pixels.length !== map.width * map.height) {
    return 0;
  }

  if (map.wrapS) {
    u -= Math.floor(u);
  } else {
    u = Math.max(0, Math.min(1, u));
  }

  if (map.wrapT) {
    v -= Math.floor(v);
  } else {
    v = Math.max(0, Math.min(1, v));
  }

  const fx = u * (map.width - 1);
  const fy = v * (map.height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = map.wrapS ? (x0 + 1) % map.width : Math.min(x0 + 1, map.width - 1);
  const y1 = map.wrapT ? (y0 + 1) % map.height : Math.min(y0 + 1, map.height - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = pixels[y0 * map.width + x0] * (1 - tx) + pixels[y0 * map.width + x1] * tx;
  const b = pixels[y1 * map.width + x0] * (1 - tx) + pixels[y1 * map.width + x1] * tx;

  return (a * (1 - ty) + b * ty) / 255;
}

function detailedFaceVisibleAtVertices(geoset: DetailedGeoset, a: number, b: number, c: number): boolean {
  if (!geoset.coverage) {
    return true;
  }

  let u = 0;
  let v = 0;

  if (geoset.hasUvs) {
    u = (geoset.uvs[a * 2] + geoset.uvs[b * 2] + geoset.uvs[c * 2]) / 3;
    v = (geoset.uvs[a * 2 + 1] + geoset.uvs[b * 2 + 1] + geoset.uvs[c * 2 + 1]) / 3;
  }

  return sampleStlScalarMap(geoset.coverage, u, v) >= COVERAGE_ALPHA_THRESHOLD;
}

function prepareDetailedVertices(
  geoset: DetailedGeoset,
  options: DetailedPosedStlOptions,
  smoothingPasses: number,
): number {
  const vertexCount = Math.floor(geoset.baseVertices.length / 3);
  const heights = new Float32Array(vertexCount);
  const importance = geoset.relief && (<ImportanceScalarMap>geoset.relief).importancePixels
    ? new Float32Array(vertexCount)
    : undefined;

  if (geoset.relief) {
    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const uvOffset = vertex * 2;
      const u = geoset.hasUvs ? geoset.uvs[uvOffset] : 0;
      const v = geoset.hasUvs ? geoset.uvs[uvOffset + 1] : 0;

      heights[vertex] = sampleStlScalarMap(geoset.relief, u, v);

      if (importance) {
        importance[vertex] = sampledImportance(<ImportanceScalarMap>geoset.relief, u, v);
      }
    }
  }

  let visibleFaces: Uint8Array | undefined;
  let vertexVisibility: Uint8Array | undefined;

  if (geoset.coverage) {
    const faceCount = Math.floor(geoset.refinedFaces.length / 3);

    visibleFaces = new Uint8Array(faceCount);
    vertexVisibility = new Uint8Array(vertexCount);

    for (let face = 0, faceIndex = 0; face + 2 < geoset.refinedFaces.length; face += 3, faceIndex++) {
      const a = geoset.refinedFaces[face];
      const b = geoset.refinedFaces[face + 1];
      const c = geoset.refinedFaces[face + 2];
      const visible = detailedFaceVisibleAtVertices(geoset, a, b, c);
      const visibility = visible ? 1 : 2;

      visibleFaces[faceIndex] = visible ? 1 : 0;
      vertexVisibility[a] |= visibility;
      vertexVisibility[b] |= visibility;
      vertexVisibility[c] |= visibility;
    }
  }

  let affectedVertices = 0;

  if (geoset.relief && options.reliefDepth !== 0 && smoothingPasses > 0) {
    affectedVertices = smoothStlRelief({
      baseVertices: geoset.baseVertices,
      faces: geoset.refinedFaces,
      heights,
      importance,
      normals: geoset.normals,
      passes: smoothingPasses,
      protectedVertices: geoset.protectedVertices,
      visibleFaces,
      vertexVisibility,
    }).affectedVertices;
  }

  const reliefScale = (options.invertRelief ? -1 : 1) * options.reliefDepth;
  const vertices = new Float32Array(geoset.baseVertices.length);

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const offset = vertex * 3;
    const height = geoset.relief ? heights[vertex] * reliefScale : 0;

    vertices[offset] = geoset.baseVertices[offset] + geoset.normals[offset] * height;
    vertices[offset + 1] = geoset.baseVertices[offset + 1] + geoset.normals[offset + 1] * height;
    vertices[offset + 2] = geoset.baseVertices[offset + 2] + geoset.normals[offset + 2] * height;
  }

  geoset.vertices = vertices;
  return affectedVertices;
}

/**
 * A Warcraft mesh commonly duplicates the same physical vertex at UV, normal,
 * and material seams. Relief sampling happens per duplicate because each copy
 * has its own UV, but an STL has no seam metadata: slightly different displaced
 * positions turn every formerly shared edge into two open boundary edges.
 *
 * Reconcile only copies whose posed base positions still coincide. Averaging
 * their proposed relief positions preserves the available detail on both sides
 * while guaranteeing one exact Float32 position for the printable seam. Copies
 * animated to genuinely different positions are deliberately left separate.
 */
function reconcileReliefWeldPositions(geoset: DetailedGeoset): number {
  if (!geoset.relief || geoset.weldIds.length < 2) return 0;

  let maximumWeld = -1;

  for (const weld of geoset.weldIds) maximumWeld = Math.max(maximumWeld, weld);
  if (maximumWeld < 0) return 0;

  const firstVertices = new Int32Array(maximumWeld + 1);
  const duplicateGroups = new Map<number, number[]>();

  firstVertices.fill(-1);

  for (let vertex = 0; vertex < geoset.weldIds.length; vertex++) {
    const weld = geoset.weldIds[vertex];
    const first = firstVertices[weld];

    if (first === -1) {
      firstVertices[weld] = vertex;
      continue;
    }

    let group = duplicateGroups.get(weld);

    if (!group) {
      group = [first];
      duplicateGroups.set(weld, group);
    }
    group.push(vertex);
  }

  let reconciledVertices = 0;

  for (const group of duplicateGroups.values()) {
    const referenceOffset = group[0] * 3;
    const referenceX = geoset.baseVertices[referenceOffset];
    const referenceY = geoset.baseVertices[referenceOffset + 1];
    const referenceZ = geoset.baseVertices[referenceOffset + 2];
    const tolerance = Math.max(
      1,
      Math.abs(referenceX),
      Math.abs(referenceY),
      Math.abs(referenceZ),
    ) * 1e-5;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let compatible = true;

    for (const vertex of group) {
      const offset = vertex * 3;

      if (Math.hypot(
        geoset.baseVertices[offset] - referenceX,
        geoset.baseVertices[offset + 1] - referenceY,
        geoset.baseVertices[offset + 2] - referenceZ,
      ) > tolerance) {
        compatible = false;
        break;
      }

      sumX += geoset.vertices[offset];
      sumY += geoset.vertices[offset + 1];
      sumZ += geoset.vertices[offset + 2];
    }

    if (!compatible) continue;

    const x = Math.fround(sumX / group.length);
    const y = Math.fround(sumY / group.length);
    const z = Math.fround(sumZ / group.length);

    for (const vertex of group) {
      const offset = vertex * 3;

      geoset.vertices[offset] = x;
      geoset.vertices[offset + 1] = y;
      geoset.vertices[offset + 2] = z;
    }

    reconciledVertices += group.length;
  }

  return reconciledVertices;
}

function detailedVertexPoint(geoset: DetailedGeoset, vertex: number, out: Float32Array): void {
  const vertexOffset = vertex * 3;
  const uvOffset = vertex * 2;
  let u = 0;
  let v = 0;

  if (geoset.hasUvs) {
    u = geoset.uvs[uvOffset];
    v = geoset.uvs[uvOffset + 1];
  }

  out[0] = geoset.vertices[vertexOffset];
  out[1] = geoset.vertices[vertexOffset + 1];
  out[2] = geoset.vertices[vertexOffset + 2];
  out[3] = u;
  out[4] = v;
}

function detailedTriangleVisible(geoset: DetailedGeoset, a: Float32Array, b: Float32Array, c: Float32Array): boolean {
  if (!geoset.coverage) {
    return true;
  }

  const u = (a[3] + b[3] + c[3]) / 3;
  const v = (a[4] + b[4] + c[4]) / 3;

  return sampleStlScalarMap(geoset.coverage, u, v) >= COVERAGE_ALPHA_THRESHOLD;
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
  callback: (a: Float32Array, b: Float32Array, c: Float32Array) => void,
): void {
  const pointA = new Float32Array(5);
  const pointB = new Float32Array(5);
  const pointC = new Float32Array(5);
  const faces = geoset.refinedFaces;

  for (let face = 0; face + 2 < faces.length; face += 3) {
    detailedVertexPoint(geoset, faces[face], pointA);
    detailedVertexPoint(geoset, faces[face + 1], pointB);
    detailedVertexPoint(geoset, faces[face + 2], pointC);
    callback(pointA, pointB, pointC);
  }
}

interface DetailedOutputMesh {
  componentIds?: ArrayLike<number>;
  faces: ArrayLike<number>;
  vertices: ArrayLike<number>;
}

interface DetailedVisibleMesh extends DetailedOutputMesh {
  broadSheetFaces?: ArrayLike<number>;
  normals: ArrayLike<number>;
  sourceFaceIds?: ArrayLike<number>;
  weldIds: ArrayLike<number>;
}

interface VisibleDetailedMeshResult {
  alphaSplitBoundaryVertices: number;
  alphaCutTriangles: number;
  mesh: DetailedVisibleMesh;
}

class LocalDisjointSet {
  parents: Int32Array;

  constructor(size: number) {
    this.parents = new Int32Array(size);
    for (let index = 0; index < size; index++) this.parents[index] = index;
  }

  find(index: number): number {
    let root = index;

    while (this.parents[root] !== root) root = this.parents[root];
    while (this.parents[index] !== index) {
      const parent = this.parents[index];
      this.parents[index] = root;
      index = parent;
    }

    return root;
  }

  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);

    if (rootA !== rootB) this.parents[rootB] = rootA;
  }
}

function splitAlphaBoundaryVertexFans(
  faces: number[],
  vertices: number[],
  normals: number[],
  weldIds: number[],
  nextWeldId: { value: number },
): number {
  const edgeFaces = new Map<string, number[]>();
  const incidentFaces = new Map<number, number[]>();
  const boundaryDegree = new Map<number, number>();

  for (let face = 0; face < Math.floor(faces.length / 3); face++) {
    const triangle = [faces[face * 3], faces[face * 3 + 1], faces[face * 3 + 2]];
    const triangleWelds = triangle.map((vertex) => weldIds[vertex]);

    for (const weld of triangleWelds) {
      let incidents = incidentFaces.get(weld);

      if (!incidents) {
        incidents = [];
        incidentFaces.set(weld, incidents);
      }
      incidents.push(face);
    }

    for (let edge = 0; edge < 3; edge++) {
      const a = triangleWelds[edge];
      const b = triangleWelds[(edge + 1) % 3];
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      let occurrences = edgeFaces.get(key);

      if (!occurrences) {
        occurrences = [];
        edgeFaces.set(key, occurrences);
      }
      occurrences.push(face);
    }
  }

  for (const [key, occurrences] of edgeFaces) {
    if (occurrences.length !== 1) continue;
    const separator = key.indexOf(':');
    const a = Number(key.slice(0, separator));
    const b = Number(key.slice(separator + 1));

    boundaryDegree.set(a, (boundaryDegree.get(a) || 0) + 1);
    boundaryDegree.set(b, (boundaryDegree.get(b) || 0) + 1);
  }

  let splitVertices = 0;

  for (const [weld, degree] of boundaryDegree) {
    if (degree <= 2) continue;

    const incidents = incidentFaces.get(weld) || [];
    const localFaces = new Map<number, number>();
    const disjoint = new LocalDisjointSet(incidents.length);

    incidents.forEach((face, local) => localFaces.set(face, local));

    for (let local = 0; local < incidents.length; local++) {
      const face = incidents[local];

      for (let corner = 0; corner < 3; corner++) {
        const neighbor = weldIds[faces[face * 3 + corner]];

        if (neighbor === weld) continue;

        const key = weld < neighbor ? `${weld}:${neighbor}` : `${neighbor}:${weld}`;
        const occurrences = edgeFaces.get(key) || [];

        if (occurrences.length === 2) {
          const other = occurrences[0] === face ? occurrences[1] : occurrences[0];
          const otherLocal = localFaces.get(other);

          if (otherLocal !== undefined) disjoint.union(local, otherLocal);
        }
      }
    }

    const fans = new Map<number, number[]>();

    for (let local = 0; local < incidents.length; local++) {
      const root = disjoint.find(local);
      let fan = fans.get(root);

      if (!fan) {
        fan = [];
        fans.set(root, fan);
      }
      fan.push(incidents[local]);
    }

    if (fans.size <= 1) continue;

    for (const fan of fans.values()) {
      const sourceVertices = new Set<number>();
      const neighborVertices = new Set<number>();

      for (const face of fan) {
        for (let corner = 0; corner < 3; corner++) {
          const sourceVertex = faces[face * 3 + corner];

          if (weldIds[sourceVertex] === weld) {
            sourceVertices.add(sourceVertex);
          } else {
            neighborVertices.add(sourceVertex);
          }
        }
      }

      const sourcePosition = [0, 0, 0];
      const sourceNormal = [0, 0, 0];

      for (const sourceVertex of sourceVertices) {
        const offset = sourceVertex * 3;

        for (let axis = 0; axis < 3; axis++) {
          sourcePosition[axis] += vertices[offset + axis];
          sourceNormal[axis] += normals[offset + axis];
        }
      }

      for (let axis = 0; axis < 3; axis++) {
        sourcePosition[axis] /= Math.max(1, sourceVertices.size);
      }

      const fanInterior = [0, 0, 0];

      for (const neighbor of neighborVertices) {
        const offset = neighbor * 3;

        for (let axis = 0; axis < 3; axis++) fanInterior[axis] += vertices[offset + axis];
      }

      for (let axis = 0; axis < 3; axis++) {
        fanInterior[axis] /= Math.max(1, neighborVertices.size);
      }

      // A texture may connect opaque regions at only one bilinear sample.
      // Move each fan five percent into its own interior so the resulting
      // shells neither share a zero-area neck nor get welded back together by
      // an STL reader. The shift is bounded by the local tessellation scale.
      const targetPosition = sourcePosition.map(
        (value, axis) => value + (fanInterior[axis] - value) * 0.05,
      );
      const normalLength = Math.hypot(sourceNormal[0], sourceNormal[1], sourceNormal[2]);
      const targetNormal = normalLength > 1e-8
        ? sourceNormal.map((value) => value / normalLength)
        : [0, 0, 1];
      const targetVertex = Math.floor(vertices.length / 3);

      vertices.push(targetPosition[0], targetPosition[1], targetPosition[2]);
      normals.push(targetNormal[0], targetNormal[1], targetNormal[2]);
      weldIds.push(nextWeldId.value++);

      for (const face of fan) {
        for (let corner = 0; corner < 3; corner++) {
          if (weldIds[faces[face * 3 + corner]] === weld) {
            faces[face * 3 + corner] = targetVertex;
          }
        }
      }
    }

    splitVertices += 1;
  }

  return splitVertices;
}

function coverageAtVertex(geoset: DetailedGeoset, vertex: number): number {
  if (!geoset.coverage) return 1;

  return sampleStlScalarMap(
    geoset.coverage,
    vertexUv(geoset, vertex, 0),
    vertexUv(geoset, vertex, 1),
  );
}

/**
 * Clip alpha-tested triangles at their sampled 0.75 contour. Sharing every
 * generated edge vertex between adjacent triangles is essential: deleting
 * whole triangles by centroid produced vertex pinches, branched boundaries,
 * and cutout islands that the resin sheller could not close.
 */
function visibleDetailedFaces(geoset: DetailedGeoset): VisibleDetailedMeshResult {
  if (!geoset.coverage) {
    return {
      alphaSplitBoundaryVertices: 0,
      alphaCutTriangles: 0,
      mesh: {
        faces: geoset.refinedFaces,
        normals: geoset.normals,
        vertices: geoset.vertices,
        weldIds: geoset.weldIds,
      },
    };
  }

  const faces: number[] = [];
  const vertices = Array.from(geoset.vertices);
  const normals = geoset.normals.slice();
  const weldIds = geoset.weldIds.slice();
  const sourceFaceIds: number[] = [];
  const edgeVertices = new Map<string, number>();
  const cutWelds = new Map<string, number>();
  const coverageValues = new Float64Array(geoset.weldIds.length);
  let nextWeldId = weldIds.reduce((maximum, weld) => Math.max(maximum, weld + 1), 0);
  let alphaCutTriangles = 0;

  for (let vertex = 0; vertex < coverageValues.length; vertex++) {
    coverageValues[vertex] = coverageAtVertex(geoset, vertex);
  }

  const intersectionVertex = (a: number, b: number): number => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const existing = edgeVertices.get(key);

    if (existing !== undefined) return existing;

    const valueA = coverageValues[a];
    const valueB = coverageValues[b];
    const insideA = valueA >= COVERAGE_ALPHA_THRESHOLD;
    let low = 0;
    let high = 1;

    // Use the actual bilinear map along the UV edge instead of linearly
    // interpolating endpoint alpha. Adaptive refinement keeps this bracket to
    // roughly one texel, and bisection places the printable contour cleanly.
    for (let iteration = 0; iteration < 12; iteration++) {
      const t = (low + high) * 0.5;
      const u = vertexUv(geoset, a, 0)
        + (vertexUv(geoset, b, 0) - vertexUv(geoset, a, 0)) * t;
      const v = vertexUv(geoset, a, 1)
        + (vertexUv(geoset, b, 1) - vertexUv(geoset, a, 1)) * t;
      const inside = sampleStlScalarMap(<StlScalarMap>geoset.coverage, u, v)
        >= COVERAGE_ALPHA_THRESHOLD;

      if (inside === insideA) {
        low = t;
      } else {
        high = t;
      }
    }

    const t = (low + high) * 0.5;

    if (t <= 1e-7) return a;
    if (t >= 1 - 1e-7) return b;

    const vertex = Math.floor(vertices.length / 3);
    const offsetA = a * 3;
    const offsetB = b * 3;

    for (let axis = 0; axis < 3; axis++) {
      vertices.push(geoset.vertices[offsetA + axis]
        + (geoset.vertices[offsetB + axis] - geoset.vertices[offsetA + axis]) * t);
    }

    let nx = geoset.normals[offsetA]
      + (geoset.normals[offsetB] - geoset.normals[offsetA]) * t;
    let ny = geoset.normals[offsetA + 1]
      + (geoset.normals[offsetB + 1] - geoset.normals[offsetA + 1]) * t;
    let nz = geoset.normals[offsetA + 2]
      + (geoset.normals[offsetB + 2] - geoset.normals[offsetA + 2]) * t;
    const normalLength = Math.hypot(nx, ny, nz);

    if (Number.isFinite(normalLength) && normalLength > 1e-8) {
      nx /= normalLength;
      ny /= normalLength;
      nz /= normalLength;
    } else {
      nx = 0;
      ny = 0;
      nz = 1;
    }

    normals.push(nx, ny, nz);

    const weldA = geoset.weldIds[a];
    const weldB = geoset.weldIds[b];
    const canonicalT = weldA < weldB ? t : 1 - t;
    const weldKey = weldA < weldB
      ? `${weldA}:${weldB}:${Math.round(canonicalT * 1e9)}`
      : `${weldB}:${weldA}:${Math.round(canonicalT * 1e9)}`;
    let weld = cutWelds.get(weldKey);

    if (weld === undefined) {
      weld = nextWeldId++;
      cutWelds.set(weldKey, weld);
    }

    weldIds.push(weld);
    edgeVertices.set(key, vertex);
    return vertex;
  };

  for (let face = 0; face + 2 < geoset.refinedFaces.length; face += 3) {
    const triangle = [
      geoset.refinedFaces[face],
      geoset.refinedFaces[face + 1],
      geoset.refinedFaces[face + 2],
    ];
    const inside = triangle.map((vertex) => coverageValues[vertex] >= COVERAGE_ALPHA_THRESHOLD);
    const insideCount = Number(inside[0]) + Number(inside[1]) + Number(inside[2]);

    if (insideCount === 3) {
      faces.push(triangle[0], triangle[1], triangle[2]);
      sourceFaceIds.push(Math.floor(face / 3));
      continue;
    }

    alphaCutTriangles += 1;
    if (insideCount === 0) continue;

    const polygon: number[] = [];

    for (let corner = 0; corner < 3; corner++) {
      const next = (corner + 1) % 3;

      if (inside[corner]) polygon.push(triangle[corner]);
      if (inside[corner] !== inside[next]) {
        polygon.push(intersectionVertex(triangle[corner], triangle[next]));
      }
    }

    if (polygon.length >= 3) {
      faces.push(polygon[0], polygon[1], polygon[2]);
      sourceFaceIds.push(Math.floor(face / 3));
    }
    if (polygon.length === 4) {
      faces.push(polygon[0], polygon[2], polygon[3]);
      sourceFaceIds.push(Math.floor(face / 3));
    }
  }

  const nextSplitWeldId = { value: nextWeldId };
  let alphaSplitBoundaryVertices = 0;

  // Splitting one saddle can expose a neighboring vertex that previously had
  // only two welded boundary edges. Iterate to a fixed point; real masks
  // converge in two or three rounds, while the bound prevents malformed
  // source topology from keeping export work unbounded.
  for (let iteration = 0; iteration < 8; iteration++) {
    const splitVertices = splitAlphaBoundaryVertexFans(
      faces,
      vertices,
      normals,
      weldIds,
      nextSplitWeldId,
    );

    alphaSplitBoundaryVertices += splitVertices;
    if (splitVertices === 0) break;
  }

  return {
    alphaSplitBoundaryVertices,
    alphaCutTriangles,
    mesh: { faces, normals, sourceFaceIds, vertices, weldIds },
  };
}

function baseSurfaceHeight(geosets: DetailedGeoset[]): number {
  const minimum = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const maximum = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

  for (const geoset of geosets) {
    const faces = geoset.refinedFaces;

    for (let face = 0; face + 2 < faces.length; face += 3) {
      const a = faces[face];
      const b = faces[face + 1];
      const c = faces[face + 2];

      if (!detailedFaceVisibleAtVertices(geoset, a, b, c)) continue;

      for (const vertex of [a, b, c]) {
        const offset = vertex * 3;

        for (let axis = 0; axis < 3; axis++) {
          const value = geoset.baseVertices[offset + axis];

          if (Number.isFinite(value)) {
            minimum[axis] = Math.min(minimum[axis], value);
            maximum[axis] = Math.max(maximum[axis], value);
          }
        }
      }
    }
  }

  const spans = minimum.map((value, axis) => maximum[axis] - value);
  const zHeight = spans[2];
  const longestSpan = Math.max(...spans.filter((span) => Number.isFinite(span) && span > 0));

  if (Number.isFinite(zHeight) && zHeight > POSED_HEIGHT_EPSILON) {
    return zHeight;
  }

  return Number.isFinite(longestSpan) ? longestSpan : 0;
}

function posedMeshHeight(meshes: DetailedOutputMesh[]): number {
  const minimum = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const maximum = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

  for (const mesh of meshes) {
    const vertices = mesh.vertices;

    for (let faceOffset = 0; faceOffset < mesh.faces.length; faceOffset++) {
      const vertex = mesh.faces[faceOffset];
      const offset = vertex * 3;

      for (let axis = 0; axis < 3; axis++) {
        const value = vertices[offset + axis];

        if (Number.isFinite(value)) {
          minimum[axis] = Math.min(minimum[axis], value);
          maximum[axis] = Math.max(maximum[axis], value);
        }
      }
    }
  }

  const spans = minimum.map((value, axis) => maximum[axis] - value);
  const zHeight = spans[2];
  const longestSpan = Math.max(...spans.filter((span) => Number.isFinite(span) && span > 0));

  if (Number.isFinite(zHeight) && zHeight > POSED_HEIGHT_EPSILON) {
    return zHeight;
  }

  return Number.isFinite(longestSpan) ? longestSpan : 0;
}

function forEachOutputTriangle(
  mesh: DetailedOutputMesh,
  scale: number,
  callback: (a: Float32Array, b: Float32Array, c: Float32Array, faceIndex: number) => void,
): void {
  const points = [new Float32Array(3), new Float32Array(3), new Float32Array(3)];

  for (let face = 0; face + 2 < mesh.faces.length; face += 3) {
    for (let corner = 0; corner < 3; corner++) {
      const sourceOffset = Math.floor(mesh.faces[face + corner]) * 3;
      const point = points[corner];

      point[0] = mesh.vertices[sourceOffset] * scale;
      point[1] = mesh.vertices[sourceOffset + 1] * scale;
      point[2] = mesh.vertices[sourceOffset + 2] * scale;
    }

    callback(points[0], points[1], points[2], Math.floor(face / 3));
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
  serialization: DetailedPosedStlSerializationOptions = {},
): DetailedPosedStlResult {
  const requestedMinimumThicknessMm = Number.isFinite(options.printMinimumThicknessMm)
    ? Math.max(0, Math.min(10, <number>options.printMinimumThicknessMm))
    : 0;
  const requestedSheetThicknessMm = Number.isFinite(options.printSheetThicknessMm)
    ? Math.max(0, Math.min(10, <number>options.printSheetThicknessMm))
    : requestedMinimumThicknessMm;
  const requestedBroadSheetThicknessMm = Number.isFinite(options.printBroadSheetThicknessMm)
    ? Math.max(0, Math.min(10, <number>options.printBroadSheetThicknessMm))
    : requestedSheetThicknessMm;
  const geosets: DetailedGeoset[] = [];
  let renderedGeosetIndex = 0;
  let baseTriangleCount = 0;
  let detailedGeosetCount = 0;
  let invalidSkinVertices = 0;
  let sourceCoincidentTriangles = 0;
  let sourceDegenerateTriangles = 0;
  const nextSourceWeldId = { value: 0 };
  const removeCoincidentFaces = requestedMinimumThicknessMm > 0
    || requestedSheetThicknessMm > 0 || requestedBroadSheetThicknessMm > 0;

  for (const geoset of parser.geosets) {
    if (geoset.lod === 0 || geoset.lod === -1) {
      const geosetIndex = renderedGeosetIndex++;

      if (geoset.faceTypeGroups[0] === TRIANGLES && isGeosetVisible(instance, geosetIndex)) {
        const posed = poseGeosetVertices(geoset, instance);
        const validSource = validPosedSourceFaces(
          geoset.faces, posed.vertices, removeCoincidentFaces,
        );
        const detail = options.materialDetails.get(geoset.materialId);
        const uvs = geoset.uvSets[detail && detail.coordId !== undefined ? detail.coordId : 0] || new Float32Array();

        invalidSkinVertices += posed.invalidSkinVertices;
        baseTriangleCount += Math.floor(geoset.faces.length / 3);
        sourceCoincidentTriangles += validSource.coincidentTriangles;
        sourceDegenerateTriangles += validSource.skippedTriangles;

        if (detail && detail.relief) {
          detailedGeosetCount += 1;
        }

        const posedNormals = poseGeosetNormals(geoset, instance);
        const weldIds = sourceWeldIds(geoset.vertices, nextSourceWeldId);
        const protectedTopology = sourceProtectedTopology(
          validSource.faces,
          posed.vertices,
          posedNormals,
          weldIds,
        );
        const relief = detail && detail.relief ? detail.relief : null;
        const coverage = detail && detail.coverage ? detail.coverage : null;
        const detailedGeoset: DetailedGeoset = {
          baseVertices: Array.from(posed.vertices),
          coverage,
          faceImportances: new Array(Math.floor(validSource.faces.length / 3)).fill(Number.NaN),
          // Normal relief needs sampling across its full UV surface. Coverage
          // maps only need refinement at their classified alpha boundary once
          // the decoder has supplied importance pixels.
          hasBackgroundDetail: Boolean(relief) || Boolean(coverage
            && coverage.coverageEdgePixels === undefined
            && !hasMapImportance(coverage)),
          faces: geoset.faces,
          hasImportance: hasMapImportance(relief) || hasMapImportance(coverage),
          hasUvs: uvs.length >= (geoset.vertices.length / 3) * 2,
          materialId: geoset.materialId,
          midpointVertices: new Map<number, number>(),
          normals: Array.from(posedNormals),
          protectedEdges: protectedTopology.edges,
          protectedVertices: protectedTopology.vertices,
          refinedFaces: validSource.faces,
          relief,
          rigidVertices: protectedTopology.rigidVertices,
          uvs: Array.from(uvs),
          vertices: posed.vertices,
          weldIds,
        };

        geosets.push(detailedGeoset);
      }
    }
  }

  const smoothFactor = options.smoothFactor === undefined ? 1 : options.smoothFactor;
  const baseSubdivisionPlan = subdivideBaseSurface(
    geosets,
    options.baseSubdivisionPasses || 0,
    options.maximumTriangles,
    smoothFactor,
  );
  const baseSubdividedTriangleCount = geosets.reduce(
    (total, geoset) => total + Math.floor(geoset.refinedFaces.length / 3),
    0,
  );
  const refinementMaximumTriangles = options.refinementMaximumTriangles === undefined
    ? options.maximumTriangles
    : options.refinementMaximumTriangles;
  const subdivisionPlan = planDetailedSubdivisions(
    geosets,
    refinementMaximumTriangles,
    0,
  );
  const requestedFinalHeightMm = Number.isFinite(options.printFinalHeightMm)
    && <number>options.printFinalHeightMm > 0
    ? Math.max(1, Math.min(1000, <number>options.printFinalHeightMm))
    : 0;
  const adaptiveReferenceHeight = baseSurfaceHeight(geosets);
  const adaptivePrintScale = adaptiveReferenceHeight > POSED_HEIGHT_EPSILON
    && requestedFinalHeightMm > 0
    ? requestedFinalHeightMm / adaptiveReferenceHeight
    : 1;
  const adaptiveCurvaturePlan = baseSubdivisionPlan.passes === 3 && smoothFactor > 0
    ? refineAdaptiveCurvature(geosets, refinementMaximumTriangles, adaptivePrintScale)
    : {
      addedTriangles: 0,
      candidateEdges: 0,
      limited: false,
      passes: 0,
      refinedEdges: 0,
    };
  const largeSurfaceFairnessPlan = baseSubdivisionPlan.passes === 3 && smoothFactor > 0
    ? refineLargeSurfaceFairness(geosets, adaptivePrintScale)
    : {
      bendingEnergyAfter: 0,
      bendingEnergyBefore: 0,
      candidatePatches: 0,
      maximumDisplacement: 0,
      movedVertices: 0,
      relaxedPatches: 0,
    };
  const componentFairnessPlan = baseSubdivisionPlan.passes === 3 && smoothFactor > 0
    ? refineComponentFairness(geosets, refinementMaximumTriangles, adaptivePrintScale)
    : {
      addedTriangles: 0,
      bendingEnergyAfter: 0,
      bendingEnergyBefore: 0,
      candidateComponents: 0,
      limited: false,
      maximumDisplacement: 0,
      movedVertices: 0,
      parentEdges: 0,
      refinedComponents: 0,
    };
  const smoothingPasses = Math.max(0, Math.min(8, Math.floor(options.smoothingPasses || 0)));
  let smoothedGeosetCount = 0;
  let smoothedVertexCount = 0;

  for (const geoset of geosets) {
    const affectedVertices = prepareDetailedVertices(geoset, options, smoothingPasses);

    reconcileReliefWeldPositions(geoset);

    if (affectedVertices > 0) {
      smoothedGeosetCount += 1;
      smoothedVertexCount += affectedVertices;
    }
  }

  const visibleMeshes: DetailedVisibleMesh[] = [];
  let alphaSplitBoundaryVertices = 0;
  let alphaCutTriangles = 0;

  for (const geoset of geosets) {
    const visible = visibleDetailedFaces(geoset);

    visibleMeshes.push(visible.mesh);
    alphaSplitBoundaryVertices += visible.alphaSplitBoundaryVertices;
    alphaCutTriangles += visible.alphaCutTriangles;
  }

  const posedHeight = posedMeshHeight(visibleMeshes);
  const physicalWallPrep = posedHeight > POSED_HEIGHT_EPSILON && requestedMinimumThicknessMm > 0;
  const physicalSheetPrep = posedHeight > POSED_HEIGHT_EPSILON && requestedSheetThicknessMm > 0;
  const physicalBroadSheetPrep = posedHeight > POSED_HEIGHT_EPSILON && requestedBroadSheetThicknessMm > 0;
  const physicalPrintPrep = physicalWallPrep || physicalSheetPrep || physicalBroadSheetPrep;
  // Binary STL has no unit field. With no explicit final height, retain the
  // authored coordinates and follow the slicer convention that one unit is
  // one millimetre. Callers may instead request a normalized physical height.
  const printScale = posedHeight > POSED_HEIGHT_EPSILON && requestedFinalHeightMm > 0
    ? requestedFinalHeightMm / posedHeight
    : 1;
  // A solid union must run before the final Float32 scale. Scaling first can
  // collapse tiny but topologically necessary facets and make an otherwise
  // closed component non-manifold.
  const outputScale = serialization.unscaled ? 1 : printScale;
  const printMinimumThickness = physicalWallPrep
    ? requestedMinimumThicknessMm / printScale
    : 0;
  const printMinimumThicknessMm = physicalWallPrep
    ? requestedMinimumThicknessMm
    : 0;
  const printSheetThickness = physicalSheetPrep
    ? requestedSheetThicknessMm / printScale
    : 0;
  const printSheetThicknessMm = physicalSheetPrep
    ? requestedSheetThicknessMm
    : 0;
  const printBroadSheetThickness = physicalBroadSheetPrep
    ? requestedBroadSheetThicknessMm / printScale
    : 0;
  const printBroadSheetThicknessMm = physicalBroadSheetPrep
    ? requestedBroadSheetThicknessMm
    : 0;

  // Classify broad cloth on the intact authored surface, then transfer that
  // decision to every contour-clipped descendant triangle. Without this
  // provenance the fur fringe breaks one loincloth card into smaller pieces,
  // none of which is individually large enough to receive the cloth margin.
  if (printBroadSheetThickness > 0) {
    for (let geosetIndex = 0; geosetIndex < geosets.length; geosetIndex++) {
      const geoset = geosets[geosetIndex];
      const visibleMesh = visibleMeshes[geosetIndex];

      if (!geoset.coverage || !visibleMesh.sourceFaceIds) continue;

      const sourceBroadFaces = broadOpenSheetFaceMask({
        faces: geoset.refinedFaces,
        normals: geoset.normals,
        vertices: geoset.vertices,
        weldIds: geoset.weldIds,
      }, printBroadSheetThickness);
      const broadSheetFaces = new Uint8Array(Math.floor(visibleMesh.faces.length / 3));

      for (let face = 0; face < broadSheetFaces.length; face++) {
        broadSheetFaces[face] = sourceBroadFaces[visibleMesh.sourceFaceIds[face]] || 0;
      }

      visibleMesh.broadSheetFaces = broadSheetFaces;
    }
  }

  let outputMeshes: DetailedOutputMesh[] = visibleMeshes;
  let printPrepMetadata = {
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
    recoveredEdgeFans: 0,
    reorientedOpenComponents: 0,
    reorientedOpenFaces: 0,
    solidifiedOpenComponents: 0,
    skippedInvalidTriangles: 0,
    testedSamples: 0,
  };

  if (printMinimumThickness > 0 || printSheetThickness > 0 || printBroadSheetThickness > 0) {
    const printPrep = reinforceLocalWallThickness(
      visibleMeshes.map((mesh) => ({
        broadSheetFaces: mesh.broadSheetFaces,
        faces: mesh.faces,
        normals: mesh.normals,
        vertices: mesh.vertices,
        weldIds: mesh.weldIds,
      })),
      printMinimumThickness,
      options.maximumTriangles,
      printSheetThickness,
      printBroadSheetThickness,
    );

    outputMeshes = printPrep.meshes;
    printPrepMetadata = printPrep.metadata;
  }

  const normal = new Float32Array(3);
  let triangleCount = 0;
  let skippedTriangles = sourceCoincidentTriangles + sourceDegenerateTriangles
    + printPrepMetadata.skippedInvalidTriangles;

  for (const mesh of outputMeshes) {
    forEachOutputTriangle(mesh, outputScale, (a, b, c) => {
      if (detailedTriangleNormal(a, b, c, normal)) {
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

  for (const mesh of outputMeshes) {
    forEachOutputTriangle(mesh, outputScale, (a, b, c, faceIndex) => {
      if (detailedTriangleNormal(a, b, c, normal)) {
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

        const outputComponent = serialization.includeComponentIds
          && mesh.componentIds && faceIndex < mesh.componentIds.length
          ? Math.min(0xffff, Math.max(0, Math.floor(mesh.componentIds[faceIndex]) + 1))
          : 0;
        view.setUint16(offset, outputComponent, true);
        offset += 2;
      }
    });
  }

  return {
    adaptiveCurvatureAddedTriangles: adaptiveCurvaturePlan.addedTriangles,
    adaptiveCurvatureCandidateEdges: adaptiveCurvaturePlan.candidateEdges,
    adaptiveCurvatureLimited: adaptiveCurvaturePlan.limited,
    adaptiveCurvaturePasses: adaptiveCurvaturePlan.passes,
    adaptiveCurvatureRefinedEdges: adaptiveCurvaturePlan.refinedEdges,
    alphaSplitBoundaryVertices,
    alphaCutTriangles,
    baseTriangleCount,
    baseSubdivisionLimited: baseSubdivisionPlan.limited,
    baseSubdivisionPasses: baseSubdivisionPlan.passes,
    baseSubdividedTriangleCount,
    buffer,
    candidateTriangleCount: subdivisionPlan.candidateTriangleCount,
    completeRefinementPasses: subdivisionPlan.completeRefinementPasses,
    componentFairnessAddedTriangles: componentFairnessPlan.addedTriangles,
    componentFairnessBendingEnergyAfter: componentFairnessPlan.bendingEnergyAfter,
    componentFairnessBendingEnergyBefore: componentFairnessPlan.bendingEnergyBefore,
    componentFairnessCandidateComponents: componentFairnessPlan.candidateComponents,
    componentFairnessLimited: componentFairnessPlan.limited,
    componentFairnessMaximumDisplacement: componentFairnessPlan.maximumDisplacement,
    componentFairnessMaximumDisplacementMm: componentFairnessPlan.maximumDisplacement * printScale,
    componentFairnessMovedVertices: componentFairnessPlan.movedVertices,
    componentFairnessParentEdges: componentFairnessPlan.parentEdges,
    componentFairnessRefinedComponents: componentFairnessPlan.refinedComponents,
    detailedGeosetCount,
    coreTexelPitch: subdivisionPlan.coreTexelPitch,
    featureBudgetLimited: subdivisionPlan.featureBudgetLimited,
    geosetTriangleCounts: outputMeshes.map((mesh) => Math.floor(mesh.faces.length / 3)),
    geosetCount: geosets.length,
    invalidSkinVertices,
    largeSurfaceFairnessBendingEnergyAfter: largeSurfaceFairnessPlan.bendingEnergyAfter,
    largeSurfaceFairnessBendingEnergyBefore: largeSurfaceFairnessPlan.bendingEnergyBefore,
    largeSurfaceFairnessCandidatePatches: largeSurfaceFairnessPlan.candidatePatches,
    largeSurfaceFairnessMaximumDisplacement: largeSurfaceFairnessPlan.maximumDisplacement,
    largeSurfaceFairnessMaximumDisplacementMm: largeSurfaceFairnessPlan.maximumDisplacement * printScale,
    largeSurfaceFairnessMovedVertices: largeSurfaceFairnessPlan.movedVertices,
    largeSurfaceFairnessRelaxedPatches: largeSurfaceFairnessPlan.relaxedPatches,
    minimumSubdivision: subdivisionPlan.minimumSubdivision,
    posedHeight,
    printFinalHeightMm: requestedFinalHeightMm > 0
      ? requestedFinalHeightMm
      : (physicalPrintPrep ? posedHeight : 0),
    printBroadSheetThickness,
    printBroadSheetThicknessMm,
    printMinimumThickness,
    printMinimumThicknessMm,
    printSheetThickness,
    printSheetThicknessMm,
    printPrepAddedTriangles: printPrepMetadata.addedTriangles,
    printPrepAmbiguousComponents: printPrepMetadata.ambiguousOpenComponents,
    printPrepBroadOpenComponents: printPrepMetadata.broadOpenComponents,
    printPrepRemovedNestedInteriorComponents: printPrepMetadata.removedNestedInteriorComponents,
    printPrepRemovedNestedInteriorTriangles: printPrepMetadata.removedNestedInteriorTriangles,
    printPrepSealedOpenVolumeComponents: printPrepMetadata.sealedOpenVolumeComponents,
    printPrepSealedOpenVolumeCapTriangles: printPrepMetadata.sealedOpenVolumeCapTriangles,
    printPrepThickenedOpenSheetComponents: printPrepMetadata.thickenedOpenSheetComponents,
    printPrepAttenuatedLocalAdjustmentComponents: printPrepMetadata.attenuatedLocalAdjustmentComponents,
    printPrepAttenuatedThinFacePairs: printPrepMetadata.attenuatedThinFacePairs,
    printPrepAdjustedLocalComponents: printPrepMetadata.adjustedLocalComponents,
    printPrepAdjustedThinFacePairs: printPrepMetadata.adjustedThinFacePairs,
    printPrepCapLimitedComponents: printPrepMetadata.capLimitedComponents,
    printPrepComponentCount: printPrepMetadata.componentCount,
    printPrepCreaseSplitComponents: printPrepMetadata.creaseSplitComponents,
    printPrepCreaseSplitEdges: printPrepMetadata.creaseSplitEdges,
    printPrepCreaseSplitPatches: printPrepMetadata.creaseSplitPatches,
    printPrepFailedLocalRepairComponents: printPrepMetadata.failedLocalRepairComponents,
    printPrepFailedLocalThinFacePairs: printPrepMetadata.failedLocalThinFacePairs,
    printPrepHitSamples: printPrepMetadata.hitSamples,
    printPrepLimited: printPrepMetadata.limited,
    printPrepLocalThinFacePairs: printPrepMetadata.localThinFacePairs,
    printPrepLocalThinFaces: printPrepMetadata.localThinFaces,
    printPrepMaximumDisplacement: printPrepMetadata.maximumDisplacement,
    printPrepMaximumDisplacementMm: printPrepMetadata.maximumDisplacement * printScale,
    printPrepMiterLimitedComponents: printPrepMetadata.miterLimitedComponents,
    printPrepMiterLimitedFaces: printPrepMetadata.miterLimitedFaces,
    printPrepMiterLimitedWeldVertices: printPrepMetadata.miterLimitedWeldVertices,
    printPrepMovedWeldVertices: printPrepMetadata.movedWeldVertices,
    printPrepNonManifoldComponents: printPrepMetadata.nonManifoldComponents,
    printPrepRecoveredEdgeFans: printPrepMetadata.recoveredEdgeFans,
    printPrepReorientedOpenComponents: printPrepMetadata.reorientedOpenComponents,
    printPrepReorientedOpenFaces: printPrepMetadata.reorientedOpenFaces,
    printPrepSolidifiedOpenComponents: printPrepMetadata.solidifiedOpenComponents,
    printPrepTestedSamples: printPrepMetadata.testedSamples,
    printScale,
    refinementPasses: subdivisionPlan.refinementPasses,
    skippedTriangles,
    smoothedGeosetCount,
    smoothedVertexCount,
    smoothingPasses,
    solidUnionApplied: false,
    solidUnionAttachmentConnectors: 0,
    solidUnionInputComponents: 0,
    solidUnionInputTriangles: 0,
    solidUnionOutputTriangles: 0,
    solidUnionRepairedComponents: 0,
    solidUnionRepairedInputTriangles: 0,
    solidUnionVolumeMm3: 0,
    sourceCoincidentTriangles,
    sourceDegenerateTriangles,
    subdivision: subdivisionPlan.maximumSubdivision,
    supportTexelPitch: subdivisionPlan.supportTexelPitch,
    texelPitch: subdivisionPlan.texelPitch,
    triangleCount,
  };
}
