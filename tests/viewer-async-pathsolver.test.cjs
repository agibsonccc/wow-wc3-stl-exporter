const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');

global.ImageData = class ImageData {};
global.HTMLImageElement = class HTMLImageElement {};
global.HTMLCanvasElement = class HTMLCanvasElement {};
global.HTMLVideoElement = class HTMLVideoElement {};

const ModelViewer = require('../dist/cjs/viewer/viewer').default;

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

test('whenAllLoaded waits for an asynchronous path solver and its resource', async () => {
  class FakeResource {
    constructor(source, resourceData) {
      this.blockers = [];
      this.fetchUrl = resourceData.fetchUrl;
      this.source = source;
    }
  }

  const handler = { resource: FakeResource };
  const viewer = new EventEmitter();

  Object.assign(viewer, {
    checkLoadingStatus: ModelViewer.prototype.checkLoadingStatus,
    detectFormat: () => handler,
    directLoadId: 0,
    load: ModelViewer.prototype.load,
    promise: ModelViewer.prototype.promise,
    promiseId: 0,
    promiseMap: new Map(),
    resourceMap: new Map(),
    resources: [],
    whenAllLoaded: ModelViewer.prototype.whenAllLoaded,
  });

  const resolver = deferred();
  const loading = viewer.load('fixture', () => resolver.promise);
  let idle = false;
  const allLoaded = viewer.whenAllLoaded().then(() => {
    idle = true;
  });

  await Promise.resolve();

  assert.equal(idle, false);
  assert.equal(viewer.promiseMap.size, 1);

  resolver.resolve(new Uint8Array([1, 2, 3, 4]));

  const resource = await loading;
  await allLoaded;

  assert.ok(resource instanceof FakeResource);
  assert.equal(idle, true);
  assert.equal(viewer.promiseMap.size, 0);
});
