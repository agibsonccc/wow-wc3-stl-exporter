import type MdlxModel from '../../parsers/mdlx/model';
import type MdxModelInstance from '../../viewer/handlers/mdx/modelinstance';
import {
  buildDetailedPosedStl,
  buildPosedStl,
  DetailedPosedStlSerializationOptions,
  DetailedPosedStlResult,
  PosedStlResult,
} from './posedstl';
import { StlExportPayload } from './stlexportpayload';
import {
  buildStlUvMask,
  decodeDdsCoverage,
  decodeDdsNormalRelief,
  decodeDdsSurfaceGuide,
  fuseStlSurfaceGuideSigned,
  StlScalarMap,
  StlSurfaceGuide,
} from './stldetail';

export interface StlDetailDecodePayload {
  buffer: ArrayBuffer;
  role: 'coverage' | 'normal-relief' | 'surface-guide';
  wrapMode: number;
}

export interface StlDetailFusePayload {
  coordId: number;
  coverage?: StlScalarMap;
  geosetIds: number[];
  geosets: StlExportPayload['geosets'];
  guide: StlSurfaceGuide;
  relief: StlScalarMap;
}

export function executeStlDetailDecode(
  payload: StlDetailDecodePayload,
): StlScalarMap | StlSurfaceGuide {
  if (payload.role === 'normal-relief') {
    return decodeDdsNormalRelief(payload.buffer, payload.wrapMode);
  }

  if (payload.role === 'surface-guide') {
    return decodeDdsSurfaceGuide(payload.buffer, payload.wrapMode);
  }

  return decodeDdsCoverage(payload.buffer, payload.wrapMode);
}

export function executeStlDetailFuse(payload: StlDetailFusePayload): StlScalarMap {
  const parser = <MdlxModel><unknown>{ geosets: payload.geosets };
  const uvMask = buildStlUvMask(
    parser,
    payload.geosetIds,
    payload.coordId,
    payload.relief.width,
    payload.relief.height,
  );

  return fuseStlSurfaceGuideSigned(
    payload.relief,
    payload.guide,
    uvMask,
    payload.coverage,
  );
}

/** Execute a structured-cloned STL request in a worker-compatible context. */
export function executeStlExportPayload(
  payload: StlExportPayload,
  serialization: DetailedPosedStlSerializationOptions = {},
): DetailedPosedStlResult | PosedStlResult {
  const parser = <MdlxModel><unknown>{ geosets: payload.geosets };
  const instance = <MdxModelInstance><unknown>{
    geosetColors: payload.pose.geosetColors,
    layerAlphas: payload.pose.layerAlphas,
    model: {
      batches: payload.pose.batches.map((batch) => ({
        geoset: { index: batch.geosetIndex },
        isHd: batch.isHd,
        layer: { index: batch.layerIndex },
      })),
      bones: new Array(payload.pose.boneCount),
    },
    worldMatrices: payload.pose.worldMatrices,
    worldMatrix: payload.pose.worldMatrix,
  };

  if (payload.detailed) {
    if (payload.options === null) {
      throw new Error('Detailed STL worker request is missing its options');
    }

    return buildDetailedPosedStl(parser, instance, payload.options, payload.header, serialization);
  }

  return buildPosedStl(parser, instance, payload.header);
}
