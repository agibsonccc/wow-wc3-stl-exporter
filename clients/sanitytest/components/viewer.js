import ModelViewer from '../../../src/viewer/viewer';
import mdxHandler from '../../../src/viewer/handlers/mdx/handler';
import blpHandler from '../../../src/viewer/handlers/blp/handler';
import ddsHandler from '../../../src/viewer/handlers/dds/handler';
import tgaHandler from '../../../src/viewer/handlers/tga/handler';
import Component from "../../shared/component";
import { createElement } from "../../shared/domutils";
import localOrHive, { localOrHiveFallback } from "../../shared/localorhive";
import { setupCamera } from "../../shared/camera";
import ViewerControls from "./viewercontrols";
import createPrimitive from '../../../src/utils/mdlx/primitives/createprimitive';
import { createUnitRectangle, createUnitCube, createUnitSphere } from '../../../src/utils/mdlx/primitives/primitives';
import { filename } from '../../../src/common/path';
import { createStlExportPayload } from '../../../src/utils/mdlx/stlexportpayload';
import StlExportQueue from '../../../src/utils/mdlx/stlexportqueue';
import { analyzeStlDetailAssets } from '../../../src/utils/mdlx/stldetail';
import Model from '../../../src/viewer/model';
import Texture from '../../../src/viewer/texture';
import MdxModel from '../../../src/viewer/handlers/mdx/model';
import { Shape } from '../../../src/parsers/mdlx/collisionshape';

const STL_EXPORT_WORKER_URL = '/dist/clients/sanitytest-stl-worker.min.js?v=solid-bodies-38';

class StlWorkerClient {
  constructor() {
    this.nextId = 0;
    this.pending = new Map();
    this.worker = null;
  }

  ensureWorker() {
    if (this.worker) {
      return this.worker;
    }

    const worker = new Worker(STL_EXPORT_WORKER_URL);

    worker.onmessage = (event) => {
      const message = event.data;
      const request = message && this.pending.get(message.id);

      if (!request) {
        return;
      }

      if (message.type === 'progress') {
        request.onProgress(message.stage);
      } else if (message.type === 'result') {
        this.pending.delete(message.id);
        request.resolve(message.result);
        this.releaseWorkerIfIdle();
      } else if (message.type === 'error') {
        const error = new Error(message.error || 'STL export worker failed');

        if (message.stack) {
          error.stack = message.stack;
        }

        this.pending.delete(message.id);
        request.reject(error);
        this.releaseWorkerIfIdle();
      }
    };
    worker.onmessageerror = () => {
      this.failWorker(new Error('The STL export worker returned an unreadable result'));
    };
    worker.onerror = (event) => {
      this.failWorker(new Error(event.message || 'The STL export worker crashed'));
    };
    this.worker = worker;
    return worker;
  }

  releaseWorkerIfIdle() {
    if (this.worker && this.pending.size === 0) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  failWorker(error) {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }

    for (const request of this.pending.values()) {
      request.reject(error);
    }

    this.pending.clear();
  }

  cancel(error = new Error('STL export cancelled')) {
    this.failWorker(error);
  }

  run(type, payload, transfer = [], onProgress = () => {}) {
    return new Promise((resolve, reject) => {
      let worker;

      try {
        worker = this.ensureWorker();
      } catch (error) {
        reject(error);
        return;
      }

      const id = ++this.nextId;

      this.pending.set(id, { onProgress, reject, resolve });

      try {
        worker.postMessage({ id, payload, type }, transfer);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}

function safeFilenamePart(value, fallback) {
  const safe = value.trim().replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '');

  return safe || fallback;
}

function requestBlobDownload(url, name) {
  const link = document.createElement('a');

  link.href = url;
  link.download = name;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function basenameForDisplay(path) {
  return path.replace(/\\/g, '/').split('/').pop() || path || '(replaceable texture)';
}

function formatGeosets(geosetIds) {
  return geosetIds.map((geosetId) => `G${geosetId}`).join(', ');
}

function formatByteSize(bytes) {
  if (bytes >= 1000000) {
    return `${(bytes / 1000000).toFixed(1)} MB`;
  }

  return `${(bytes / 1000).toFixed(1)} kB`;
}

function smoothingLabel(passes) {
  if (passes === 1) {
    return 'light smooth ×1';
  }

  if (passes === 2) {
    return 'resin smooth ×2';
  }

  return passes > 0 ? `strong smooth ×${passes}` : 'exact relief';
}

function baseSmoothingLabel(passes) {
  if (passes === 1) {
    return 'light shape ×4';
  }

  if (passes === 2) {
    return 'character shape ×16';
  }

  return passes > 0 ? `resin shape ×${Math.pow(4, passes)}` : 'authored shape';
}

function formattedMillimetres(value) {
  return value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function printPrepLabel(
  minimumThicknessMm,
  sheetThicknessMm = minimumThicknessMm,
  broadSheetThicknessMm = sheetThicknessMm,
) {
  if (minimumThicknessMm > 0 && minimumThicknessMm === sheetThicknessMm
    && broadSheetThicknessMm > 0 && broadSheetThicknessMm !== sheetThicknessMm) {
    return `feature target ${formattedMillimetres(minimumThicknessMm)} mm · broad cloth ${formattedMillimetres(broadSheetThicknessMm)} mm`;
  }

  if (minimumThicknessMm > 0 && sheetThicknessMm > 0
    && (minimumThicknessMm !== sheetThicknessMm || sheetThicknessMm !== broadSheetThicknessMm)) {
    return `wall ${formattedMillimetres(minimumThicknessMm)} mm · sheet ${formattedMillimetres(sheetThicknessMm)} mm · broad cloth ${formattedMillimetres(broadSheetThicknessMm)} mm`;
  }

  const target = Math.max(minimumThicknessMm, sheetThicknessMm, broadSheetThicknessMm);

  return target > 0
    ? `feature target ${formattedMillimetres(target)} mm`
    : 'print prep off';
}

function thicknessToken(value) {
  return formattedMillimetres(value).replace('.', 'p');
}

function printPrepSuffix(
  minimumThicknessMm,
  sheetThicknessMm = minimumThicknessMm,
  broadSheetThicknessMm = sheetThicknessMm,
) {
  if (!(minimumThicknessMm > 0) && !(sheetThicknessMm > 0) && !(broadSheetThicknessMm > 0)) {
    return '';
  }

  if (minimumThicknessMm > 0 && minimumThicknessMm === sheetThicknessMm
    && broadSheetThicknessMm > 0 && broadSheetThicknessMm !== sheetThicknessMm) {
    return `_target${thicknessToken(minimumThicknessMm)}mm_cloth${thicknessToken(broadSheetThicknessMm)}mm`;
  }

  if (minimumThicknessMm > 0 && sheetThicknessMm > 0 && minimumThicknessMm !== sheetThicknessMm) {
    return `_wall${thicknessToken(minimumThicknessMm)}mm_sheet${thicknessToken(sheetThicknessMm)}mm_cloth${thicknessToken(broadSheetThicknessMm)}mm`;
  }

  return `_target${thicknessToken(Math.max(minimumThicknessMm, sheetThicknessMm, broadSheetThicknessMm))}mm`;
}

function printHeightLabel(finalHeightMm) {
  return finalHeightMm > 0
    ? `finished height ${formattedMillimetres(finalHeightMm)} mm`
    : 'source-unit height';
}

function printHeightSuffix(finalHeightMm) {
  if (!(finalHeightMm > 0)) {
    return '';
  }

  const token = formattedMillimetres(finalHeightMm).replace('.', 'p');

  return `_height${token}mm`;
}

function printPrepRefinementBudget(maximumTriangles, enabled) {
  return enabled ? Math.max(1, Math.floor(maximumTriangles / 3)) : maximumTriangles;
}

function configuredStlExportPayload(snapshot, options, header) {
  return {
    ...snapshot,
    detailed: options !== null,
    header,
    options,
  };
}

function stlQueueSettingsLabel(options) {
  const parts = [
    options.detailed ? `Detailed · relief ${options.reliefPercent.toFixed(2)}%` : 'Original mesh',
    baseSmoothingLabel(options.baseSubdivisionPasses),
    `≤${options.maximumTriangles.toLocaleString()} triangles`,
    options.printFinalHeightMm > 0
      ? `${formattedMillimetres(options.printFinalHeightMm)} mm tall`
      : 'source-unit size',
  ];

  if (options.printMinimumThicknessMm > 0 || options.printSheetThicknessMm > 0
    || options.printBroadSheetThicknessMm > 0) {
    parts.push(printPrepLabel(
      options.printMinimumThicknessMm,
      options.printSheetThicknessMm,
      options.printBroadSheetThicknessMm,
    ));
  } else {
    parts.push('print prep off');
  }

  return parts.join(' · ');
}

function plannedBaseSubdivision(baseTriangleCount, requestedPasses, maximumTriangles) {
  requestedPasses = Math.max(0, Math.min(3, Math.floor(requestedPasses)));
  maximumTriangles = Math.max(0, Math.floor(maximumTriangles));
  let passes = 0;
  let triangles = baseTriangleCount;

  while (passes < requestedPasses && triangles * 4 <= maximumTriangles) {
    triangles *= 4;
    passes += 1;
  }

  return { limited: passes < requestedPasses, passes, triangles };
}

async function sourceArrayBuffer(source) {
  if (source instanceof ArrayBuffer) {
    return source;
  }

  if (ArrayBuffer.isView(source)) {
    return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
  }

  if (source instanceof Blob) {
    return source.arrayBuffer();
  }

  if (typeof source === 'string') {
    const response = await fetch(source);

    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}: ${source}`);
    }

    return response.arrayBuffer();
  }

  throw new Error('the texture resolver did not return bytes or a fetchable URL');
}

export default class Viewer extends Component {
  constructor(tester, options) {
    super({ ...options, className: 'viewer' });

    this.tester = tester;
    this.messages = [];
    this.stlDetailCache = new WeakMap();
    this.stlExporting = false;
    this.stlWorker = new StlWorkerClient();
    this.stlExportQueue = new StlExportQueue(
      (job) => this.runStlExportJob(job),
      () => this.updateStlQueueUi(),
      (job, error) => this.handleStlExportFailure(job, error),
    );

    this.canvas = createElement({ tagName: 'canvas', style: 'width:100%;height:100%', container: this.container });
    this.controls = new ViewerControls(this, { container: this.container });
    this.updateStlQueueUi();

    let viewer = new ModelViewer(this.canvas);
    let scene = viewer.addScene();

    this.viewer = viewer;
    this.scene = scene;

    this.visibleTest = null;

    this.teamColor = 0;

    scene.color.fill(0.2);

    this.orbitCamera = setupCamera(scene, {
      onManualChange: () => {
        this.setCamera(-1);
        this.controls.setCamera(-1);
      },
    });

    viewer.on('loadstart', (e) => {
      tester.logger.log(`[Viewer] Loading ${e.fetchUrl}`);
    });

    viewer.on('loadend', (e) => {
      tester.logger.log(`[Viewer] Loaded ${e.fetchUrl}`);
    });

    viewer.on('error', (e) => {
      if (e.fetchUrl) {
        tester.logger.error(`[Viewer] ${e.error}: ${e.fetchUrl}`);
      } else {
        tester.logger.error(`[Viewer] ${e.error}: ${e.reason}`);
      }
    });

    viewer.addHandler(mdxHandler, localOrHive, true);
    viewer.addHandler(blpHandler);
    viewer.addHandler(ddsHandler);
    viewer.addHandler(tgaHandler);

    this.textureModel = null;
    this.boxModel = null;
    this.sphereModel = null;

    createPrimitive(viewer, createUnitRectangle(), { twoSided: true })
      .then((model) => {
        this.textureModel = model;
      });

    createPrimitive(viewer, createUnitCube(), { lines: true })
      .then((model) => {
        this.boxModel = model;
      });

    createPrimitive(viewer, createUnitSphere(12, 12), { lines: true })
      .then((model) => {
        this.sphereModel = model;
      });

    let lastTime = performance.now();

    let step = () => {
      requestAnimationFrame(step);

      let now = performance.now();
      let dt = now - lastTime;

      lastTime = now;

      if (this.controls.animationToggle.clicked) {
        viewer.updateAndRender(0);
      } else {
        viewer.updateAndRender(dt);
      }

      if (this.visibleTest) {
        let instance = this.visibleTest.instance;

        if (instance.sequenceEnded && !this.controls.animationToggle.clicked) {
          let sequence = instance.sequence;

          if (!this.controls.cycleToggle.clicked) {
            sequence += 1;

            if (sequence === instance.model.sequences.length) {
              sequence = 0;
            }

            this.setSequence(sequence);
          }
        }

        this.controls.frame(instance.frame);
      }
    };

    step();
  }

  async load(test) {
    const modelOrTexture = await this.viewer.load(test.parser, (src, params) => {
      if (src === test.parser) {
        return src;
      }

      // Used for map and API tests.
      if (test.pathSolver) {
        return test.pathSolver(src, params);
      }

      return localOrHiveFallback(src, params);
    });

    if (!modelOrTexture) {
      return;
    }

    let instance;

    if (modelOrTexture instanceof MdxModel) {
      instance = modelOrTexture.addInstance();
      instance.setTeamColor(this.teamColor);

      let boundingBox = this.boxModel.addInstance();
      boundingBox.hide();
      boundingBox.setScene(this.scene);
      boundingBox.setParent(instance);

      let boundingSphere = this.sphereModel.addInstance();
      boundingSphere.hide();
      boundingSphere.setScene(this.scene);
      boundingSphere.setParent(instance);

      test.boundingBox = boundingBox;
      test.boundingSphere = boundingSphere;

      // let cameraPromises = [];

      // for (let camera of modelOrTexture.cameras) {
      //   console.log(camera)
      //   cameraPromises.push(ModelViewer.default.utils.mdlx.createPrimitive(this.viewer, ModelViewer.default.utils.mdlx.primitives.createFrustum(camera.fieldOfView, this.canvas.width / this.canvas.height, camera.nearClippingPlane, camera.farClippingPlane), { lines: true }));
      // }

      // Promise.all(cameraPromises)
      //   .then((cameraModels) => {
      //     for (let i = 0, l = cameraModels.length; i < l; i++) {
      //       let model = cameraModels[i];
      //       let instance = model.addInstance();

      //       //instance.hide();
      //       instance.setScene(this.scene);

      //       instance.setLocation(modelOrTexture.cameras[i].position);
      //       instance.face(modelOrTexture.cameras[i].targetPosition, [0, 0, 1]);

      //       test.cameras.push(instance);
      //     }
      //   });

      for (let shape of modelOrTexture.collisionShapes) {
        if (shape.type === 0) {
          const shapeInstance = this.boxModel.addInstance();
          const [min, max] = shape.vertices;

          let x = (max[0] + min[0]) / 2;
          let y = (max[1] + min[1]) / 2;
          let z = (max[2] + min[2]) / 2;
          let w = (max[0] - min[0]) / 2;
          let d = (max[1] - min[1]) / 2;
          let h = (max[2] - min[2]) / 2;

          shapeInstance.hide();
          shapeInstance.setLocation([x, y, z]);
          shapeInstance.setScale([w, d, h]);
          shapeInstance.dontInheritScaling = false;
          shapeInstance.setParent(instance.nodes[shape.index]);
          shapeInstance.setScene(this.scene);

          test.collisions.push(shapeInstance);
        } else if (shape.type === 2) {
          const shapeInstance = this.sphereModel.addInstance();

          shapeInstance.hide();
          shapeInstance.setParent(instance.nodes[shape.index]);
          shapeInstance.uniformScale(shape.boundsRadius);
          shapeInstance.setScene(this.scene);

          test.collisions.push(shapeInstance);
        } else {
          console.log('COLLISION SHAPE NOT SUPPOTED', shape)
        }
      }
    } else {
      instance = this.textureModel.addInstance();

      instance.scale([modelOrTexture.width, modelOrTexture.height, 1]);
      instance.setTexture(0, modelOrTexture);
    }

    instance.hide();
    instance.setSequenceLoopMode(2);
    instance.setScene(this.scene);

    test.resource = modelOrTexture;
    test.instance = instance;

    this.tryToInjectCustomTextures(test);

    if (test === this.tester.visibleTest) {
      this.render(test);
    }
  }

  render(test) {
    if (test.instance) {
      if (this.visibleTest) {
        this.visibleTest.instance.hide();

        if (this.visibleTest.boundingBox) {
          this.visibleTest.boundingBox.hide();
          this.visibleTest.boundingSphere.hide();
        }

        // for (let camera of this.visibleTest.cameras) {
        //   camera.hide();
        // }

        for (const collision of this.visibleTest.collisions) {
          collision.hide();
        }
      }

      this.visibleTest = test;

      if (test.instance.model.sequences.length) {
        this.controls.updateInstance(test.instance);

        this.viewer.clearEmittedObjects();

        if (test.instance.sequence === -1) {
          this.setSequence(0);
        } else {
          this.setSequence(test.instance.sequence)
        }

        this.controls.show();
      } else {
        this.controls.hide();
      }

      test.instance.show();

      this.updateExtents();

      // for (let camera of test.cameras) {
      //   camera.show();
      // }

      if (this.controls.collisionsToggle.clicked) {
        for (const collision of test.collisions) {
          collision.show();
        }
      }
    }
  }

  updateExtents() {
    if (this.visibleTest && this.visibleTest.boundingBox) {
      let mode = this.controls.extentElement.selectedIndex;

      if (mode === 0 || mode === 2) {
        this.visibleTest.boundingBox.hide();
      } else {
        this.visibleTest.boundingBox.show();
      }

      if (mode === 0 || mode === 1) {
        this.visibleTest.boundingSphere.hide();
      } else {
        this.visibleTest.boundingSphere.show();
      }
    }
  }

  showCollisions(show) {
    if (this.visibleTest) {
      for (const collision of this.visibleTest.collisions) {
        if (show) {
          collision.show();
        } else {
          collision.hide();
        }
      }
    }
  }

  setSequence(index) {
    this.visibleTest.instance.setSequence(index);

    if (this.visibleTest.boundingBox) {
      let extent;

      if (index === -1) {
        extent = this.visibleTest.parser.extent;
      } else {
        extent = this.visibleTest.parser.sequences[index].extent;

        let { max, min } = extent;

        // If this sequence has no extent, use the model extent instead.
        if (max[0] === 0 && max[1] === 0 && max[2] === 0 && min[0] === 0 && min[1] === 0 && min[2] === 0) {
          extent = this.visibleTest.parser.extent;
        }
      }

      let { max, min } = extent;
      let x = (max[0] + min[0]) / 2;
      let y = (max[1] + min[1]) / 2;
      let z = (max[2] + min[2]) / 2;
      let w = (max[0] - min[0]) / 2;
      let d = (max[1] - min[1]) / 2;
      let h = (max[2] - min[2]) / 2;

      this.visibleTest.boundingBox.setLocation([x, y, z]);
      this.visibleTest.boundingBox.setScale([w, d, h]);

      this.visibleTest.boundingSphere.setLocation([x, y, z]);
      this.visibleTest.boundingSphere.setUniformScale(extent.boundsRadius);
    }

    this.controls.setSequence(index);
  }

  setFrame(frame) {
    if (this.visibleTest && this.visibleTest.resource instanceof MdxModel) {
      const instance = this.visibleTest.instance;
      const sequence = instance.model.sequences[instance.sequence];

      if (sequence) {
        const start = sequence.interval[0];
        const end = Math.max(start, sequence.interval[1] - 1);

        instance.frame = Math.min(Math.max(Math.round(frame), start), end);
        instance.forced = true;
        instance.updateAnimations(0);
        this.controls.frame(instance.frame);
      }
    }
  }

  stlCache(test) {
    let cache = this.stlDetailCache.get(test);

    if (!cache) {
      cache = { assets: new Map(), statuses: new Map() };
      this.stlDetailCache.set(test, cache);
    }

    return cache;
  }

  updateStlAssetOverview() {
    if (!this.controls) {
      return;
    }

    const test = this.visibleTest;

    if (!test || !(test.resource instanceof MdxModel)) {
      this.controls.setAssetOverview('Assets · select a model', 'Select an MDX/MDL model to inspect its STL geometry inputs.');
      this.controls.setStlOutputEstimate('Select a model');
      return;
    }

    const manifest = analyzeStlDetailAssets(test.parser);
    const options = this.controls.getStlOptions();
    const detailedGeosets = new Set();
    const cache = this.stlCache(test);

    for (const material of manifest.materials) {
      if (material.normalTextureId !== -1) {
        for (const geosetId of material.geosetIds) {
          detailedGeosets.add(geosetId);
        }
      }
    }

    const basePlan = plannedBaseSubdivision(
      manifest.baseTriangleCount,
      options.baseSubdivisionPasses,
      options.maximumTriangles,
    );
    const printPrepEnabled = options.printMinimumThicknessMm > 0
      || options.printSheetThicknessMm > 0 || options.printBroadSheetThicknessMm > 0;
    const hasCutoutMasks = manifest.textures.some((asset) => asset.role === 'coverage');
    const refinementBudget = printPrepRefinementBudget(options.maximumTriangles, printPrepEnabled);
    const prePrepTriangles = options.detailed || hasCutoutMasks
      ? Math.max(basePlan.triangles, refinementBudget)
      : basePlan.triangles;
    const estimatedTriangles = printPrepEnabled
      ? Math.max(prePrepTriangles, Math.min(options.maximumTriangles, prePrepTriangles * 8))
      : prePrepTriangles;
    const estimatedBytes = 84 + estimatedTriangles * 50;

    this.controls.setStlOutputEstimate(
      `${options.detailed || hasCutoutMasks || printPrepEnabled ? '≤' : ''}${estimatedTriangles.toLocaleString()} triangles · ${options.detailed || hasCutoutMasks || printPrepEnabled ? '≤' : ''}${formatByteSize(estimatedBytes)}`
        + `${basePlan.passes > 0 ? ` · ${baseSmoothingLabel(basePlan.passes)}` : ''}`
        + `${basePlan.limited ? ' · base cap limited' : ''}`
        + `${options.detailed && options.smoothingPasses > 0 ? ` · ${smoothingLabel(options.smoothingPasses)}` : ''}`
        + `${options.printFinalHeightMm > 0 ? ` · ${printHeightLabel(options.printFinalHeightMm)}` : ' · source-unit size'}`
        + `${printPrepEnabled ? ` · ${printPrepLabel(options.printMinimumThicknessMm, options.printSheetThicknessMm, options.printBroadSheetThicknessMm)} · repair report on export` : ''}`
    );

    const lines = [
      'BASE MODEL + POSE',
      `  ${manifest.geosetCount} visible-capable LOD0 parts · ${manifest.baseTriangleCount.toLocaleString()} source triangles`,
      '  Current skeleton/animation pose is baked into the exported vertices.',
      '',
      'RELIEF MAPS BAKED AS MESH',
    ];

    const reliefAssets = manifest.textures.filter((asset) => asset.role === 'normal-relief');
    const surfaceGuideAssets = manifest.textures.filter((asset) => asset.role === 'surface-guide');
    const coverageAssets = manifest.textures.filter((asset) => asset.role === 'coverage');

    if (reliefAssets.length > 0) {
      for (const asset of reliefAssets) {
        const status = cache.statuses.get(`${asset.role}:${asset.textureId}`);
        const suffix = ` · ${status || 'loads on detailed export'}`;

        lines.push(`  ${basenameForDisplay(asset.path)} → ${formatGeosets(asset.geosetIds)}${suffix}`);
      }
    } else {
      lines.push('  None: no authored normal-map slots; those parts remain base mesh.');
    }

    lines.push('', 'NORMAL-CONFIRMED SURFACE EDGES');

    for (const asset of surfaceGuideAssets) {
      const status = cache.statuses.get(`${asset.role}:${asset.textureId}`);
      const suffix = ` · ${status || 'loads on detailed export'}`;

      lines.push(`  ${basenameForDisplay(asset.path)} RGB guide → ${formatGeosets(asset.geosetIds)}${suffix}`);
    }

    if (surfaceGuideAssets.length === 0) {
      lines.push('  None: no matching diffuse + normal UV inputs.');
    } else {
      lines.push('  Diffuse RGB locates edges only; a matching normal boundary must confirm them.');
    }

    lines.push('', 'CUTOUT MASKS THAT CHANGE THE SURFACE');

    for (const asset of coverageAssets) {
      const status = cache.statuses.get(`${asset.role}:${asset.textureId}`);
      const suffix = ` · ${status || 'loads on STL export'}`;

      lines.push(`  ${basenameForDisplay(asset.path)} alpha → ${formatGeosets(asset.geosetIds)}${suffix}`);
    }

    if (coverageAssets.length === 0) {
      lines.push('  None: no alpha-tested diffuse masks affect the surface.');
    }

    lines.push('', 'SEPARATE SOURCES TO REVIEW');

    if (manifest.attachmentModels.length > 0) {
      lines.push(`  Attachment models (${manifest.attachmentModels.length}; listed, not merged):`);

      for (const path of manifest.attachmentModels) {
        lines.push(`    ${path}`);
      }
    } else {
      lines.push('  Attachment models: none');
    }

    lines.push(`  Particle emitters: ${manifest.particleEmitterCount} (animated effects; not solid mesh)`);
    lines.push(`  Ribbon emitters: ${manifest.ribbonEmitterCount} (animated effects; not solid mesh)`);
    lines.push(`  Collision shapes: ${manifest.collisionShapeCount} (gameplay volumes; not merged)`);
    lines.push('', 'NOT GEOMETRY');
    lines.push('  ORM, emissive, team color, and reflections do not define STL geometry.');
    lines.push('', 'DETAILED MODE COMBINES');
    lines.push('  Posed base triangles + signed normal relief + normal-confirmed local reinforcement + alpha coverage.');
    lines.push(printPrepEnabled
      ? '  Alpha masks are contour-clipped with shared boundary vertices before shelling, preserving fur silhouettes without fractured cloth.'
      : '  Original mesh also applies alpha coverage because transparent texels are not part of the rendered surface.');
    lines.push('', 'PRINT POST-PROCESS');
    lines.push(basePlan.passes > 0
      ? `  ${baseSmoothingLabel(basePlan.passes)} interpolates rounded source surfaces; boundaries, divergent authored seams, and extreme ≥75° creases stay fixed.`
      : '  Base subdivision off: original source facets and silhouettes are unchanged.');
    if (basePlan.passes === 3) {
      lines.push('  A bounded 0.01 mm curvature polish may refine residual smooth facets; a round is rolled back if its high-angle tail gets worse.');
      lines.push('  Broad organic patches may receive a bounded ≤0.15 mm normal relaxation; silhouettes, seams, hard edges, attachments, and bounds stay fixed.');
      lines.push('  Qualifying smooth open parts may receive one conforming x4 fairness round plus a four-step (two-cycle) ≤0.025 mm normal relaxation; rims, hard features, alpha cuts, and axis-aligned bounds extrema stay pinned.');
    }
    if (options.detailed) {
      lines.push(options.smoothingPasses > 0
        ? `  ${smoothingLabel(options.smoothingPasses)} on generated relief; source silhouettes, hard seams, and cut boundaries stay pinned.`
        : '  Relief smoothing off: sampled relief is exported exactly.');
    } else {
      lines.push('  Relief smoothing does not apply to Original mesh exports.');
    }
    lines.push(printPrepEnabled
      ? `  ${printPrepLabel(options.printMinimumThicknessMm, options.printSheetThicknessMm, options.printBroadSheetThicknessMm)} closes orientable open volumes with boundary caps, thickens zero-volume sheets with paired faces and a stitched rim, then ray-checks locally thin closed walls. Only large sheet-like panels with substantial open boundaries receive the broad-cloth margin.`
      : '  Resin print reinforcement off: no minimum printable thickness is applied.');
    lines.push(options.printFinalHeightMm > 0
      ? `  Geometry is normalized to ${formattedMillimetres(options.printFinalHeightMm)} mm tall so the wall target remains a physical millimetre measurement.`
      : '  Source coordinates are retained and interpreted as millimetres by the slicer.');
    if (printPrepEnabled) {
      lines.push('  Scaling the STL after import also scales its wall adjustments; choose the intended finished height here when possible.');
      lines.push('  Unambiguous branched sheet attachments are separated before repair; unresolved non-orientable or nonmanifold regions are retained and reported.');
    }
    lines.push('  STL embeds the resulting triangles only; it does not embed texture files.');

    this.controls.setAssetOverview(
      `Assets · ${detailedGeosets.size}/${manifest.geosetCount} parts have relief`,
      lines.join('\n')
    );
  }

  async resolveStlDetailAsset(test, asset) {
    const cache = this.stlCache(test);
    const key = `${asset.role}:${asset.textureId}`;
    let promise = cache.assets.get(key);

    if (!promise) {
      promise = (async () => {
        const texture = test.parser.textures[asset.textureId];
        const pathSolver = test.resource.pathSolver;
        const source = pathSolver
          ? await pathSolver(texture.path, test.resource.solverParams)
          : await localOrHiveFallback(texture.path, test.resource.solverParams);
        const buffer = await sourceArrayBuffer(source);
        const bytes = new Uint8Array(buffer);

        if (bytes.length < 4 || bytes[0] !== 0x44 || bytes[1] !== 0x44 || bytes[2] !== 0x53 || bytes[3] !== 0x20) {
          throw new Error(`${basenameForDisplay(texture.path)} resolved to a non-DDS texture`);
        }

        cache.statuses.set(key, 'decoding in background');
        this.updateStlAssetOverview();

        return this.stlWorker.run('decode-detail', {
          buffer,
          role: asset.role,
          wrapMode: texture.wrapMode,
        }, [buffer]);
      })();
      cache.assets.set(key, promise);
    }

    try {
      const map = await promise;

      const decodedSize = map.width === map.sourceWidth && map.height === map.sourceHeight
        ? `${map.width}×${map.height}`
        : `${map.sourceWidth}×${map.sourceHeight} source → ${map.width}×${map.height}`;

      cache.statuses.set(key, `${decodedSize} ready`);
      return map;
    } catch (error) {
      cache.assets.delete(key);
      cache.statuses.set(key, `unavailable: ${error instanceof Error ? error.message : error}`);
      throw error;
    } finally {
      this.updateStlAssetOverview();
    }
  }

  async loadStlCoverageDetails(test) {
    const manifest = analyzeStlDetailAssets(test.parser);
    const coverageAssets = manifest.textures.filter((asset) => asset.role === 'coverage');
    const materialDetails = new Map();
    const warnings = [];
    let completed = 0;
    let coverageEdgePixels = 0;
    let cutoutMaterialCount = 0;

    for (const material of manifest.materials) {
      materialDetails.set(material.materialId, { coordId: material.diffuseCoordId });
    }

    this.setStlExportStatus(`Reading cutout masks 0/${coverageAssets.length}`);

    await Promise.all(coverageAssets.map(async (asset) => {
      try {
        const map = await this.resolveStlDetailAsset(test, asset);

        // Blizzard marks many HD materials Transparent even when their
        // diffuse alpha is entirely opaque. Do not make those maps geometry
        // inputs; only masks that actually remove visible pixels belong here.
        if (map.coverageMinimum < 0.75) {
          coverageEdgePixels += map.coverageEdgePixels || 0;

          for (const materialId of asset.materialIds) {
            const detail = materialDetails.get(materialId);

            if (!detail.coverage) cutoutMaterialCount += 1;
            detail.coverage = map;
          }
        }
      } catch (error) {
        warnings.push(`${basenameForDisplay(asset.path)}: ${error instanceof Error ? error.message : error}`);
      } finally {
        completed += 1;
        this.setStlExportStatus(`Reading cutout masks ${completed}/${coverageAssets.length}`);
      }
    }));

    return { coverageEdgePixels, cutoutMaterialCount, manifest, materialDetails, warnings };
  }

  async loadStlSurfaceDetails(test) {
    const manifest = analyzeStlDetailAssets(test.parser);
    const assets = manifest.textures;
    const materialDetails = new Map();
    const warnings = [];
    let completed = 0;

    for (const material of manifest.materials) {
      materialDetails.set(material.materialId, { coordId: material.coordId });
    }

    this.setStlExportStatus(`Reading detail assets 0/${assets.length}`);

    await Promise.all(assets.map(async (asset) => {
      try {
        const map = await this.resolveStlDetailAsset(test, asset);

        for (const materialId of asset.materialIds) {
          const detail = materialDetails.get(materialId);

          if (asset.role === 'normal-relief') {
            detail.relief = map;
          } else if (asset.role === 'surface-guide') {
            detail.surfaceGuide = map;
          } else if (map.coverageMinimum < 0.75) {
            detail.coverage = map;
          }
        }
      } catch (error) {
        warnings.push(`${basenameForDisplay(asset.path)}: ${error instanceof Error ? error.message : error}`);
      } finally {
        completed += 1;
        this.setStlExportStatus(`Reading detail assets ${completed}/${assets.length}`);
      }
    }));

    const guidedMaterials = manifest.materials.filter((material) => {
      const detail = materialDetails.get(material.materialId);

      return detail.relief && detail.surfaceGuide;
    });
    let combinedGuides = 0;

    for (const material of guidedMaterials) {
      const detail = materialDetails.get(material.materialId);

      this.setStlExportStatus(
        `Combining surface guides ${combinedGuides}/${guidedMaterials.length} in background`,
      );
      detail.relief = await this.stlWorker.run('fuse-detail', {
        coordId: material.normalCoordId,
        coverage: detail.coverage,
        geosetIds: material.geosetIds,
        geosets: test.parser.geosets,
        guide: detail.surfaceGuide,
        relief: detail.relief,
      });
      combinedGuides += 1;

      const guideKey = `surface-guide:${material.diffuseTextureId}`;
      const edgeCount = detail.relief.guidedEdgePixels || 0;
      const orientation = detail.relief.normalYSign === -1 ? 'R/−G' : 'R/+G';
      const orientationSource = detail.relief.normalOrientationSource === 'surface-guide'
        ? 'guide-selected'
        : (detail.relief.normalOrientationSource === 'curl' ? 'curl-selected' : 'default');
      const previousStatus = (this.stlCache(test).statuses.get(guideKey) || 'ready')
        .replace(/ · (?:[\d,]+ confirmed edges|no qualifying edges)(?: · normals R\/[+−]G \([^)]+\))?$/, '');

      this.stlCache(test).statuses.set(
        guideKey,
        edgeCount > 0
          ? `${previousStatus} · ${edgeCount.toLocaleString()} confirmed edges · normals ${orientation} (${orientationSource})`
          : `${previousStatus} · no qualifying edges · normals ${orientation} (${orientationSource})`,
      );
    }

    this.updateStlAssetOverview();

    return { manifest, materialDetails, warnings };
  }

  async buildStlInBackground(payload, label) {
    this.setStlExportStatus(`${label} · starting background worker…`);
    await new Promise((resolve) => requestAnimationFrame(resolve));

    const startedAt = performance.now();
    let stage = 'copying frozen pose';
    const updateStatus = () => {
      const seconds = Math.max(0, Math.floor((performance.now() - startedAt) / 1000));

      this.setStlExportStatus(`${label} · ${stage} · ${seconds}s`);
    };
    const timer = window.setInterval(updateStatus, 500);

    updateStatus();

    try {
      return await this.stlWorker.run('build', payload, [], (nextStage) => {
        stage = nextStage === 'geometry' ? 'processing geometry in background' : String(nextStage);
        updateStatus();
      });
    } finally {
      window.clearInterval(timer);
    }
  }

  setStlExportStatus(message, error = false, warning = false) {
    this.controls.setExportStatus(message, error, warning);

    const activeJob = this.stlExportQueue.activeJob;

    if (activeJob) {
      this.stlExportQueue.setStatus(activeJob, message, warning || error);
    }
  }

  updateStlQueueUi() {
    this.stlExporting = Boolean(this.stlExportQueue.activeJob);

    if (this.controls) {
      this.controls.updateStlQueue(
        this.stlExportQueue.jobs,
        this.stlExportQueue.activeJob ? this.stlExportQueue.activeJob.id : null,
      );
    }
  }

  removeStlExportJob(id) {
    const job = this.stlExportQueue.jobs.find((entry) => entry.id === id);

    if (job && job.outputUrl) {
      URL.revokeObjectURL(job.outputUrl);
      job.outputUrl = '';
    }

    this.stlExportQueue.remove(id);
  }

  clearFinishedStlExportJobs() {
    for (const job of this.stlExportQueue.jobs) {
      if ((job.state === 'completed' || job.state === 'failed') && job.outputUrl) {
        URL.revokeObjectURL(job.outputUrl);
        job.outputUrl = '';
      }
    }

    this.stlExportQueue.clearFinished();
  }

  cancelStlExportJob(id) {
    const activeJob = this.stlExportQueue.activeJob;

    if (activeJob && this.stlExportQueue.requestCancel(id)) {
      this.stlWorker.cancel(new Error('Cancelled by user'));
    }
  }

  downloadStlExportJob(id) {
    const job = this.stlExportQueue.jobs.find((entry) => entry.id === id);

    if (job && job.outputUrl && job.outputName) {
      requestBlobDownload(job.outputUrl, job.outputName);
      this.stlExportQueue.setStatus(job, `Download requested · ${job.outputName}`, job.warning);
    }
  }

  handleStlExportFailure(job, error) {
    const message = `[STL] Export failed for queue #${job.id} ${job.label}: ${error.message}`;

    this.tester.logger.error(message);
    this.controls.setExportStatus(`Queue #${job.id} failed · ${error.message}`, true);
  }

  exportCurrentFrameAsStl() {
    const test = this.visibleTest;

    if (!test || !(test.resource instanceof MdxModel)) {
      const message = '[STL] Select an MDX/MDL model before exporting.';

      this.tester.logger.error(message);
      this.setStlExportStatus('No model', true);
      return;
    }

    // Freeze first so the pose represented by the filename, UI, and baked
    // vertices cannot advance between enqueue and later serialization.
    if (!this.controls.animationToggle.clicked) {
      this.controls.animationToggle.toggle();
    }

    const instance = test.instance;

    instance.updateAnimations(0);

    const frame = Math.floor(instance.frame);
    const modelName = safeFilenamePart(filename(test.shortName), 'warcraft_model');
    const sequence = instance.model.sequences[instance.sequence];
    const sequenceName = safeFilenamePart(sequence ? sequence.name : 'bind_pose', 'bind_pose');
    const stlOptions = this.controls.getStlOptions();
    const poseSnapshot = createStlExportPayload(
      test.parser,
      instance,
      null,
      `${modelName} ${sequenceName} frame ${frame}`,
    );
    const label = `${modelName} · ${sequenceName} · frame ${frame}`;
    const job = this.stlExportQueue.enqueue({
      frame,
      modelName,
      poseSnapshot,
      sequenceName,
      stlOptions: { ...stlOptions },
      test,
    }, label, stlQueueSettingsLabel(stlOptions));
    const waiting = this.stlExportQueue.jobs.filter((entry) => entry.state === 'queued').length;

    this.tester.logger.info(`[STL] Queued #${job.id}: ${label} (${job.settingsLabel}).`);
    if (!this.stlExportQueue.activeJob) {
      this.controls.setExportStatus(`Queued #${job.id} · ${waiting.toLocaleString()} waiting`);
    }
  }

  async runStlExportJob(queueJob) {
    const job = queueJob.payload;
    const throwIfCancelled = () => {
      if (queueJob.cancelRequested) {
        throw new Error('Cancelled by user');
      }
    };

    if (!job) {
      throw new Error('queued STL snapshot was released before processing');
    }

    throwIfCancelled();

    const { frame, modelName, poseSnapshot, sequenceName, stlOptions, test } = job;
    const printPrepEnabled = stlOptions.printMinimumThicknessMm > 0
      || stlOptions.printSheetThicknessMm > 0 || stlOptions.printBroadSheetThicknessMm > 0;
    const physicalScaleEnabled = stlOptions.printFinalHeightMm > 0;
    const refinementMaximumTriangles = printPrepRefinementBudget(
      stlOptions.maximumTriangles,
      printPrepEnabled,
    );

    this.setStlExportStatus(`Queue #${queueJob.id} · preparing ${queueJob.label}`);

    let result;
    let cutoutDetails = null;

    if (!stlOptions.detailed) {
      cutoutDetails = await this.loadStlCoverageDetails(test);
      throwIfCancelled();
    }

    if (stlOptions.detailed) {
        const details = await this.loadStlSurfaceDetails(test);
        throwIfCancelled();
        const extent = test.parser.extent;
        const modelSize = Math.max(
          extent.max[0] - extent.min[0],
          extent.max[1] - extent.min[1],
          extent.max[2] - extent.min[2],
        );
        // The UI depth is the full peak-to-trough range; reconstructed scalar
        // maps are normalized to -1..1, hence the 0.5 factor.
        const reliefDepth = modelSize * (stlOptions.reliefPercent / 100) * 0.5;

        const workerLabel = `${stlOptions.smoothingPasses > 0
          ? `Building relief + ${smoothingLabel(stlOptions.smoothingPasses)}`
          : 'Building relief'}${printPrepEnabled ? ' + resin prep' : ''}${physicalScaleEnabled ? ' + physical scale' : ''}`;
        const workerOptions = {
          baseSubdivisionPasses: stlOptions.baseSubdivisionPasses,
          invertRelief: stlOptions.invertRelief,
          materialDetails: details.materialDetails,
          maximumTriangles: stlOptions.maximumTriangles,
          printBroadSheetThicknessMm: stlOptions.printBroadSheetThicknessMm,
          printFinalHeightMm: stlOptions.printFinalHeightMm,
          printMinimumThicknessMm: stlOptions.printMinimumThicknessMm,
          printSheetThicknessMm: stlOptions.printSheetThicknessMm,
          refinementMaximumTriangles,
          reliefDepth,
          // PN/Hermite interpolation rounds low-poly organic surfaces while
          // fixed source vertices, boundaries, and hard creases constrain it.
          smoothFactor: stlOptions.baseSubdivisionPasses > 0 ? 1 : 0,
          smoothingPasses: stlOptions.smoothingPasses,
        };

        result = await this.buildStlInBackground(
          configuredStlExportPayload(
            poseSnapshot,
            workerOptions,
            `${modelName} ${sequenceName} frame ${frame} detailed relief`,
          ),
          workerLabel,
        );
        throwIfCancelled();

        if (details.warnings.length > 0) {
          this.tester.logger.info(`[STL] Detailed export used base-mesh fallback for: ${details.warnings.join('; ')}`);
        }
      } else if (stlOptions.baseSubdivisionPasses > 0 || printPrepEnabled || physicalScaleEnabled
        || cutoutDetails.cutoutMaterialCount > 0) {
        const stages = [];

        if (cutoutDetails.cutoutMaterialCount > 0) {
          stages.push('visible cutouts');
        }

        if (stlOptions.baseSubdivisionPasses > 0) {
          stages.push(baseSmoothingLabel(stlOptions.baseSubdivisionPasses));
        }

        if (printPrepEnabled) {
          stages.push(printPrepLabel(stlOptions.printMinimumThicknessMm, stlOptions.printSheetThicknessMm, stlOptions.printBroadSheetThicknessMm));
        }

        if (physicalScaleEnabled) {
          stages.push(printHeightLabel(stlOptions.printFinalHeightMm));
        }

        const workerOptions = {
          baseSubdivisionPasses: stlOptions.baseSubdivisionPasses,
          materialDetails: cutoutDetails.materialDetails,
          maximumTriangles: stlOptions.maximumTriangles,
          printBroadSheetThicknessMm: stlOptions.printBroadSheetThicknessMm,
          printFinalHeightMm: stlOptions.printFinalHeightMm,
          printMinimumThicknessMm: stlOptions.printMinimumThicknessMm,
          printSheetThicknessMm: stlOptions.printSheetThicknessMm,
          refinementMaximumTriangles,
          reliefDepth: 0,
          smoothFactor: stlOptions.baseSubdivisionPasses > 0 ? 1 : 0,
          smoothingPasses: 0,
        };

        result = await this.buildStlInBackground(
          configuredStlExportPayload(
            poseSnapshot,
            workerOptions,
            `${modelName} ${sequenceName} frame ${frame} visible resin-ready base`,
          ),
          `Building ${stages.join(' + ')}`,
        );
        throwIfCancelled();

        if (cutoutDetails.warnings.length > 0) {
          this.tester.logger.info(`[STL] Base export could not apply some cutout masks: ${cutoutDetails.warnings.join('; ')}`);
        }
      } else {
        result = await this.buildStlInBackground(
          configuredStlExportPayload(
            poseSnapshot,
            null,
            `${modelName} ${sequenceName} frame ${frame}`,
          ),
          'Preparing pose',
        );
        throwIfCancelled();
      }

      if (result.triangleCount === 0) {
        throw new Error('the current frame has no visible triangle geometry');
      }

      const actualBasePasses = result.baseSubdivisionPasses || 0;
      const baseSuffix = actualBasePasses > 0 ? `_base_smooth${actualBasePasses}` : '';
      const smoothingSuffix = stlOptions.detailed && result.smoothingPasses > 0
        ? `_smooth${result.smoothingPasses}`
        : '';
      const detailSuffix = stlOptions.detailed ? `_relief${smoothingSuffix}` : '';
      const cutoutSuffix = result.alphaCutTriangles > 0 ? '_cutout' : '';
      const printTargetMm = result.printMinimumThicknessMm || 0;
      const sheetTargetMm = result.printSheetThicknessMm || 0;
      const broadSheetTargetMm = result.printBroadSheetThicknessMm || 0;
      const prepSuffix = printPrepSuffix(printTargetMm, sheetTargetMm, broadSheetTargetMm);
      const heightTargetMm = stlOptions.printFinalHeightMm > 0 ? result.printFinalHeightMm : 0;
      const heightSuffix = printHeightSuffix(heightTargetMm);
      const exportName = `${modelName}_${sequenceName}_frame_${frame}${baseSuffix}${detailSuffix}${cutoutSuffix}${heightSuffix}${prepSuffix}.stl`;

      queueJob.outputName = exportName;

      let message = `[STL] Queue #${queueJob.id} prepared ${exportName} (${result.triangleCount.toLocaleString()} triangles`;

      if (actualBasePasses > 0) {
        message += `, ${baseSmoothingLabel(actualBasePasses)}`;
      }

      if (heightTargetMm > 0) {
        message += `, ${printHeightLabel(heightTargetMm)} (${result.printScale.toFixed(4)}× source)`;
      }

      if (result.baseSubdivisionLimited) {
        message += ', requested base smoothing limited by triangle cap';
      }

      if (result.adaptiveCurvatureAddedTriangles > 0) {
        message += `, ${result.adaptiveCurvatureRefinedEdges.toLocaleString()} residual curved edges polished`;
        message += ` with ${result.adaptiveCurvatureAddedTriangles.toLocaleString()} adaptive triangles`;
      } else if (result.adaptiveCurvatureCandidateEdges > 0 && result.adaptiveCurvatureLimited) {
        message += `, ${result.adaptiveCurvatureCandidateEdges.toLocaleString()} residual curvature candidates retained by the roughness guard`;
      }

      if (result.componentFairnessAddedTriangles > 0) {
        message += `, ${result.componentFairnessRefinedComponents.toLocaleString()} smooth open parts fairness-refined`;
        message += ` with ${result.componentFairnessAddedTriangles.toLocaleString()} conforming triangles`;
        message += ` and ${result.componentFairnessMovedVertices.toLocaleString()} safe interior vertices relaxed`;
        message += ` (maximum ${result.componentFairnessMaximumDisplacementMm.toFixed(4)} mm)`;
      } else if (result.componentFairnessCandidateComponents > 0 && result.componentFairnessLimited) {
        message += `, ${result.componentFairnessCandidateComponents.toLocaleString()} component-fairness candidates retained by cap/quality guards`;
      }

      if (result.largeSurfaceFairnessRelaxedPatches > 0) {
        message += `, ${result.largeSurfaceFairnessRelaxedPatches.toLocaleString()} broad smooth surface patches relaxed`;
        message += ` across ${result.largeSurfaceFairnessMovedVertices.toLocaleString()} vertices`;
        message += ` (maximum ${result.largeSurfaceFairnessMaximumDisplacementMm.toFixed(4)} mm)`;
      }

      if (result.alphaCutTriangles > 0) {
        message += `, ${result.alphaCutTriangles.toLocaleString()} alpha-boundary source triangles contour-clipped`;
      }

      if (result.alphaSplitBoundaryVertices > 0) {
        message += `, ${result.alphaSplitBoundaryVertices.toLocaleString()} touching alpha contour fans separated for shelling`;
      }

      if (printTargetMm > 0 || sheetTargetMm > 0 || broadSheetTargetMm > 0) {
        message += `, ${printPrepLabel(printTargetMm, sheetTargetMm, broadSheetTargetMm)}`;
        message += ` (${result.printMinimumThickness.toFixed(4)} wall / ${result.printSheetThickness.toFixed(4)} sheet / ${result.printBroadSheetThickness.toFixed(4)} broad-cloth source units)`;
        message += `, ${result.printPrepSealedOpenVolumeComponents.toLocaleString()} body volumes cap-sealed`;
        message += `, ${result.printPrepThickenedOpenSheetComponents.toLocaleString()} genuine sheets thickened`;
        message += `, ${result.printPrepSolidifiedOpenComponents.toLocaleString()} open components made printable`;
        if (result.printPrepRemovedNestedInteriorComponents > 0) {
          message += `, ${result.printPrepRemovedNestedInteriorComponents.toLocaleString()} nested cavity shells removed`;
        }
        if (result.printPrepSealedOpenVolumeCapTriangles > 0) {
          message += ` with ${result.printPrepSealedOpenVolumeCapTriangles.toLocaleString()} cap triangles`;
        }
        if (result.printPrepBroadOpenComponents > 0) {
          message += `, ${result.printPrepBroadOpenComponents.toLocaleString()} broad cloth panels received the extra margin`;
        }
        if (result.printPrepRecoveredEdgeFans > 0) {
          message += `, ${result.printPrepRecoveredEdgeFans.toLocaleString()} branched attachment fans recovered`;
        }
        if (result.printPrepReorientedOpenComponents > 0) {
          message += `, ${result.printPrepReorientedOpenFaces.toLocaleString()} mixed-winding faces normalized across ${result.printPrepReorientedOpenComponents.toLocaleString()} open components`;
        }
        if (result.printPrepCreaseSplitComponents > 0) {
          message += `, ${result.printPrepCreaseSplitEdges.toLocaleString()} extreme crease edges split into ${result.printPrepCreaseSplitPatches.toLocaleString()} safe shell patches`;
        }
        message += `, ${result.printPrepLocalThinFacePairs.toLocaleString()} local thin-wall pairs detected`;
        message += `, ${result.printPrepAdjustedThinFacePairs.toLocaleString()} thin-pair adjustments applied`;
        message += `, ${result.printPrepMovedWeldVertices.toLocaleString()} welded vertices moved`;
        message += `, ${result.printPrepAddedTriangles.toLocaleString()} triangles added`;

        if (result.printPrepMaximumDisplacement > 0) {
          message += `, maximum local offset ${result.printPrepMaximumDisplacementMm.toFixed(4)} mm`;
        }

        if (result.printPrepMiterLimitedComponents > 0) {
          message += `, ${result.printPrepMiterLimitedWeldVertices.toLocaleString()} extreme-fold welds on ${result.printPrepMiterLimitedFaces.toLocaleString()} faces kept at the bounded sheet offset`;
        }

        if (result.printPrepFailedLocalRepairComponents > 0) {
          message += `, ${result.printPrepFailedLocalThinFacePairs.toLocaleString()} requests on ${result.printPrepFailedLocalRepairComponents.toLocaleString()} components retained after inversion guard`;
        }

        if (result.printPrepAttenuatedLocalAdjustmentComponents > 0) {
          message += `, ${result.printPrepAttenuatedThinFacePairs.toLocaleString()} adjustments on ${result.printPrepAttenuatedLocalAdjustmentComponents.toLocaleString()} components attenuated by inversion guard`;
        }

        if (result.printPrepAmbiguousComponents > 0 || result.printPrepNonManifoldComponents > 0) {
          message += `, ${result.printPrepAmbiguousComponents.toLocaleString()} ambiguous and ${result.printPrepNonManifoldComponents.toLocaleString()} nonmanifold components retained`;
        }

        if (result.printPrepLimited) {
          message += `, ${result.printPrepCapLimitedComponents.toLocaleString()} components limited by triangle cap`;
        }

        if (result.solidUnionApplied) {
          message += `, ${result.solidUnionInputComponents.toLocaleString()} components prepared as filled ${result.solidUnionOutputTriangles.toLocaleString()}-triangle printable solids`;
          message += ` (${result.solidUnionVolumeMm3.toFixed(2)} mm³)`;
          if (result.solidUnionRepairedComponents > 0) {
            message += `, ${result.solidUnionRepairedComponents.toLocaleString()} tiny shell fragments safely hull-repaired`;
          }
          if (result.solidUnionAttachmentConnectors > 0) {
            message += `, ${result.solidUnionAttachmentConnectors.toLocaleString()} print-safe attachment bridges added`;
          }
        }
      }

      if (stlOptions.detailed) {
        const texelPitch = Number.isFinite(result.texelPitch) ? result.texelPitch.toFixed(1) : 'n/a';
        const corePitch = result.coreTexelPitch > 0 ? result.coreTexelPitch.toFixed(2) : 'n/a';
        const supportPitch = result.supportTexelPitch > 0 ? result.supportTexelPitch.toFixed(2) : 'n/a';
        const partCounts = result.geosetTriangleCounts
          .map((count, index) => `G${index}:${count.toLocaleString()}`)
          .join(' ');

        message += `, ${result.detailedGeosetCount}/${result.geosetCount} parts normal-relief detailed`;
        message += `, ${result.refinementPasses} conforming adaptive passes at ≤${texelPitch} decoded texels/edge`;
        message += `, confirmed-edge core/support ≤${corePitch}/≤${supportPitch} decoded texels/edge`;

        if (result.featureBudgetLimited) {
          message += ', confirmed-edge target budget-limited';
        }

        if (result.smoothingPasses > 0) {
          message += `, ${result.smoothedVertexCount.toLocaleString()} relief vertices ${smoothingLabel(result.smoothingPasses)}`;
          message += ` across ${result.smoothedGeosetCount}/${result.detailedGeosetCount} detailed parts`;
        }

        message += `, per-part ${partCounts}`;
      }

      if (result.skippedTriangles > 0) {
        message += `, ${result.skippedTriangles.toLocaleString()} redundant/degenerate/invalid skipped`;
      }

      if (result.sourceDegenerateTriangles > 0) {
        message += ` (${result.sourceDegenerateTriangles.toLocaleString()} removed before subdivision)`;
      }

      if (result.sourceCoincidentTriangles > 0) {
        message += `, ${result.sourceCoincidentTriangles.toLocaleString()} exact coincident backfaces collapsed before subdivision`;
      }

      if (result.invalidSkinVertices > 0) {
        message += `, ${result.invalidSkinVertices.toLocaleString()} invalid skin vertices left in model space`;
      }

      message += ').';

      this.tester.logger.info(message);
      const detailWarning = stlOptions.detailed && result.featureBudgetLimited ? ' · detail target limited' : '';
      const baseWarning = result.baseSubdivisionLimited ? ' · base cap limited' : '';
      const baseStatus = actualBasePasses > 0 ? ` · base×${Math.pow(4, actualBasePasses)}` : '';
      const adaptiveStatus = result.adaptiveCurvatureAddedTriangles > 0
        ? ` · +${result.adaptiveCurvatureAddedTriangles.toLocaleString()} curve polish`
        : '';
      const fairnessStatus = result.componentFairnessAddedTriangles > 0
        ? ` · +${result.componentFairnessAddedTriangles.toLocaleString()} character fairness`
        : '';
      const surfaceFairnessStatus = result.largeSurfaceFairnessRelaxedPatches > 0
        ? ` · ${result.largeSurfaceFairnessRelaxedPatches.toLocaleString()} broad patches smoothed`
        : '';
      const smoothingStatus = stlOptions.detailed && result.smoothingPasses > 0
        ? ` · smooth×${result.smoothingPasses}`
        : '';
      const heightStatus = heightTargetMm > 0
        ? ` · ${formattedMillimetres(heightTargetMm)} mm tall`
        : '';
      const prepStatus = printTargetMm > 0 || sheetTargetMm > 0
        ? ` · ${result.printPrepSealedOpenVolumeComponents.toLocaleString()} bodies sealed · ${result.printPrepThickenedOpenSheetComponents.toLocaleString()} sheets thickened · ${result.printPrepAdjustedThinFacePairs.toLocaleString()} wall adjustments${result.solidUnionApplied ? ' · filled solid union' : ''}`
        : '';
      const prepCaveatComponents = result.printPrepAmbiguousComponents
        + result.printPrepNonManifoldComponents
        + result.printPrepCapLimitedComponents
        + result.printPrepFailedLocalRepairComponents
        + result.printPrepAttenuatedLocalAdjustmentComponents
        + (result.printPrepMiterLimitedComponents || 0);
      const prepIncomplete = result.printPrepLimited || prepCaveatComponents > 0;
      const prepWarning = prepIncomplete
        ? ` · ${prepCaveatComponents > 0 ? prepCaveatComponents.toLocaleString() : 'some'} prep regions need inspection${result.printPrepLimited ? ' (cap limited)' : ''}`
        : '';

      queueJob.outputUrl = URL.createObjectURL(new Blob([result.buffer], { type: 'model/stl' }));
      this.setStlExportStatus(
        `Ready · ${result.triangleCount.toLocaleString()} tri · ${formatByteSize(result.buffer.byteLength)} · Download in queue${heightStatus}${baseStatus}${adaptiveStatus}${fairnessStatus}${surfaceFairnessStatus}${smoothingStatus}${prepStatus}${baseWarning}${detailWarning}${prepWarning}`,
        false,
        prepIncomplete,
      );

      if (this.visibleTest === test) {
        this.controls.setStlOutputEstimate(
          `${result.triangleCount.toLocaleString()} triangles · ${formatByteSize(result.buffer.byteLength)}`
            + `${actualBasePasses > 0 ? ` · ${baseSmoothingLabel(actualBasePasses)}` : ''}`
            + `${result.componentFairnessAddedTriangles > 0 ? ` · ${result.componentFairnessRefinedComponents.toLocaleString()} character parts fairness-smoothed` : ''}`
            + `${result.largeSurfaceFairnessRelaxedPatches > 0 ? ` · ${result.largeSurfaceFairnessRelaxedPatches.toLocaleString()} broad patches smoothed` : ''}`
            + `${stlOptions.detailed && result.smoothingPasses > 0 ? ` · ${smoothingLabel(result.smoothingPasses)}` : ''}`
            + `${heightTargetMm > 0 ? ` · ${printHeightLabel(heightTargetMm)}` : ' · source-unit size'}`
            + `${printTargetMm > 0 || sheetTargetMm > 0 || broadSheetTargetMm > 0 ? ` · ${printPrepLabel(printTargetMm, sheetTargetMm, broadSheetTargetMm)} · ${result.printPrepSealedOpenVolumeComponents.toLocaleString()} bodies sealed · ${result.printPrepThickenedOpenSheetComponents.toLocaleString()} sheets thickened · ${result.printPrepAdjustedThinFacePairs.toLocaleString()} wall adjustments` : ''}`,
        );
      }

      // Chromium can silently block the second synthetic download in a
      // multi-file batch. Try the normal automatic download, while retaining
      // a user-clickable queue entry that cannot be blocked by that policy.
      try {
        requestBlobDownload(queueJob.outputUrl, exportName);
      } catch (error) {
        this.tester.logger.info(`[STL] Automatic download was blocked for ${exportName}; use Download in the queue.`);
      }
  }

  setCamera(index) {
    if (index === -1) {
      this.orbitCamera.instance = null;
    } else {
      this.orbitCamera.applyInstanceCamera(this.visibleTest.instance);
    }
  }

  setTeamColor(index) {
    this.teamColor = index;

    if (this.visibleTest) {
      this.visibleTest.instance.setTeamColor(this.teamColor);
    }
  }

  tryToInjectCustomTextures(customTest) {
    // If the given test is a texture, inject it into all of the model tests.
    if (customTest.resource instanceof Texture) {
      for (let test of this.tester.tests) {
        if (test !== customTest && test.instance && test.resource instanceof Model) {
          let textures = test.parser.textures;

          for (let i = 0, l = textures.length; i < l; i++) {
            let a = filename(textures[i].path).toLowerCase();
            let b = filename(customTest.name).toLowerCase();

            if (a === b) {
              test.instance.setTexture(i, customTest.resource);

              this.tester.logger.info(`Injected ${customTest.name} as a custom texture for ${test.name}`);
            }
          }
        }
      }
    } else {
      // Otherwise, if it's a model test, inject all of the texture tests into it.
      for (let test of this.tester.tests) {
        if (test !== customTest && test.instance) {
          if (test.resource instanceof Texture) {
            let textures = customTest.parser.textures;

            for (let i = 0, l = textures.length; i < l; i++) {
              let a = filename(textures[i].path).toLowerCase();
              let b = filename(test.name).toLowerCase();

              if (a === b) {
                customTest.instance.setTexture(i, test.resource);

                this.tester.logger.info(`Injected ${test.name} as a custom texture for ${customTest.name}`);
              }
            }
          } else {
            // Inject this model into others.
            let emitters = test.parser.particleEmitters;
            let a = filename(customTest.name).toLowerCase();

            for (let i = 0, l = emitters.length; i < l; i++) {
              let b = filename(emitters[i].path).toLowerCase();

              console.log('inject into other', a, b);
            }

            // Inject other models into this one.
            emitters = customTest.parser.particleEmitters;
            a = filename(customTest.name).toLowerCase();

            for (let i = 0, l = emitters.length; i < l; i++) {
              let b = filename(emitters[i].path).toLowerCase();

              console.log('inject from other', a, b);
            }
          }
        }
      }
    }
  }
}
