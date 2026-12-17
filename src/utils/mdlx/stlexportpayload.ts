import type MdlxModel from '../../parsers/mdlx/model';
import type MdlxGeoset from '../../parsers/mdlx/geoset';
import type MdxModel from '../../viewer/handlers/mdx/model';
import type MdxModelInstance from '../../viewer/handlers/mdx/modelinstance';
import type { DetailedPosedStlOptions } from './posedstl';

export interface StlExportBatchSnapshot {
  geosetIndex: number;
  isHd: boolean;
  layerIndex: number;
}

export interface StlExportPoseSnapshot {
  batches: StlExportBatchSnapshot[];
  boneCount: number;
  geosetColors: Float32Array[];
  layerAlphas: number[];
  worldMatrices: Float32Array | null;
  worldMatrix: Float32Array;
}

export interface StlExportPayload {
  detailed: boolean;
  geosets: MdlxGeoset[];
  header: string;
  options: DetailedPosedStlOptions | null;
  pose: StlExportPoseSnapshot;
}

/**
 * Capture the evaluated pose and render visibility without retaining the live
 * WebGL model graph. The returned data is structured-cloneable and can be sent
 * directly to a Web Worker.
 */
export function createStlExportPayload(
  parser: MdlxModel,
  instance: MdxModelInstance,
  options: DetailedPosedStlOptions | null,
  header: string,
): StlExportPayload {
  const model = <MdxModel>instance.model;

  return {
    detailed: options !== null,
    // Geosets are immutable parser data during export. postMessage performs
    // the actual structured clone before the worker starts processing them.
    geosets: parser.geosets,
    header,
    options,
    pose: {
      batches: model.batches.map((batch) => ({
        geosetIndex: batch.geoset.index,
        isHd: batch.isHd,
        layerIndex: batch.layer.index,
      })),
      boneCount: model.bones.length,
      geosetColors: instance.geosetColors.map((color) => new Float32Array(color)),
      layerAlphas: instance.layerAlphas.slice(),
      worldMatrices: instance.worldMatrices === null
        ? null
        : new Float32Array(instance.worldMatrices),
      worldMatrix: new Float32Array(instance.worldMatrix),
    },
  };
}
