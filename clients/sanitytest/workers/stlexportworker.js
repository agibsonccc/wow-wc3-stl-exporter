import {
  executeStlDetailDecode,
  executeStlDetailFuse,
  executeStlExportPayload,
} from '../../../src/utils/mdlx/stlexportexecute';
import { solidifyBinaryStl } from '../../../src/utils/mdlx/stlsolidify';

function transferableBuffers(result) {
  const buffers = new Set();

  for (const value of Object.values(result)) {
    if (value instanceof ArrayBuffer) {
      buffers.add(value);
    } else if (ArrayBuffer.isView(value)) {
      buffers.add(value.buffer);
    }
  }

  return [...buffers];
}

function shouldSolidify(request) {
  const options = request && request.type === 'build' && request.payload
    ? request.payload.options
    : null;

  return Boolean(options && (
    options.printMinimumThicknessMm > 0
    || options.printSheetThicknessMm > 0
    || options.printBroadSheetThicknessMm > 0
  ));
}

self.onmessage = async (event) => {
  const request = event.data;

  if (!request || !['build', 'decode-detail', 'fuse-detail'].includes(request.type)) {
    return;
  }

  const stage = request.type === 'build'
    ? 'geometry'
    : (request.type === 'decode-detail' ? 'detail map' : 'surface guide');

  self.postMessage({ id: request.id, type: 'progress', stage });

  try {
    let result;

    if (request.type === 'build') {
      const solidUnion = shouldSolidify(request);

      result = executeStlExportPayload(request.payload, solidUnion ? {
        includeComponentIds: true,
        unscaled: true,
      } : {});

      if (solidUnion) {
        self.postMessage({ id: request.id, type: 'progress', stage: 'solid union' });

        const repairTargets = [
          request.payload.options.printMinimumThicknessMm,
          request.payload.options.printSheetThicknessMm,
          request.payload.options.printBroadSheetThicknessMm,
        ].filter((value) => Number.isFinite(value) && value > 0);
        const minimumRepairThicknessMm = repairTargets.length > 0
          ? Math.min(...repairTargets)
          : 0;
        const solid = await solidifyBinaryStl(
          result.buffer,
          result.printScale,
          minimumRepairThicknessMm,
        );

        result.buffer = solid.buffer;
        result.triangleCount = solid.outputTriangleCount;
        result.solidUnionApplied = true;
        result.solidUnionAttachmentConnectors = solid.attachmentConnectorCount;
        result.solidUnionInputComponents = solid.inputComponentCount;
        result.solidUnionInputTriangles = solid.inputTriangleCount;
        result.solidUnionOutputTriangles = solid.outputTriangleCount;
        result.solidUnionRepairedComponents = solid.repairedComponentCount;
        result.solidUnionRepairedInputTriangles = solid.repairedInputTriangleCount;
        result.solidUnionVolumeMm3 = solid.volumeMm3;
      }
    } else if (request.type === 'decode-detail') {
      result = executeStlDetailDecode(request.payload);
    } else {
      result = executeStlDetailFuse(request.payload);
    }

    self.postMessage({ id: request.id, type: 'result', result }, transferableBuffers(result));
  } catch (error) {
    self.postMessage({
      id: request.id,
      type: 'error',
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : '',
    });
  }
};
