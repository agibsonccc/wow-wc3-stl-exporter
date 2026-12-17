import MdlxGeoset from '../../../parsers/mdlx/geoset';
import { buildHdSkinBonePalette, resolveHdSkinBoneIndex } from '../../../utils/mdlx/hdskin';
import MdxModel from './model';
import Geoset from './geoset';
import { SkinningType, Batch } from './batch';

/**
 * Generate tangent frames for HD geosets that omit the optional TANG chunk.
 * Warcraft accepts these models, but the viewer's HD shader still needs a
 * valid tangent basis to read the normal map.
 */
export function generateTangents(geoset: MdlxGeoset): Float32Array {
  const positions = geoset.vertices;
  const normals = geoset.normals;
  const uvs = geoset.uvSets[0];
  const faces = geoset.faces;
  const vertices = positions.length / 3;
  const tangents = new Float32Array(vertices * 4);
  const tangentSums = new Float32Array(vertices * 3);
  const bitangentSums = new Float32Array(vertices * 3);

  if (uvs && uvs.length === vertices * 2 && geoset.faceTypeGroups[0] === 4) {
    for (let face = 0; face + 2 < faces.length; face += 3) {
      const i0 = faces[face];
      const i1 = faces[face + 1];
      const i2 = faces[face + 2];

      if (i0 >= vertices || i1 >= vertices || i2 >= vertices) {
        continue;
      }

      const p0 = i0 * 3;
      const p1 = i1 * 3;
      const p2 = i2 * 3;
      const uv0 = i0 * 2;
      const uv1 = i1 * 2;
      const uv2 = i2 * 2;
      const e1x = positions[p1] - positions[p0];
      const e1y = positions[p1 + 1] - positions[p0 + 1];
      const e1z = positions[p1 + 2] - positions[p0 + 2];
      const e2x = positions[p2] - positions[p0];
      const e2y = positions[p2 + 1] - positions[p0 + 1];
      const e2z = positions[p2 + 2] - positions[p0 + 2];
      const du1 = uvs[uv1] - uvs[uv0];
      const dv1 = uvs[uv1 + 1] - uvs[uv0 + 1];
      const du2 = uvs[uv2] - uvs[uv0];
      const dv2 = uvs[uv2 + 1] - uvs[uv0 + 1];
      const determinant = du1 * dv2 - dv1 * du2;

      if (Math.abs(determinant) < 1e-8) {
        continue;
      }

      const inverse = 1 / determinant;
      const tx = (e1x * dv2 - e2x * dv1) * inverse;
      const ty = (e1y * dv2 - e2y * dv1) * inverse;
      const tz = (e1z * dv2 - e2z * dv1) * inverse;
      const bx = (e2x * du1 - e1x * du2) * inverse;
      const by = (e2y * du1 - e1y * du2) * inverse;
      const bz = (e2z * du1 - e1z * du2) * inverse;

      for (const index of [i0, i1, i2]) {
        const offset = index * 3;

        tangentSums[offset] += tx;
        tangentSums[offset + 1] += ty;
        tangentSums[offset + 2] += tz;
        bitangentSums[offset] += bx;
        bitangentSums[offset + 1] += by;
        bitangentSums[offset + 2] += bz;
      }
    }
  }

  for (let vertex = 0; vertex < vertices; vertex++) {
    const normalOffset = vertex * 3;
    const tangentOffset = vertex * 4;
    let nx = normals[normalOffset];
    let ny = normals[normalOffset + 1];
    let nz = normals[normalOffset + 2];
    const normalLength = Math.hypot(nx, ny, nz);

    if (normalLength > 1e-8) {
      nx /= normalLength;
      ny /= normalLength;
      nz /= normalLength;
    } else {
      nx = 0;
      ny = 0;
      nz = 1;
    }

    let tx = tangentSums[normalOffset];
    let ty = tangentSums[normalOffset + 1];
    let tz = tangentSums[normalOffset + 2];
    const tangentDotNormal = tx * nx + ty * ny + tz * nz;

    tx -= nx * tangentDotNormal;
    ty -= ny * tangentDotNormal;
    tz -= nz * tangentDotNormal;

    let tangentLength = Math.hypot(tx, ty, tz);

    if (tangentLength < 1e-8) {
      // Choose an axis that is not parallel to the normal.
      if (Math.abs(nz) < 0.999) {
        tx = -ny;
        ty = nx;
        tz = 0;
      } else {
        tx = 0;
        ty = -nz;
        tz = ny;
      }

      tangentLength = Math.hypot(tx, ty, tz);
    }

    tx /= tangentLength;
    ty /= tangentLength;
    tz /= tangentLength;

    const bx = bitangentSums[normalOffset];
    const by = bitangentSums[normalOffset + 1];
    const bz = bitangentSums[normalOffset + 2];
    const crossX = ny * tz - nz * ty;
    const crossY = nz * tx - nx * tz;
    const crossZ = nx * ty - ny * tx;
    // Authored Warcraft TANG chunks use the opposite of the conventional
    // dP/dv bitangent. Match that convention so generated frames and stored
    // frames decode the same DirectX-style green normal channel.
    const handedness = crossX * bx + crossY * by + crossZ * bz < 0 ? 1 : -1;

    tangents[tangentOffset] = tx;
    tangents[tangentOffset + 1] = ty;
    tangents[tangentOffset + 2] = tz;
    tangents[tangentOffset + 3] = handedness;
  }

  return tangents;
}

/**
 * Resolve compact Reforged SKIN palette indices before uploading them. Models
 * with more than 255 bones need 16-bit global IDs; scaling 8-bit weights by
 * 257 preserves their exact normalized value when WebGL reads them as
 * normalized unsigned shorts (w * 257 / 65535 === w / 255).
 */
export function buildHdSkinData(
  geoset: MdlxGeoset,
  wideBones: boolean,
): Uint8Array | Uint16Array {
  const source = geoset.skin;
  const vertices = Math.floor(geoset.vertices.length / 3);
  const skin = wideBones ? new Uint16Array(vertices * 8) : new Uint8Array(vertices * 8);
  const palette = buildHdSkinBonePalette(geoset);
  const weightScale = wideBones ? 257 : 1;

  for (let vertex = 0; vertex < vertices; vertex++) {
    const offset = vertex * 8;

    for (let influence = 0; influence < 4; influence++) {
      skin[offset + influence] = resolveHdSkinBoneIndex(
        palette,
        source[offset + influence] || 0,
      );
      skin[offset + 4 + influence] = (source[offset + 4 + influence] || 0) * weightScale;
    }
  }

  return skin;
}

export default function setupGeosets(model: MdxModel, geosets: MdlxGeoset[]): void {
  if (geosets.length > 0) {
    const gl = model.viewer.gl;
    let positionBytes = 0;
    let normalBytes = 0;
    let uvBytes = 0;
    let tangentBytes = 0;
    let skinBytes = 0;
    let faceBytes = 0;
    const skinTypes: SkinningType[] = [];

    for (const geoset of geosets) {
      const vertices = geoset.vertices.length / 3;
      const material = model.materials[geoset.materialId];

      if (material && material.isHd && geoset.tangents.length !== vertices * 4) {
        geoset.tangents = generateTangents(geoset);
      }
    }

    for (let i = 0, l = geosets.length; i < l; i++) {
      const geoset = geosets[i];

      if (geoset.lod === 0 || geoset.lod === -1) {
        const vertices = geoset.vertices.length / 3;

        positionBytes += vertices * 12;
        normalBytes += vertices * 12;
        uvBytes += geoset.uvSets.length * vertices * 8;

        if (geoset.tangents.length) {
          tangentBytes += vertices * 16;
        }

        if (geoset.skin.length) {
          skinBytes += vertices * 8;

          skinTypes[i] = SkinningType.Skin;
        } else {
          let biggestGroup = 0;

          for (const group of geoset.matrixGroups) {
            if (group > biggestGroup) {
              biggestGroup = group;
            }
          }

          if (biggestGroup > 4) {
            skinBytes += vertices * 9;

            skinTypes[i] = SkinningType.ExtendedVertexGroups;
          } else {
            skinBytes += vertices * 5;

            skinTypes[i] = SkinningType.VertexGroups;
          }
        }

        faceBytes += geoset.faces.byteLength;
      }
    }

    let positionOffset = 0;
    let normalOffset = positionOffset + positionBytes;
    let uvOffset = normalOffset + normalBytes;
    let tangentOffset = uvOffset + uvBytes;
    let skinOffset = tangentOffset + tangentBytes;
    let faceOffset = 0;
    let SkinTypedArray: typeof Uint8Array | typeof Uint16Array = Uint8Array;
    let skinGlType = gl.UNSIGNED_BYTE;

    if (model.bones.length > 255) {
      skinBytes *= 2;
      SkinTypedArray = Uint16Array;
      skinGlType = gl.UNSIGNED_SHORT;
    }

    model.skinDataType = skinGlType;
    model.bytesPerSkinElement = SkinTypedArray.BYTES_PER_ELEMENT;

    model.arrayBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, model.arrayBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, skinOffset + skinBytes, gl.STATIC_DRAW);

    model.elementBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, model.elementBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, faceBytes, gl.STATIC_DRAW);

    for (let i = 0, l = geosets.length; i < l; i++) {
      const geoset = geosets[i];

      if (geoset.lod === 0 || geoset.lod === -1) {
        const positions = geoset.vertices;
        const normals = geoset.normals;
        const uvSets = geoset.uvSets;
        const tangents = geoset.tangents;
        const faces = geoset.faces;
        let skin;
        const vertices = geoset.vertices.length / 3;
        const skinType = skinTypes[i];

        if (skinType === SkinningType.Skin) {
          skin = buildHdSkinData(geoset, SkinTypedArray === Uint16Array);
        } else {
          const matrixIndices = geoset.matrixIndices;
          const vertexGroups = geoset.vertexGroups;
          const matrixGroups = [];
          let offset = 0;

          // Normally the shader supports up to 4 bones per vertex.
          // This is enough for almost every existing Warcraft 3 model.
          // That being said, there are a few models with geosets that need more, for example the Water Elemental.
          // These geosets use a different shader, which support up to 8 bones per vertex.
          let maxBones = 4;

          if (skinType === SkinningType.ExtendedVertexGroups) {
            maxBones = 8;
          }

          skin = new SkinTypedArray(vertices * (maxBones + 1));

          // Slice the matrix groups.
          for (const size of geoset.matrixGroups) {
            matrixGroups.push(matrixIndices.subarray(offset, offset + size));
            offset += size;
          }

          // Parse the skinning.
          for (let i = 0; i < vertices; i++) {
            const matrixGroup = matrixGroups[vertexGroups[i]];

            offset = i * (maxBones + 1);

            // Somehow in some bad models a vertex group index refers to an invalid matrix group.
            // Such models are still loaded by the game.
            if (matrixGroup) {
              const bones = Math.min(matrixGroup.length, maxBones);

              for (let j = 0; j < bones; j++) {
                skin[offset + j] = matrixGroup[j] + 1; // 1 is added to diffrentiate between matrix 0, and no matrix.
              }

              skin[offset + maxBones] = bones;
            }
          }
        }

        const vGeoset = new Geoset(model, model.geosets.length, positionOffset, normalOffset, uvOffset, tangentOffset, skinOffset, faceOffset, vertices, faces.length, geoset.faceTypeGroups[0]);
        model.geosets.push(vGeoset);

        const material = model.materials[geoset.materialId];
        const isHd = material.isHd;

        if (isHd) {
          model.batches.push(new Batch(model.batches.length, vGeoset, material, skinType, true));
        } else {
          for (const layer of material.layers) {
            model.batches.push(new Batch(model.batches.length, vGeoset, layer, skinType, false));
          }
        }

        // Positions.
        gl.bufferSubData(gl.ARRAY_BUFFER, positionOffset, positions);
        positionOffset += positions.byteLength;

        // Normals.
        gl.bufferSubData(gl.ARRAY_BUFFER, normalOffset, normals);
        normalOffset += normals.byteLength;

        // Texture coordinates.
        for (const uvSet of uvSets) {
          gl.bufferSubData(gl.ARRAY_BUFFER, uvOffset, uvSet);
          uvOffset += uvSet.byteLength;
        }

        // Tangents.
        if (tangents.length) {
          gl.bufferSubData(gl.ARRAY_BUFFER, tangentOffset, tangents);
          tangentOffset += tangents.byteLength;
        }

        // Skin.
        gl.bufferSubData(gl.ARRAY_BUFFER, skinOffset, skin);
        skinOffset += skin.byteLength;

        // Faces.
        gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, faceOffset, faces);
        faceOffset += faces.byteLength;
      }
    }
  }
}
