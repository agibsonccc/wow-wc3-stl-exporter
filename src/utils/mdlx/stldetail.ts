import { DdsImage, FOURCC_ATI2 } from '../../parsers/dds/image';
import type MdlxModel from '../../parsers/mdlx/model';
import { WrapMode } from '../../parsers/mdlx/texture';

const HD_DIFFUSE_SLOT = 0;
const HD_NORMAL_SLOT = 1;
const MAX_NORMAL_SLOPE = 4;

export interface StlDetailTextureAsset {
  geosetIds: number[];
  materialIds: number[];
  path: string;
  replaceableId: number;
  role: 'coverage' | 'normal-relief' | 'surface-guide';
  textureId: number;
  wrapMode: number;
}

export interface StlDetailMaterial {
  alphaCut: boolean;
  coordId: number;
  diffuseCoordId: number;
  diffuseTextureId: number;
  geosetIds: number[];
  hd: boolean;
  materialId: number;
  normalCoordId: number;
  normalTextureId: number;
}

export interface StlDetailManifest {
  attachmentModels: string[];
  baseTriangleCount: number;
  collisionShapeCount: number;
  geosetCount: number;
  materials: StlDetailMaterial[];
  particleEmitterCount: number;
  ribbonEmitterCount: number;
  textures: StlDetailTextureAsset[];
}

export interface StlScalarMap {
  /** Number of texels adjacent to a printable/non-printable coverage transition. */
  coverageEdgePixels?: number;
  /** Alpha range retained so fully opaque masks can be skipped cheaply. */
  coverageMaximum?: number;
  coverageMinimum?: number;
  /** Number of normal-confirmed diffuse edge texels fused into this map. */
  guidedEdgePixels?: number;
  height: number;
  /** Optional 0-255 allocation hint aligned with pixels. */
  importancePixels?: Uint8Array;
  /** Optional interleaved tangent-space X/Y normal bytes aligned with pixels. */
  normalXYPixels?: Uint8Array;
  /** Y convention selected for the source normal map. */
  normalYSign?: 1 | -1;
  /** Evidence used to select the source normal map's Y convention. */
  normalOrientationSource?: 'default' | 'surface-guide' | 'curl';
  pixels: Float32Array;
  sourceHeight: number;
  sourceWidth: number;
  width: number;
  wrapS: boolean;
  wrapT: boolean;
}

export interface StlCoverageImportance {
  edgePixels: number;
  importancePixels: Uint8Array;
}

export interface StlSurfaceGuide {
  broadEdgeMagnitude: Float32Array;
  directionX: Int8Array;
  directionY: Int8Array;
  edgeMagnitude: Float32Array;
  height: number;
  sourceHeight: number;
  sourceWidth: number;
  width: number;
  wrapS: boolean;
  wrapT: boolean;
}

interface MaterialSlots {
  diffuseCoordId: number;
  diffuseTextureId: number;
  hd: boolean;
  normalCoordId: number;
  normalTextureId: number;
}

interface SlopeLevel {
  height: number;
  normalXY?: Uint8Array;
  p: Float32Array;
  q: Float32Array;
  width: number;
}

interface NormalOrientationChoice {
  sign: 1 | -1;
  source: 'default' | 'surface-guide' | 'curl';
}

function materialSlots(model: MdlxModel, materialId: number): MaterialSlots {
  const material = model.materials[materialId];
  const slots = [-1, -1, -1, -1, -1, -1];
  const coordIds = [0, 0, 0, 0, 0, 0];
  let hasTypedSlots = false;

  if (!material) {
    return {
      diffuseCoordId: 0,
      diffuseTextureId: -1,
      hd: false,
      normalCoordId: 0,
      normalTextureId: -1,
    };
  }

  for (const layer of material.layers) {
    if (layer.textures.length > 0) {
      hasTypedSlots = true;

      for (const texture of layer.textures) {
        if (texture.type >= 0 && texture.type < slots.length) {
          slots[texture.type] = texture.id;
          coordIds[texture.type] = layer.coordId;
        }
      }
    }
  }

  if (hasTypedSlots) {
    return {
      diffuseCoordId: coordIds[HD_DIFFUSE_SLOT],
      diffuseTextureId: slots[HD_DIFFUSE_SLOT],
      hd: true,
      normalCoordId: coordIds[HD_NORMAL_SLOT],
      normalTextureId: slots[HD_NORMAL_SLOT],
    };
  }

  const hd = material.shader === 'Shader_HD_DefaultUnit';

  if (hd) {
    return {
      diffuseCoordId: material.layers[HD_DIFFUSE_SLOT] ? material.layers[HD_DIFFUSE_SLOT].coordId : 0,
      diffuseTextureId: material.layers[HD_DIFFUSE_SLOT] ? material.layers[HD_DIFFUSE_SLOT].textureId : -1,
      hd,
      normalCoordId: material.layers[HD_NORMAL_SLOT] ? material.layers[HD_NORMAL_SLOT].coordId : 0,
      normalTextureId: material.layers[HD_NORMAL_SLOT] ? material.layers[HD_NORMAL_SLOT].textureId : -1,
    };
  }

  return {
    diffuseCoordId: material.layers[0] ? material.layers[0].coordId : 0,
    diffuseTextureId: material.layers[0] ? material.layers[0].textureId : -1,
    hd,
    normalCoordId: 0,
    normalTextureId: -1,
  };
}

function addTextureAsset(
  assets: Map<string, StlDetailTextureAsset>,
  model: MdlxModel,
  materialId: number,
  geosetIds: number[],
  textureId: number,
  role: StlDetailTextureAsset['role'],
): void {
  const texture = model.textures[textureId];

  if (!texture) {
    return;
  }

  const key = `${role}:${textureId}`;
  let asset = assets.get(key);

  if (!asset) {
    asset = {
      geosetIds: [],
      materialIds: [],
      path: texture.path,
      replaceableId: texture.replaceableId,
      role,
      textureId,
      wrapMode: texture.wrapMode,
    };
    assets.set(key, asset);
  }

  if (!asset.materialIds.includes(materialId)) {
    asset.materialIds.push(materialId);
  }

  for (const geosetId of geosetIds) {
    if (!asset.geosetIds.includes(geosetId)) {
      asset.geosetIds.push(geosetId);
    }
  }
}

/**
 * Describe every model-side input that can contribute printable STL geometry.
 * Diffuse color is included only when a matching normal slot can independently
 * confirm the same small surface boundary. Visual-only slots such as ORM,
 * emissive, team color, and reflections are intentionally not returned.
 */
export function analyzeStlDetailAssets(model: MdlxModel): StlDetailManifest {
  const materialGeosets = new Map<number, number[]>();
  const attachmentModels = Array.from(new Set(
    model.attachments.map((attachment) => attachment.path).filter((path) => path.length > 0),
  ));
  let baseTriangleCount = 0;
  let geosetCount = 0;

  for (let geosetId = 0; geosetId < model.geosets.length; geosetId++) {
    const geoset = model.geosets[geosetId];

    if (geoset.lod === 0 || geoset.lod === -1) {
      geosetCount += 1;
      baseTriangleCount += Math.floor(geoset.faces.length / 3);

      let geosetIds = materialGeosets.get(geoset.materialId);

      if (!geosetIds) {
        geosetIds = [];
        materialGeosets.set(geoset.materialId, geosetIds);
      }

      geosetIds.push(geosetId);
    }
  }

  const materials: StlDetailMaterial[] = [];
  const textureAssets = new Map<string, StlDetailTextureAsset>();

  for (const [materialId, geosetIds] of materialGeosets) {
    const material = model.materials[materialId];
    const slots = materialSlots(model, materialId);
    const diffuseLayer = material && material.layers[0];
    const alphaCut = Boolean(diffuseLayer && diffuseLayer.filterMode === 1);
    const coordId = slots.normalTextureId !== -1 ? slots.normalCoordId : slots.diffuseCoordId;

    materials.push({
      alphaCut,
      coordId,
      diffuseCoordId: slots.diffuseCoordId,
      diffuseTextureId: slots.diffuseTextureId,
      geosetIds,
      hd: slots.hd,
      materialId,
      normalCoordId: slots.normalCoordId,
      normalTextureId: slots.normalTextureId,
    });

    if (slots.normalTextureId !== -1) {
      addTextureAsset(textureAssets, model, materialId, geosetIds, slots.normalTextureId, 'normal-relief');
    }

    if (alphaCut && slots.diffuseTextureId !== -1) {
      addTextureAsset(textureAssets, model, materialId, geosetIds, slots.diffuseTextureId, 'coverage');
    }

    const diffuseTexture = model.textures[slots.diffuseTextureId];

    if (slots.normalTextureId !== -1
      && slots.diffuseTextureId !== -1
      && slots.normalCoordId === slots.diffuseCoordId
      && diffuseTexture
      && diffuseTexture.replaceableId === 0
      && diffuseTexture.path.length > 0) {
      addTextureAsset(textureAssets, model, materialId, geosetIds, slots.diffuseTextureId, 'surface-guide');
    }
  }

  return {
    attachmentModels,
    baseTriangleCount,
    collisionShapeCount: model.collisionShapes.length,
    geosetCount,
    materials,
    particleEmitterCount: model.particleEmitters.length + model.particleEmitters2.length + model.particleEmittersPopcorn.length,
    ribbonEmitterCount: model.ribbonEmitters.length,
    textures: Array.from(textureAssets.values()),
  };
}

function rasterizeUvTriangle(
  mask: Uint8Array,
  width: number,
  height: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
): void {
  const x0 = u0 * (width - 1);
  const y0 = v0 * (height - 1);
  const x1 = u1 * (width - 1);
  const y1 = v1 * (height - 1);
  const x2 = u2 * (width - 1);
  const y2 = v2 * (height - 1);
  const minimumX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
  const maximumX = Math.min(width - 1, Math.ceil(Math.max(x0, x1, x2)));
  const minimumY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
  const maximumY = Math.min(height - 1, Math.ceil(Math.max(y0, y1, y2)));
  const denominator = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);

  if (!Number.isFinite(denominator) || Math.abs(denominator) <= 1e-12) {
    return;
  }

  for (let y = minimumY; y <= maximumY; y++) {
    for (let x = minimumX; x <= maximumX; x++) {
      const a = ((y1 - y2) * (x - x2) + (x2 - x1) * (y - y2)) / denominator;
      const b = ((y2 - y0) * (x - x2) + (x0 - x2) * (y - y2)) / denominator;
      const c = 1 - a - b;

      if (a >= -1e-5 && b >= -1e-5 && c >= -1e-5) {
        mask[y * width + x] = 1;
      }
    }
  }
}

/** Rasterize a material's authored UV islands for surface-guide filtering. */
export function buildStlUvMask(
  model: MdlxModel,
  geosetIds: number[],
  coordId: number,
  width: number,
  height: number,
): Uint8Array {
  const mask = new Uint8Array(width * height);

  for (const geosetId of geosetIds) {
    const geoset = model.geosets[geosetId];
    const uvs = geoset && geoset.uvSets[coordId];

    if (!geoset || !uvs || uvs.length < geoset.vertices.length / 3 * 2) {
      continue;
    }

    for (let face = 0; face + 2 < geoset.faces.length; face += 3) {
      const vertex0 = geoset.faces[face] * 2;
      const vertex1 = geoset.faces[face + 1] * 2;
      const vertex2 = geoset.faces[face + 2] * 2;

      rasterizeUvTriangle(
        mask,
        width,
        height,
        uvs[vertex0],
        uvs[vertex0 + 1],
        uvs[vertex1],
        uvs[vertex1 + 1],
        uvs[vertex2],
        uvs[vertex2 + 1],
      );
    }
  }

  // Padding covers raster rounding and texture filtering. Fusion erodes two
  // texels again before it accepts a candidate boundary.
  const padded = new Uint8Array(mask.length);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let covered = false;

      for (let offsetY = -3; !covered && offsetY <= 3; offsetY++) {
        const sampleY = Math.max(0, Math.min(height - 1, y + offsetY));

        for (let offsetX = -3; offsetX <= 3; offsetX++) {
          const sampleX = Math.max(0, Math.min(width - 1, x + offsetX));

          if (mask[sampleY * width + sampleX]) {
            covered = true;
            break;
          }
        }
      }

      padded[y * width + x] = covered ? 1 : 0;
    }
  }

  return padded;
}

function mipLevelForSize(image: DdsImage, maximumDimension: number): number {
  let level = 0;

  while (level + 1 < image.mipmaps()
    && Math.max(image.mipmapWidths[level], image.mipmapHeights[level]) > maximumDimension) {
    level += 1;
  }

  return level;
}

const SRGB_TO_LINEAR = ((): Float32Array => {
  const values = new Float32Array(256);

  for (let value = 0; value < values.length; value++) {
    const normalized = value / 255;

    values[value] = normalized <= 0.04045
      ? normalized / 12.92
      : Math.pow((normalized + 0.055) / 1.055, 2.4);
  }

  return values;
})();

function mappedCoordinate(value: number, size: number, wrap: boolean): number {
  if (wrap) {
    return (value % size + size) % size;
  }

  return Math.max(0, Math.min(size - 1, value));
}

function mappedPixelIndex(
  x: number,
  y: number,
  width: number,
  height: number,
  wrapS: boolean,
  wrapT: boolean,
): number {
  return mappedCoordinate(y, height, wrapT) * width + mappedCoordinate(x, width, wrapS);
}

function gaussianKernel(sigma: number): Float32Array {
  const radius = Math.max(1, Math.ceil(sigma * 2.5));
  const values = new Float32Array(radius * 2 + 1);
  let total = 0;

  for (let offset = -radius; offset <= radius; offset++) {
    const value = Math.exp(-(offset * offset) / (2 * sigma * sigma));

    values[offset + radius] = value;
    total += value;
  }

  for (let index = 0; index < values.length; index++) {
    values[index] /= total;
  }

  return values;
}

function gaussianBlur(
  source: Float32Array,
  width: number,
  height: number,
  sigma: number,
  wrapS: boolean,
  wrapT: boolean,
): Float32Array {
  const kernel = gaussianKernel(sigma);
  const radius = Math.floor(kernel.length / 2);
  const horizontal = new Float32Array(source.length);
  const output = new Float32Array(source.length);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let total = 0;

      for (let offset = -radius; offset <= radius; offset++) {
        const index = mappedPixelIndex(x + offset, y, width, height, wrapS, wrapT);

        total += source[index] * kernel[offset + radius];
      }

      horizontal[y * width + x] = total;
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let total = 0;

      for (let offset = -radius; offset <= radius; offset++) {
        const index = mappedPixelIndex(x, y + offset, width, height, wrapS, wrapT);

        total += horizontal[index] * kernel[offset + radius];
      }

      output[y * width + x] = total;
    }
  }

  return output;
}

function maskedPercentile(values: Float32Array, valid: Uint8Array, percentile: number): number {
  let maximum = 0;
  let validCount = 0;

  for (let index = 0; index < values.length; index++) {
    if (valid[index]) {
      maximum = Math.max(maximum, values[index]);
      validCount += 1;
    }
  }

  if (maximum <= 0 || validCount === 0) {
    return 0;
  }

  const bucketCount = 2048;
  const histogram = new Uint32Array(bucketCount);

  for (let index = 0; index < values.length; index++) {
    if (valid[index]) {
      const bucket = Math.min(bucketCount - 1, Math.floor(values[index] / maximum * (bucketCount - 1)));

      histogram[bucket] += 1;
    }
  }

  const target = Math.max(1, Math.ceil(validCount * Math.max(0, Math.min(1, percentile))));
  let accumulated = 0;

  for (let bucket = 0; bucket < histogram.length; bucket++) {
    accumulated += histogram[bucket];

    if (accumulated >= target) {
      return bucket / (bucketCount - 1) * maximum;
    }
  }

  return maximum;
}

function normalSlopesFromPixels(
  normalXY: Uint8Array,
  width: number,
  height: number,
  normalYSign: 1 | -1,
): SlopeLevel {
  const p = new Float32Array(width * height);
  const q = new Float32Array(width * height);

  for (let pixel = 0; pixel < width * height; pixel++) {
    const nx = (normalXY[pixel * 2] / 255) * 2 - 1;
    const ny = ((normalXY[pixel * 2 + 1] / 255) * 2 - 1) * normalYSign;
    const nz = Math.sqrt(Math.max(1 - nx * nx - ny * ny, 0.04));

    p[pixel] = Math.max(-MAX_NORMAL_SLOPE, Math.min(MAX_NORMAL_SLOPE, -nx / nz));
    q[pixel] = Math.max(-MAX_NORMAL_SLOPE, Math.min(MAX_NORMAL_SLOPE, -ny / nz));
  }

  return { height, normalXY, p, q, width };
}

function normalSlopes(image: DdsImage, maximumDimension: number, normalYSign: 1 | -1): SlopeLevel {
  const level = mipLevelForSize(image, maximumDimension);
  const { data, width, height } = image.getMipmap(level);
  const channels = image.format === FOURCC_ATI2 ? 2 : 4;
  const normalXY = new Uint8Array(width * height * 2);

  for (let pixel = 0; pixel < width * height; pixel++) {
    const offset = pixel * channels;

    // Keep the decoded R/G bytes unchanged. AoW combines assets authored with
    // both OpenGL (+G) and DirectX (-G) conventions, so the paired diffuse
    // guide chooses the Y sign later without ever swapping the source axes.
    normalXY[pixel * 2] = data[offset];
    normalXY[pixel * 2 + 1] = data[offset + 1];
  }

  return normalSlopesFromPixels(normalXY, width, height, normalYSign);
}

function downsampleSlopes(source: SlopeLevel): SlopeLevel {
  const width = Math.max(1, Math.floor(source.width / 2));
  const height = Math.max(1, Math.floor(source.height / 2));
  const p = new Float32Array(width * height);
  const q = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let ps = 0;
      let qs = 0;
      let count = 0;

      for (let dy = 0; dy < 2; dy++) {
        const sourceY = Math.min(y * 2 + dy, source.height - 1);

        for (let dx = 0; dx < 2; dx++) {
          const sourceX = Math.min(x * 2 + dx, source.width - 1);
          const sourceIndex = sourceY * source.width + sourceX;

          ps += source.p[sourceIndex];
          qs += source.q[sourceIndex];
          count += 1;
        }
      }

      const index = y * width + x;

      p[index] = ps / count;
      q[index] = qs / count;
    }
  }

  return { height, p, q, width };
}

function sampleBilinear(
  pixels: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
  wrapS: boolean,
  wrapT: boolean,
): number {
  if (wrapS) {
    u -= Math.floor(u);
  } else {
    u = Math.max(0, Math.min(1, u));
  }

  if (wrapT) {
    v -= Math.floor(v);
  } else {
    v = Math.max(0, Math.min(1, v));
  }

  const fx = u * (width - 1);
  const fy = v * (height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = wrapS ? (x0 + 1) % width : Math.min(x0 + 1, width - 1);
  const y1 = wrapT ? (y0 + 1) % height : Math.min(y0 + 1, height - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = pixels[y0 * width + x0] * (1 - tx) + pixels[y0 * width + x1] * tx;
  const b = pixels[y1 * width + x0] * (1 - tx) + pixels[y1 * width + x1] * tx;

  return a * (1 - ty) + b * ty;
}

function upsampleHeight(source: Float32Array, sourceWidth: number, sourceHeight: number, width: number, height: number): Float32Array {
  const target = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      target[y * width + x] = sampleBilinear(
        source,
        sourceWidth,
        sourceHeight,
        width > 1 ? x / (width - 1) : 0,
        height > 1 ? y / (height - 1) : 0,
        false,
        false,
      );
    }
  }

  return target;
}

function solvePoisson(level: SlopeLevel, initial: Float32Array | null, iterations: number, wrapS: boolean, wrapT: boolean): Float32Array {
  const { height, p, q, width } = level;
  let current = initial || new Float32Array(width * height);
  let next = new Float32Array(width * height);

  for (let iteration = 0; iteration < iterations; iteration++) {
    for (let y = 0; y < height; y++) {
      const up = y > 0 ? y - 1 : (wrapT ? height - 1 : y);
      const down = y + 1 < height ? y + 1 : (wrapT ? 0 : y);

      for (let x = 0; x < width; x++) {
        const left = x > 0 ? x - 1 : (wrapS ? width - 1 : x);
        const right = x + 1 < width ? x + 1 : (wrapS ? 0 : x);
        const index = y * width + x;
        const leftIndex = y * width + left;
        const upIndex = up * width + x;
        const divergence = p[index] - p[leftIndex] + q[index] - q[upIndex];

        next[index] = (current[leftIndex] + current[y * width + right]
          + current[upIndex] + current[down * width + x] - divergence) * 0.25;
      }
    }

    const swap = current;

    current = next;
    next = swap;
  }

  return current;
}

function normalizeHeight(pixels: Float32Array): void {
  let mean = 0;

  for (const value of pixels) {
    mean += value;
  }

  mean /= pixels.length;

  const magnitudes = new Float32Array(pixels.length);

  for (let i = 0; i < pixels.length; i++) {
    magnitudes[i] = Math.abs(pixels[i] - mean);
  }

  magnitudes.sort();

  const scale = magnitudes[Math.min(magnitudes.length - 1, Math.floor(magnitudes.length * 0.98))];

  if (scale > 1e-8) {
    for (let i = 0; i < pixels.length; i++) {
      pixels[i] = Math.max(-1, Math.min(1, (pixels[i] - mean) / scale));
    }
  } else {
    pixels.fill(0);
  }
}

function highPassHeight(
  pixels: Float32Array,
  width: number,
  height: number,
  wrapS: boolean,
  wrapT: boolean,
): void {
  const radius = Math.max(2, Math.floor(Math.max(width, height) / 24));
  const diameter = radius * 2 + 1;
  const horizontal = new Float32Array(pixels.length);
  const blurred = new Float32Array(pixels.length);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;

      for (let offset = -radius; offset <= radius; offset++) {
        let sampleX = x + offset;

        if (wrapS) {
          sampleX = (sampleX % width + width) % width;
        } else {
          sampleX = Math.max(0, Math.min(width - 1, sampleX));
        }

        sum += pixels[y * width + sampleX];
      }

      horizontal[y * width + x] = sum / diameter;
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;

      for (let offset = -radius; offset <= radius; offset++) {
        let sampleY = y + offset;

        if (wrapT) {
          sampleY = (sampleY % height + height) % height;
        } else {
          sampleY = Math.max(0, Math.min(height - 1, sampleY));
        }

        sum += horizontal[sampleY * width + x];
      }

      blurred[y * width + x] = sum / diameter;
    }
  }

  for (let i = 0; i < pixels.length; i++) {
    pixels[i] -= blurred[i];
  }
}

function reconstructNormalHeight(baseLevel: SlopeLevel, wrapS: boolean, wrapT: boolean): Float32Array {
  const levels = [baseLevel];

  while (Math.max(levels[levels.length - 1].width, levels[levels.length - 1].height) > 32) {
    levels.push(downsampleSlopes(levels[levels.length - 1]));
  }

  let heightMap: Float32Array | null = null;
  let previousWidth = 0;
  let previousHeight = 0;

  for (let levelIndex = levels.length - 1; levelIndex >= 0; levelIndex--) {
    const level = levels[levelIndex];

    if (heightMap) {
      heightMap = upsampleHeight(heightMap, previousWidth, previousHeight, level.width, level.height);
    }

    heightMap = solvePoisson(level, heightMap, levelIndex === levels.length - 1 ? 320 : 140, wrapS, wrapT);
    previousWidth = level.width;
    previousHeight = level.height;
  }

  highPassHeight(<Float32Array>heightMap, baseLevel.width, baseLevel.height, wrapS, wrapT);
  normalizeHeight(<Float32Array>heightMap);

  return <Float32Array>heightMap;
}

/**
 * Reconstruct an approximate scalar relief map from the slopes stored in a
 * Warcraft HD DDS normal map. Normal maps contain no absolute height, so the
 * returned values are normalized to a robust -1..1 range.
 */
export function decodeDdsNormalRelief(
  buffer: ArrayBuffer | Uint8Array,
  wrapMode: number,
  maximumDimension = 1024,
): StlScalarMap {
  const image = new DdsImage();

  image.load(buffer);

  const wrapS = Boolean(wrapMode & WrapMode.WrapWidth);
  const wrapT = Boolean(wrapMode & WrapMode.WrapHeight);
  const baseLevel = normalSlopes(image, maximumDimension, 1);
  const heightMap = reconstructNormalHeight(baseLevel, wrapS, wrapT);

  return {
    height: baseLevel.height,
    normalOrientationSource: 'default',
    normalXYPixels: baseLevel.normalXY,
    normalYSign: 1,
    pixels: heightMap,
    sourceHeight: image.height,
    sourceWidth: image.width,
    width: baseLevel.width,
    wrapS,
    wrapT,
  };
}

/**
 * Decode diffuse RGB into a hue-independent perceptual edge guide. The guide
 * is not a height map: it can only reinforce a boundary that the matching
 * normal map independently describes.
 */
export function decodeDdsSurfaceGuide(
  buffer: ArrayBuffer | Uint8Array,
  wrapMode: number,
  maximumDimension = 1024,
): StlSurfaceGuide {
  const image = new DdsImage();

  image.load(buffer);

  const level = mipLevelForSize(image, maximumDimension);
  const { data, width, height } = image.getMipmap(level);
  const channels = image.format === FOURCC_ATI2 ? 2 : 4;
  const wrapS = Boolean(wrapMode & WrapMode.WrapWidth);
  const wrapT = Boolean(wrapMode & WrapMode.WrapHeight);
  const luminance = new Float32Array(width * height);
  const chromaOrange = new Float32Array(width * height);
  const chromaGreen = new Float32Array(width * height);

  for (let pixel = 0; pixel < width * height; pixel++) {
    const offset = pixel * channels;
    const red = SRGB_TO_LINEAR[data[offset]];
    const green = SRGB_TO_LINEAR[channels === 4 ? data[offset + 1] : data[offset]];
    const blue = SRGB_TO_LINEAR[channels === 4 ? data[offset + 2] : data[offset]];

    // Linear-light YCoCg keeps hue-only boundaries visible without privileging
    // any particular palette (the Amani cyan is not special-cased).
    luminance[pixel] = red * 0.25 + green * 0.5 + blue * 0.25;
    chromaOrange[pixel] = red * 0.5 - blue * 0.5;
    chromaGreen[pixel] = green * 0.5 - red * 0.25 - blue * 0.25;
  }

  const blurredLuminance = gaussianBlur(luminance, width, height, 0.85, wrapS, wrapT);
  const blurredOrange = gaussianBlur(chromaOrange, width, height, 0.85, wrapS, wrapT);
  const blurredGreen = gaussianBlur(chromaGreen, width, height, 0.85, wrapS, wrapT);
  const broadLuminance = gaussianBlur(luminance, width, height, 2.2, wrapS, wrapT);
  const broadOrange = gaussianBlur(chromaOrange, width, height, 2.2, wrapS, wrapT);
  const broadGreen = gaussianBlur(chromaGreen, width, height, 2.2, wrapS, wrapT);
  const broadEdgeMagnitude = new Float32Array(width * height);
  const edgeMagnitude = new Float32Array(width * height);
  const directionX = new Int8Array(width * height);
  const directionY = new Int8Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const left = mappedPixelIndex(x - 1, y, width, height, wrapS, wrapT);
      const right = mappedPixelIndex(x + 1, y, width, height, wrapS, wrapT);
      const up = mappedPixelIndex(x, y - 1, width, height, wrapS, wrapT);
      const down = mappedPixelIndex(x, y + 1, width, height, wrapS, wrapT);
      const lx = (blurredLuminance[right] - blurredLuminance[left]) * 0.5;
      const ly = (blurredLuminance[down] - blurredLuminance[up]) * 0.5;
      const ox = (blurredOrange[right] - blurredOrange[left]) * 0.5;
      const oy = (blurredOrange[down] - blurredOrange[up]) * 0.5;
      const gx = (blurredGreen[right] - blurredGreen[left]) * 0.5;
      const gy = (blurredGreen[down] - blurredGreen[up]) * 0.5;
      const jxx = lx * lx + ox * ox + gx * gx;
      const jyy = ly * ly + oy * oy + gy * gy;
      const jxy = lx * ly + ox * oy + gx * gy;
      const angle = 0.5 * Math.atan2(2 * jxy, jxx - jyy);
      const index = y * width + x;
      const broadLx = (broadLuminance[right] - broadLuminance[left]) * 0.5;
      const broadLy = (broadLuminance[down] - broadLuminance[up]) * 0.5;
      const broadOx = (broadOrange[right] - broadOrange[left]) * 0.5;
      const broadOy = (broadOrange[down] - broadOrange[up]) * 0.5;
      const broadGx = (broadGreen[right] - broadGreen[left]) * 0.5;
      const broadGy = (broadGreen[down] - broadGreen[up]) * 0.5;

      edgeMagnitude[index] = Math.sqrt(jxx + jyy);
      broadEdgeMagnitude[index] = Math.hypot(broadLx, broadLy, broadOx, broadOy, broadGx, broadGy);
      directionX[index] = Math.round(Math.cos(angle) * 127);
      directionY[index] = Math.round(Math.sin(angle) * 127);
    }
  }

  return {
    broadEdgeMagnitude,
    directionX,
    directionY,
    edgeMagnitude,
    height,
    sourceHeight: image.height,
    sourceWidth: image.width,
    width,
    wrapS,
    wrapT,
  };
}

function erodeValidPixels(
  source: Uint8Array,
  width: number,
  height: number,
  wrapS: boolean,
  wrapT: boolean,
): Uint8Array {
  const output = new Uint8Array(source.length);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      if (source[index]
        && source[mappedPixelIndex(x - 2, y, width, height, wrapS, wrapT)]
        && source[mappedPixelIndex(x + 2, y, width, height, wrapS, wrapT)]
        && source[mappedPixelIndex(x, y - 2, width, height, wrapS, wrapT)]
        && source[mappedPixelIndex(x, y + 2, width, height, wrapS, wrapT)]) {
        output[index] = 1;
      }
    }
  }

  return output;
}

function nmsNeighborOffset(directionX: number, directionY: number): [number, number] {
  const x = Math.abs(directionX);
  const y = Math.abs(directionY);

  if (x > y * 2.414) {
    return [1, 0];
  }

  if (y > x * 2.414) {
    return [0, 1];
  }

  return [1, directionX * directionY >= 0 ? 1 : -1];
}

interface ConfirmedEdges {
  edges: Uint8Array;
  edgeCount: number;
}

function extractConfirmedEdges(
  diffuseEdges: Float32Array,
  directionX: Int8Array,
  directionY: Int8Array,
  normalEvidence: Float32Array,
  alignment: Float32Array,
  valid: Uint8Array,
  width: number,
  height: number,
  wrapS: boolean,
  wrapT: boolean,
  diffusePercentile: number,
  normalPercentile: number,
): ConfirmedEdges {
  const diffuseHigh = Math.max(0.02, maskedPercentile(diffuseEdges, valid, diffusePercentile));
  const normalHigh = Math.max(0.04, maskedPercentile(normalEvidence, valid, normalPercentile));
  const diffuseLow = diffuseHigh * 0.5;
  const normalLow = normalHigh * 0.5;
  const seed = new Uint8Array(valid.length);
  const weak = new Uint8Array(valid.length);
  let strongDiffuseCount = 0;
  let seedCount = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      if (!valid[index] || diffuseEdges[index] < diffuseLow) {
        continue;
      }

      const [offsetX, offsetY] = nmsNeighborOffset(directionX[index], directionY[index]);
      const previous = mappedPixelIndex(x - offsetX, y - offsetY, width, height, wrapS, wrapT);
      const following = mappedPixelIndex(x + offsetX, y + offsetY, width, height, wrapS, wrapT);

      if (diffuseEdges[index] < diffuseEdges[previous] || diffuseEdges[index] < diffuseEdges[following]) {
        continue;
      }

      if (diffuseEdges[index] >= diffuseHigh) {
        strongDiffuseCount += 1;
      }

      if (normalEvidence[index] >= normalLow && alignment[index] >= 0.4) {
        weak[index] = 1;
      }

      if (diffuseEdges[index] >= diffuseHigh
        && normalEvidence[index] >= normalHigh
        && alignment[index] >= 0.6) {
        seed[index] = 1;
        seedCount += 1;
      }
    }
  }

  if (seedCount < 32 || strongDiffuseCount === 0 || seedCount / strongDiffuseCount < 0.2) {
    return { edges: new Uint8Array(valid.length), edgeCount: 0 };
  }

  const queue = new Int32Array(valid.length);
  const connected = new Uint8Array(valid.length);
  let head = 0;
  let tail = 0;

  for (let index = 0; index < seed.length; index++) {
    if (seed[index]) {
      connected[index] = 1;
      queue[tail++] = index;
    }
  }

  while (head < tail) {
    const index = queue[head++];
    const x = index % width;
    const y = Math.floor(index / width);

    for (let offsetY = -1; offsetY <= 1; offsetY++) {
      for (let offsetX = -1; offsetX <= 1; offsetX++) {
        if (offsetX === 0 && offsetY === 0) {
          continue;
        }

        const neighbor = mappedPixelIndex(x + offsetX, y + offsetY, width, height, wrapS, wrapT);

        if (weak[neighbor] && !connected[neighbor]) {
          connected[neighbor] = 1;
          queue[tail++] = neighbor;
        }
      }
    }
  }

  // Remove compression specks and weakly-confirmed components. Diffuse color
  // never survives this pass unless a coherent normal-authored edge agrees.
  const visited = new Uint8Array(valid.length);
  const componentQueue = new Int32Array(valid.length);
  const edges = new Uint8Array(valid.length);
  let edgeCount = 0;

  for (let start = 0; start < connected.length; start++) {
    if (!connected[start] || visited[start]) {
      continue;
    }

    let componentHead = 0;
    let componentTail = 0;
    let confirmedCount = 0;

    visited[start] = 1;
    componentQueue[componentTail++] = start;

    while (componentHead < componentTail) {
      const index = componentQueue[componentHead++];
      const x = index % width;
      const y = Math.floor(index / width);

      if (normalEvidence[index] >= normalHigh && alignment[index] >= 0.6) {
        confirmedCount += 1;
      }

      for (let offsetY = -1; offsetY <= 1; offsetY++) {
        for (let offsetX = -1; offsetX <= 1; offsetX++) {
          if (offsetX === 0 && offsetY === 0) {
            continue;
          }

          const neighbor = mappedPixelIndex(x + offsetX, y + offsetY, width, height, wrapS, wrapT);

          if (connected[neighbor] && !visited[neighbor]) {
            visited[neighbor] = 1;
            componentQueue[componentTail++] = neighbor;
          }
        }
      }
    }

    if (componentTail >= 6 && confirmedCount / componentTail >= 0.6) {
      for (let componentIndex = 0; componentIndex < componentTail; componentIndex++) {
        edges[componentQueue[componentIndex]] = 1;
      }

      edgeCount += componentTail;
    }
  }

  return { edges, edgeCount };
}

function normalOrientationValidPixels(
  relief: StlScalarMap,
  validPixels?: Uint8Array,
  coverage?: StlScalarMap,
): Uint8Array {
  const { height, width } = relief;
  const valid = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      valid[index] = !validPixels || validPixels.length !== valid.length || validPixels[index] ? 1 : 0;

      if (coverage) {
        const u = width > 1 ? x / (width - 1) : 0;
        const v = height > 1 ? y / (height - 1) : 0;

        if (sampleStlScalarMap(coverage, u, v) < 0.75) {
          valid[index] = 0;
        }
      }

      if ((!relief.wrapS && (x < 2 || x + 2 >= width))
        || (!relief.wrapT && (y < 2 || y + 2 >= height))) {
        valid[index] = 0;
      }
    }
  }

  return erodeValidPixels(valid, width, height, relief.wrapS, relief.wrapT);
}

function guideNormalOrientation(
  relief: StlScalarMap,
  guide: StlSurfaceGuide,
  valid: Uint8Array,
): NormalOrientationChoice | null {
  const { height, width } = relief;
  const normalXY = relief.normalXYPixels;
  const pixelCount = width * height;

  if (!normalXY || normalXY.length !== pixelCount * 2 || guide.width <= 0 || guide.height <= 0) {
    return null;
  }

  const fineEdges = new Float32Array(pixelCount);
  const broadEdges = new Float32Array(pixelCount);

  for (let y = 0; y < height; y++) {
    const guideY = Math.round((height > 1 ? y / (height - 1) : 0) * (guide.height - 1));

    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const guideX = Math.round((width > 1 ? x / (width - 1) : 0) * (guide.width - 1));
      const guideIndex = guideY * guide.width + guideX;

      fineEdges[index] = guide.edgeMagnitude[guideIndex];
      broadEdges[index] = guide.broadEdgeMagnitude[guideIndex];
    }
  }

  const eligibleEdge = maskedPercentile(fineEdges, valid, 0.9);
  const fineScale = maskedPercentile(fineEdges, valid, 0.985);
  const broadScale = maskedPercentile(broadEdges, valid, 0.985);

  if (eligibleEdge <= 1e-8 || fineScale <= 1e-8 || broadScale <= 1e-8) {
    return null;
  }

  let eligibleCount = 0;
  let plusTotal = 0;
  let minusTotal = 0;
  let weightTotal = 0;

  for (let y = 0; y < height; y++) {
    const guideY = Math.round((height > 1 ? y / (height - 1) : 0) * (guide.height - 1));

    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      if (!valid[index] || fineEdges[index] < eligibleEdge) {
        continue;
      }

      const nx = normalXY[index * 2] / 255 * 2 - 1;
      const rawNy = normalXY[index * 2 + 1] / 255 * 2 - 1;
      const activity = Math.hypot(nx, rawNy);

      if (activity < 0.035) {
        continue;
      }

      const guideX = Math.round((width > 1 ? x / (width - 1) : 0) * (guide.width - 1));
      const guideIndex = guideY * guide.width + guideX;
      const directionX = guide.directionX[guideIndex] / 127;
      const directionY = guide.directionY[guideIndex] / 127;
      const normalGate = Math.max(0, Math.min(1, (activity - 0.035) / 0.2));
      const diffuseWeight = Math.sqrt(
        Math.max(0, Math.min(1, fineEdges[index] / fineScale))
        * Math.max(0, Math.min(1, broadEdges[index] / broadScale)),
      );
      const weight = diffuseWeight * normalGate;

      if (weight <= 1e-6) {
        continue;
      }

      plusTotal += Math.min(1, Math.abs(directionX * nx + directionY * rawNy) / activity) * weight;
      minusTotal += Math.min(1, Math.abs(directionX * nx - directionY * rawNy) / activity) * weight;
      weightTotal += weight;
      eligibleCount += 1;
    }
  }

  if (eligibleCount < 256 || weightTotal < 64) {
    return null;
  }

  const plusScore = plusTotal / weightTotal;
  const minusScore = minusTotal / weightTotal;
  const winner = Math.max(plusScore, minusScore);
  const loser = Math.min(plusScore, minusScore);
  const confident = winner >= 0.55
    && (winner - loser >= 0.08 || winner >= loser * 1.15);

  if (!confident) {
    return null;
  }

  return {
    sign: minusScore > plusScore ? -1 : 1,
    source: 'surface-guide',
  };
}

function curlNormalOrientation(relief: StlScalarMap, valid: Uint8Array): NormalOrientationChoice | null {
  const { height, width } = relief;
  const normalXY = relief.normalXYPixels;
  const pixelCount = width * height;

  if (!normalXY || normalXY.length !== pixelCount * 2 || width < 5 || height < 5) {
    return null;
  }

  const p = new Float32Array(pixelCount);
  const q = new Float32Array(pixelCount);
  const activity = new Float32Array(pixelCount);

  for (let index = 0; index < pixelCount; index++) {
    const nx = normalXY[index * 2] / 255 * 2 - 1;
    const ny = normalXY[index * 2 + 1] / 255 * 2 - 1;
    const normalActivity = Math.hypot(nx, ny);
    const nz = Math.sqrt(Math.max(1 - nx * nx - ny * ny, 0.04));

    activity[index] = normalActivity;
    p[index] = Math.max(-MAX_NORMAL_SLOPE, Math.min(MAX_NORMAL_SLOPE, -nx / nz));
    q[index] = Math.max(-MAX_NORMAL_SLOPE, Math.min(MAX_NORMAL_SLOPE, -ny / nz));
  }

  let plusResidual = 0;
  let minusResidual = 0;
  let sampleCount = 0;

  for (let y = 2; y + 2 < height; y++) {
    for (let x = 2; x + 2 < width; x++) {
      const index = y * width + x;
      const left = index - 1;
      const right = index + 1;
      const up = index - width;
      const down = index + width;

      if (!valid[index] || !valid[left] || !valid[right] || !valid[up] || !valid[down]
        || activity[index] < 0.035) {
        continue;
      }

      const dpdy = (p[down] - p[up]) * 0.5;
      const dqdx = (q[right] - q[left]) * 0.5;

      // A capped mean is a cheap robust estimator: block-compression spikes
      // cannot decide the convention for an otherwise integrable slope field.
      plusResidual += Math.min(0.25, Math.abs(dpdy - dqdx));
      minusResidual += Math.min(0.25, Math.abs(dpdy + dqdx));
      sampleCount += 1;
    }
  }

  if (sampleCount < 256) {
    return null;
  }

  plusResidual /= sampleCount;
  minusResidual /= sampleCount;

  if (plusResidual < minusResidual && plusResidual <= minusResidual * 0.85) {
    return { sign: 1, source: 'curl' };
  }

  if (minusResidual < plusResidual && minusResidual <= plusResidual * 0.85) {
    return { sign: -1, source: 'curl' };
  }

  return null;
}

function orientNormalRelief(
  relief: StlScalarMap,
  guide: StlSurfaceGuide,
  validPixels?: Uint8Array,
  coverage?: StlScalarMap,
): StlScalarMap {
  const normalXY = relief.normalXYPixels;

  if (!normalXY || normalXY.length !== relief.width * relief.height * 2) {
    return relief;
  }

  const valid = normalOrientationValidPixels(relief, validPixels, coverage);
  const choice = guideNormalOrientation(relief, guide, valid)
    || curlNormalOrientation(relief, valid)
    || <NormalOrientationChoice>{ sign: 1, source: 'default' };

  if (choice.sign === (relief.normalYSign || 1)) {
    return {
      ...relief,
      normalOrientationSource: choice.source,
      normalYSign: choice.sign,
    };
  }

  // Base decoding solves +G once. Only a confidently selected -G convention
  // pays for this second reconstruction; no pair decodes both candidates.
  const baseLevel = normalSlopesFromPixels(normalXY, relief.width, relief.height, choice.sign);

  return {
    ...relief,
    normalOrientationSource: choice.source,
    normalYSign: choice.sign,
    pixels: reconstructNormalHeight(baseLevel, relief.wrapS, relief.wrapT),
  };
}

/**
 * Estimate whether fine normal variation forms a printable directional
 * structure. Sign-invariant structure tensors treat the two slopes of a fur,
 * rope, or fold ridge as the same direction, while pore-scale and compression
 * noise with rapidly changing directions loses coherence in the neighborhood.
 */
function normalDirectionalDetailConfidence(
  normalXY: Uint8Array,
  width: number,
  height: number,
  normalYSign: 1 | -1,
  wrapS: boolean,
  wrapT: boolean,
): Float32Array {
  const pixelCount = width * height;
  const xx = new Float32Array(pixelCount);
  const yy = new Float32Array(pixelCount);
  const xy = new Float32Array(pixelCount);

  for (let index = 0; index < pixelCount; index++) {
    const nx = normalXY[index * 2] / 255 * 2 - 1;
    const ny = (normalXY[index * 2 + 1] / 255 * 2 - 1) * normalYSign;

    xx[index] = nx * nx;
    yy[index] = ny * ny;
    xy[index] = nx * ny;
  }

  const broadXx = gaussianBlur(xx, width, height, 3, wrapS, wrapT);
  const broadYy = gaussianBlur(yy, width, height, 3, wrapS, wrapT);
  const broadXy = gaussianBlur(xy, width, height, 3, wrapS, wrapT);
  const regionalXx = gaussianBlur(xx, width, height, 11, wrapS, wrapT);
  const regionalYy = gaussianBlur(yy, width, height, 11, wrapS, wrapT);
  const regionalXy = gaussianBlur(xy, width, height, 11, wrapS, wrapT);
  const confidence = new Float32Array(pixelCount);

  for (let index = 0; index < pixelCount; index++) {
    const energy = broadXx[index] + broadYy[index];

    if (energy <= 1e-6) continue;

    const localCoherence = Math.min(1, Math.hypot(
      broadXx[index] - broadYy[index],
      broadXy[index] * 2,
    ) / energy);
    const regionalEnergy = regionalXx[index] + regionalYy[index];
    const regionalCoherence = regionalEnergy > 1e-6
      ? Math.min(1, Math.hypot(
        regionalXx[index] - regionalYy[index],
        regionalXy[index] * 2,
      ) / regionalEnergy)
      : 0;
    const localT = Math.max(0, Math.min(1, (localCoherence - 0.35) / 0.5));
    const regionalT = Math.max(0, Math.min(1, (regionalCoherence - 0.35) / 0.5));
    const localConfidence = localT * localT * (3 - 2 * localT);
    const regionalConfidence = regionalT * regionalT * (3 - 2 * regionalT);

    // Long fibers and folds remain coherent at both scales. Short scratches,
    // pores, and clustered hard-surface grain may align locally, but their
    // direction changes across the regional neighborhood and is attenuated.
    confidence[index] = Math.sqrt(localConfidence * regionalConfidence);
  }

  return confidence;
}

/**
 * Reinforce normal-derived local relief only along diffuse boundaries that the
 * normal map independently confirms. Color supplies neither height nor sign.
 */
export function fuseStlSurfaceGuideSigned(
  relief: StlScalarMap,
  guide: StlSurfaceGuide,
  validPixels?: Uint8Array,
  coverage?: StlScalarMap,
): StlScalarMap {
  relief = orientNormalRelief(relief, guide, validPixels, coverage);

  const { height, width } = relief;
  const pixelCount = width * height;
  const normalXY = relief.normalXYPixels;
  const normalYSign = relief.normalYSign || 1;

  if (!normalXY || normalXY.length !== pixelCount * 2 || pixelCount === 0) {
    return relief;
  }

  const diffuseEdges = new Float32Array(pixelCount);
  const directionX = new Int8Array(pixelCount);
  const directionY = new Int8Array(pixelCount);
  const valid = new Uint8Array(pixelCount);
  const activity = new Float32Array(pixelCount);

  for (let y = 0; y < height; y++) {
    const guideY = Math.round((height > 1 ? y / (height - 1) : 0) * (guide.height - 1));

    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const guideX = Math.round((width > 1 ? x / (width - 1) : 0) * (guide.width - 1));
      const guideIndex = guideY * guide.width + guideX;
      const nx = normalXY[index * 2] / 255 * 2 - 1;
      const ny = (normalXY[index * 2 + 1] / 255 * 2 - 1) * normalYSign;

      diffuseEdges[index] = guide.edgeMagnitude[guideIndex];
      directionX[index] = guide.directionX[guideIndex];
      directionY[index] = guide.directionY[guideIndex];
      activity[index] = Math.hypot(nx, ny);
      valid[index] = !validPixels || validPixels.length !== pixelCount || validPixels[index] ? 1 : 0;

      if (coverage) {
        const u = width > 1 ? x / (width - 1) : 0;
        const v = height > 1 ? y / (height - 1) : 0;

        if (sampleStlScalarMap(coverage, u, v) < 0.75) {
          valid[index] = 0;
        }
      }

      if ((!relief.wrapS && (x < 2 || x + 2 >= width))
        || (!relief.wrapT && (y < 2 || y + 2 >= height))) {
        valid[index] = 0;
      }
    }
  }

  const erodedValid = erodeValidPixels(valid, width, height, relief.wrapS, relief.wrapT);
  const normalEvidence = new Float32Array(pixelCount);
  const alignment = new Float32Array(pixelCount);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const guideX = directionX[index] / 127;
      const guideY = directionY[index] / 127;
      let maximumActivity = 0;

      for (let offsetY = -2; offsetY <= 2; offsetY++) {
        for (let offsetX = -2; offsetX <= 2; offsetX++) {
          const sampleIndex = mappedPixelIndex(x + offsetX, y + offsetY, width, height, relief.wrapS, relief.wrapT);

          maximumActivity = Math.max(maximumActivity, activity[sampleIndex]);
        }
      }

      const nx = normalXY[index * 2] / 255 * 2 - 1;
      const ny = (normalXY[index * 2 + 1] / 255 * 2 - 1) * normalYSign;
      const normalLength = Math.hypot(nx, ny);

      normalEvidence[index] = maximumActivity;
      alignment[index] = normalLength > 1e-5
        ? Math.abs(guideX * nx + guideY * ny) / normalLength
        : 0;
    }
  }

  let confirmed = extractConfirmedEdges(
    diffuseEdges,
    directionX,
    directionY,
    normalEvidence,
    alignment,
    erodedValid,
    width,
    height,
    relief.wrapS,
    relief.wrapT,
    0.92,
    0.75,
  );
  let validCount = 0;

  for (const value of erodedValid) {
    validCount += value;
  }

  if (validCount === 0) {
    return relief;
  }

  let edgeCoverage = confirmed.edgeCount / validCount;

  if (edgeCoverage > 0.06) {
    confirmed = extractConfirmedEdges(
      diffuseEdges,
      directionX,
      directionY,
      normalEvidence,
      alignment,
      erodedValid,
      width,
      height,
      relief.wrapS,
      relief.wrapT,
      0.97,
      0.85,
    );
    edgeCoverage = confirmed.edgeCount / validCount;
  }

  if (confirmed.edgeCount < 32 || edgeCoverage < 0.0002 || edgeCoverage > 0.08) {
    return relief;
  }

  const edgeFloats = new Float32Array(pixelCount);

  for (let index = 0; index < pixelCount; index++) {
    edgeFloats[index] = confirmed.edges[index];
  }

  const support = gaussianBlur(edgeFloats, width, height, 1.25, relief.wrapS, relief.wrapT);
  const broadHeight = gaussianBlur(relief.pixels, width, height, 2, relief.wrapS, relief.wrapT);
  const directionalConfidence = normalDirectionalDetailConfidence(
    normalXY,
    width,
    height,
    normalYSign,
    relief.wrapS,
    relief.wrapT,
  );
  const pixels = new Float32Array(pixelCount);
  const importancePixels = new Uint8Array(pixelCount);

  for (let index = 0; index < pixelCount; index++) {
    const localNormalDetail = relief.pixels[index] - broadHeight[index];
    const guideConfidence = Math.max(support[index], confirmed.edges[index]);
    const structuredConfidence = Math.max(directionalConfidence[index], guideConfidence);
    // Broad anatomy always remains. Fine unstructured variation is reduced to
    // 20%, while persistent or diffuse-confirmed strands, folds, stitching,
    // and rope ridges retain their full depth and a small bounded emphasis.
    const fineGain = Math.min(1.25, 0.2 + structuredConfidence * 0.8
      + guideConfidence * 0.25);

    pixels[index] = erodedValid[index]
      ? Math.max(-1, Math.min(1, broadHeight[index] + localNormalDetail * fineGain))
      : relief.pixels[index];
    importancePixels[index] = Math.round(Math.max(support[index], confirmed.edges[index]) * 255);
  }

  return {
    guidedEdgePixels: confirmed.edgeCount,
    height,
    importancePixels,
    normalOrientationSource: relief.normalOrientationSource,
    normalYSign: relief.normalYSign,
    pixels,
    sourceHeight: relief.sourceHeight,
    sourceWidth: relief.sourceWidth,
    width,
    wrapS: relief.wrapS,
    wrapT: relief.wrapT,
  };
}

/**
 * Convert normal-confirmed perceptual edges into narrow printable bevels. The
 * diffuse map can locate a border, but a flat normal map always yields zero;
 * no palette, hue, object name, or model-specific region is special-cased.
 */
export function fuseStlSurfaceGuide(
  relief: StlScalarMap,
  guide: StlSurfaceGuide,
  validPixels?: Uint8Array,
  coverage?: StlScalarMap,
): StlScalarMap {
  relief = orientNormalRelief(relief, guide, validPixels, coverage);

  const { height, width } = relief;
  const pixelCount = width * height;
  const normalXY = relief.normalXYPixels;
  const normalYSign = relief.normalYSign || 1;

  if (!normalXY || normalXY.length !== pixelCount * 2 || pixelCount === 0) {
    return relief;
  }

  const fineEdges = new Float32Array(pixelCount);
  const broadEdges = new Float32Array(pixelCount);
  const directionX = new Int8Array(pixelCount);
  const directionY = new Int8Array(pixelCount);
  const activity = new Float32Array(pixelCount);
  const valid = new Uint8Array(pixelCount);

  for (let y = 0; y < height; y++) {
    const guideY = Math.round((height > 1 ? y / (height - 1) : 0) * (guide.height - 1));

    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const guideX = Math.round((width > 1 ? x / (width - 1) : 0) * (guide.width - 1));
      const guideIndex = guideY * guide.width + guideX;
      const nx = normalXY[index * 2] / 255 * 2 - 1;
      const ny = (normalXY[index * 2 + 1] / 255 * 2 - 1) * normalYSign;

      fineEdges[index] = guide.edgeMagnitude[guideIndex];
      broadEdges[index] = guide.broadEdgeMagnitude[guideIndex];
      directionX[index] = guide.directionX[guideIndex];
      directionY[index] = guide.directionY[guideIndex];
      activity[index] = Math.hypot(nx, ny);
      valid[index] = !validPixels || validPixels.length !== pixelCount || validPixels[index] ? 1 : 0;

      if (coverage) {
        const u = width > 1 ? x / (width - 1) : 0;
        const v = height > 1 ? y / (height - 1) : 0;

        if (sampleStlScalarMap(coverage, u, v) < 0.75) {
          valid[index] = 0;
        }
      }

      if ((!relief.wrapS && (x < 2 || x + 2 >= width))
        || (!relief.wrapT && (y < 2 || y + 2 >= height))) {
        valid[index] = 0;
      }
    }
  }

  const erodedValid = erodeValidPixels(valid, width, height, relief.wrapS, relief.wrapT);
  const fineScale = maskedPercentile(fineEdges, erodedValid, 0.985);
  const broadScale = maskedPercentile(broadEdges, erodedValid, 0.985);

  if (fineScale <= 1e-8 || broadScale <= 1e-8) {
    return relief;
  }

  const score = new Float32Array(pixelCount);
  let validCount = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      if (!erodedValid[index]) {
        continue;
      }

      validCount += 1;

      let maximumActivity = 0;

      for (let offsetY = -2; offsetY <= 2; offsetY++) {
        for (let offsetX = -2; offsetX <= 2; offsetX++) {
          maximumActivity = Math.max(
            maximumActivity,
            activity[mappedPixelIndex(x + offsetX, y + offsetY, width, height, relief.wrapS, relief.wrapT)],
          );
        }
      }

      const normalGate = Math.max(0, Math.min(1, (maximumActivity - 0.035) / 0.2));

      if (normalGate <= 0) {
        continue;
      }

      const nx = normalXY[index * 2] / 255 * 2 - 1;
      const ny = (normalXY[index * 2 + 1] / 255 * 2 - 1) * normalYSign;
      const normalLength = Math.hypot(nx, ny);
      const guideX = directionX[index] / 127;
      const guideY = directionY[index] / 127;
      const alignment = normalLength > 1e-5
        ? Math.abs(guideX * nx + guideY * ny) / normalLength
        : 0;
      const diffuseEdge = Math.sqrt(
        Math.max(0, Math.min(1, fineEdges[index] / fineScale))
        * Math.max(0, Math.min(1, broadEdges[index] / broadScale)),
      );

      score[index] = diffuseEdge * normalGate * (0.2 + alignment * 0.8);
    }
  }

  const centerline = new Uint8Array(pixelCount);
  let edgeCount = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      if (score[index] < 0.16) {
        continue;
      }

      const [offsetX, offsetY] = nmsNeighborOffset(directionX[index], directionY[index]);
      const previous = mappedPixelIndex(x - offsetX, y - offsetY, width, height, relief.wrapS, relief.wrapT);
      const following = mappedPixelIndex(x + offsetX, y + offsetY, width, height, relief.wrapS, relief.wrapT);

      if (score[index] >= score[previous] && score[index] >= score[following]) {
        centerline[index] = 1;
        edgeCount += 1;
      }
    }
  }

  if (validCount === 0 || edgeCount < 32 || edgeCount / validCount > 0.08) {
    return relief;
  }

  const connected = new Float32Array(pixelCount);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let found = false;

      for (let offsetY = -1; !found && offsetY <= 1; offsetY++) {
        for (let offsetX = -1; offsetX <= 1; offsetX++) {
          if (centerline[mappedPixelIndex(x + offsetX, y + offsetY, width, height, relief.wrapS, relief.wrapT)]) {
            found = true;
            break;
          }
        }
      }

      connected[y * width + x] = found ? 1 : 0;
    }
  }

  const ridge = gaussianBlur(connected, width, height, 0.58, relief.wrapS, relief.wrapT);
  const pixels = new Float32Array(pixelCount);
  const importancePixels = new Uint8Array(pixelCount);

  for (let index = 0; index < pixelCount; index++) {
    const confidence = Math.max(0.58, Math.min(1, 0.58 + score[index] * 1.8));
    const bevel = ridge[index] * confidence;

    // Normal-only microrelief remains present but subdued so the coherent,
    // independently-confirmed edge is readable in an untextured print.
    pixels[index] = Math.max(-1, Math.min(1, relief.pixels[index] * 0.08 + bevel * 0.7));
    importancePixels[index] = Math.round(Math.max(bevel, centerline[index]) * 255);
  }

  return {
    guidedEdgePixels: edgeCount,
    height,
    importancePixels,
    normalOrientationSource: relief.normalOrientationSource,
    normalYSign: relief.normalYSign,
    pixels,
    sourceHeight: relief.sourceHeight,
    sourceWidth: relief.sourceWidth,
    width,
    wrapS: relief.wrapS,
    wrapT: relief.wrapT,
  };
}

/**
 * Locate the printable silhouette in a decoded alpha map. Both sides of each
 * transition are marked because bilinear sampling places the actual threshold
 * between texel centers. The adaptive STL tessellator can then spend its
 * triangle budget at cutout edges instead of uniformly across opaque artwork.
 */
export function buildStlCoverageImportance(
  pixels: Float32Array,
  width: number,
  height: number,
  wrapS: boolean,
  wrapT: boolean,
  threshold = 0.75,
): StlCoverageImportance {
  const importancePixels = new Uint8Array(Math.max(0, width * height));

  if (width <= 0 || height <= 0 || pixels.length !== width * height) {
    return { edgePixels: 0, importancePixels };
  }

  const markTransition = (first: number, second: number): void => {
    if ((pixels[first] >= threshold) !== (pixels[second] >= threshold)) {
      importancePixels[first] = 255;
      importancePixels[second] = 255;
    }
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      if (x + 1 < width) {
        markTransition(index, index + 1);
      } else if (wrapS && width > 1) {
        markTransition(index, y * width);
      }

      if (y + 1 < height) {
        markTransition(index, index + width);
      } else if (wrapT && height > 1) {
        markTransition(index, x);
      }
    }
  }

  let edgePixels = 0;

  for (const importance of importancePixels) {
    if (importance !== 0) edgePixels += 1;
  }

  return { edgePixels, importancePixels };
}

/** Decode only the coverage/alpha channel used by a Transparent material. */
export function decodeDdsCoverage(
  buffer: ArrayBuffer | Uint8Array,
  wrapMode: number,
  maximumDimension = 1024,
): StlScalarMap {
  const image = new DdsImage();

  image.load(buffer);

  const level = mipLevelForSize(image, maximumDimension);
  const { data, width, height } = image.getMipmap(level);
  const channels = image.format === FOURCC_ATI2 ? 2 : 4;
  const pixels = new Float32Array(width * height);
  let coverageMinimum = 1;
  let coverageMaximum = 0;

  for (let pixel = 0; pixel < pixels.length; pixel++) {
    const coverage = channels === 4 ? data[pixel * channels + 3] / 255 : 1;

    pixels[pixel] = coverage;
    coverageMinimum = Math.min(coverageMinimum, coverage);
    coverageMaximum = Math.max(coverageMaximum, coverage);
  }

  const wrapS = Boolean(wrapMode & WrapMode.WrapWidth);
  const wrapT = Boolean(wrapMode & WrapMode.WrapHeight);
  const importance = buildStlCoverageImportance(pixels, width, height, wrapS, wrapT);

  return {
    coverageEdgePixels: importance.edgePixels,
    coverageMaximum,
    coverageMinimum,
    height,
    importancePixels: importance.edgePixels > 0 ? importance.importancePixels : undefined,
    pixels,
    sourceHeight: image.height,
    sourceWidth: image.width,
    width,
    wrapS,
    wrapT,
  };
}

export function sampleStlScalarMap(map: StlScalarMap, u: number, v: number): number {
  return sampleBilinear(map.pixels, map.width, map.height, u, v, map.wrapS, map.wrapT);
}
