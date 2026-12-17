import MdlxGeoset from '../../parsers/mdlx/geoset';

/**
 * Build the HD skinning palette encoded by a geoset's legacy Groups/Matrices
 * fields. Reforged SKIN indices select one of these groups; the first matrix
 * in that group is the model-global bone object ID.
 *
 * Many older exporters wrote identity palettes, which made treating a SKIN
 * byte as a global bone ID appear to work. Keep a direct-index fallback for
 * models that omit or truncate the palette.
 */
export function buildHdSkinBonePalette(geoset: MdlxGeoset): Int32Array {
  const groups = geoset.matrixGroups;
  const indices = geoset.matrixIndices;
  const palette = new Int32Array(groups.length);
  let matrixOffset = 0;

  palette.fill(-1);

  for (let group = 0; group < groups.length; group++) {
    const groupSize = groups[group];

    if (groupSize > 0 && matrixOffset < indices.length) {
      palette[group] = indices[matrixOffset];
    }

    matrixOffset += groupSize;
  }

  return palette;
}

export function resolveHdSkinBoneIndex(palette: Int32Array, skinIndex: number): number {
  if (skinIndex >= 0 && skinIndex < palette.length && palette[skinIndex] >= 0) {
    return palette[skinIndex];
  }

  return skinIndex;
}
