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
import { buildDetailedPosedStl, buildPosedStl } from '../../../src/utils/mdlx/posedstl';
import {
  analyzeStlDetailAssets,
  buildStlUvMask,
  decodeDdsCoverage,
  decodeDdsNormalRelief,
  decodeDdsSurfaceGuide,
  fuseStlSurfaceGuideSigned,
} from '../../../src/utils/mdlx/stldetail';
import Model from '../../../src/viewer/model';
import Texture from '../../../src/viewer/texture';
import MdxModel from '../../../src/viewer/handlers/mdx/model';
import { Shape } from '../../../src/parsers/mdlx/collisionshape';

function safeFilenamePart(value, fallback) {
  const safe = value.trim().replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '');

  return safe || fallback;
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');

  link.href = url;
  link.download = name;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();

  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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

    this.canvas = createElement({ tagName: 'canvas', style: 'width:100%;height:100%', container: this.container });
    this.controls = new ViewerControls(this, { container: this.container });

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

    const estimatedTriangles = options.detailed
      ? Math.max(manifest.baseTriangleCount, options.maximumTriangles)
      : manifest.baseTriangleCount;
    const estimatedBytes = 84 + estimatedTriangles * 50;

    this.controls.setStlOutputEstimate(
      `${options.detailed ? '≤' : ''}${estimatedTriangles.toLocaleString()} triangles · ${options.detailed ? '≤' : ''}${formatByteSize(estimatedBytes)}`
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
      const suffix = ` · ${status || 'loads on detailed export'}`;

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

        if (asset.role === 'normal-relief') {
          return decodeDdsNormalRelief(buffer, texture.wrapMode);
        }

        if (asset.role === 'surface-guide') {
          return decodeDdsSurfaceGuide(buffer, texture.wrapMode);
        }

        return decodeDdsCoverage(buffer, texture.wrapMode);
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

  async loadStlSurfaceDetails(test) {
    const manifest = analyzeStlDetailAssets(test.parser);
    const materialDetails = new Map();
    const warnings = [];
    let completed = 0;

    for (const material of manifest.materials) {
      materialDetails.set(material.materialId, { coordId: material.coordId });
    }

    this.controls.setExportStatus(`Reading detail assets 0/${manifest.textures.length}`);

    await Promise.all(manifest.textures.map(async (asset) => {
      try {
        const map = await this.resolveStlDetailAsset(test, asset);

        for (const materialId of asset.materialIds) {
          const detail = materialDetails.get(materialId);

          if (asset.role === 'normal-relief') {
            detail.relief = map;
          } else if (asset.role === 'surface-guide') {
            detail.surfaceGuide = map;
          } else {
            detail.coverage = map;
          }
        }
      } catch (error) {
        warnings.push(`${basenameForDisplay(asset.path)}: ${error instanceof Error ? error.message : error}`);
      } finally {
        completed += 1;
        this.controls.setExportStatus(`Reading detail assets ${completed}/${manifest.textures.length}`);
      }
    }));

    for (const material of manifest.materials) {
      const detail = materialDetails.get(material.materialId);

      if (detail.relief && detail.surfaceGuide) {
        const uvMask = buildStlUvMask(
          test.parser,
          material.geosetIds,
          material.normalCoordId,
          detail.relief.width,
          detail.relief.height,
        );

        detail.relief = fuseStlSurfaceGuideSigned(detail.relief, detail.surfaceGuide, uvMask, detail.coverage);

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
    }

    this.updateStlAssetOverview();

    return { manifest, materialDetails, warnings };
  }

  async exportCurrentFrameAsStl() {
    const test = this.visibleTest;

    if (!test || !(test.resource instanceof MdxModel)) {
      const message = '[STL] Select an MDX/MDL model before exporting.';

      this.tester.logger.error(message);
      this.controls.setExportStatus('No model', true);
      return;
    }

    if (this.stlExporting) {
      return;
    }

    // Freeze first so the pose represented by the filename, UI, and baked
    // vertices cannot advance between the click and serialization.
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
    const detailSuffix = stlOptions.detailed ? '_relief' : '';
    const exportName = `${modelName}_${sequenceName}_frame_${frame}${detailSuffix}.stl`;

    this.stlExporting = true;
    this.controls.setExportBusy(true);

    try {
      let result;

      if (stlOptions.detailed) {
        const details = await this.loadStlSurfaceDetails(test);
        const extent = test.parser.extent;
        const modelSize = Math.max(
          extent.max[0] - extent.min[0],
          extent.max[1] - extent.min[1],
          extent.max[2] - extent.min[2],
        );
        // The UI depth is the full peak-to-trough range; reconstructed scalar
        // maps are normalized to -1..1, hence the 0.5 factor.
        const reliefDepth = modelSize * (stlOptions.reliefPercent / 100) * 0.5;

        this.controls.setExportStatus('Building relief…');
        await new Promise((resolve) => requestAnimationFrame(resolve));

        result = buildDetailedPosedStl(test.parser, instance, {
          invertRelief: stlOptions.invertRelief,
          materialDetails: details.materialDetails,
          maximumTriangles: stlOptions.maximumTriangles,
          reliefDepth,
          // Keep the authored coarse silhouette exact. The requested extra
          // surface meshing comes from relief rather than reshaping the base
          // facets to imitate smooth lighting normals.
          smoothFactor: 0,
        }, `${modelName} ${sequenceName} frame ${frame} detailed relief`);

        if (details.warnings.length > 0) {
          this.tester.logger.info(`[STL] Detailed export used base-mesh fallback for: ${details.warnings.join('; ')}`);
        }
      } else {
        this.controls.setExportStatus('Preparing pose…');
        result = buildPosedStl(test.parser, instance, `${modelName} ${sequenceName} frame ${frame}`);
      }

      if (result.triangleCount === 0) {
        throw new Error('the current frame has no visible triangle geometry');
      }

      downloadBlob(new Blob([result.buffer], { type: 'model/stl' }), exportName);

      let message = `[STL] Exported ${exportName} (${result.triangleCount.toLocaleString()} triangles`;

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

        message += `, per-part ${partCounts}`;
      }

      if (result.skippedTriangles > 0) {
        message += `, ${result.skippedTriangles.toLocaleString()} degenerate/invalid skipped`;
      }

      if (result.invalidSkinVertices > 0) {
        message += `, ${result.invalidSkinVertices.toLocaleString()} invalid skin vertices left in model space`;
      }

      message += ').';

      this.tester.logger.info(message);
      const detailWarning = stlOptions.detailed && result.featureBudgetLimited ? ' · detail target limited' : '';

      this.controls.setExportStatus(
        `Saved · ${result.triangleCount.toLocaleString()} tri · ${formatByteSize(result.buffer.byteLength)}${detailWarning}`,
      );
      this.controls.setStlOutputEstimate(`${result.triangleCount.toLocaleString()} triangles · ${formatByteSize(result.buffer.byteLength)}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : `${error}`;
      const message = `[STL] Export failed: ${detail}`;

      this.tester.logger.error(message);
      this.controls.setExportStatus('Export failed', true);
    } finally {
      this.stlExporting = false;
      this.controls.setExportBusy(false);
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
