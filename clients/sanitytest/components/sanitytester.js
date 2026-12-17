import { basename, extname } from "../../../src/common/path";
import urlWithParams from "../../../src/common/urlwithparams";
import War3Map from "../../../src/parsers/w3x/map";
import Component from "../../shared/component";
import Toggle from "../../shared/components/toggle";
import { createElement, hideElement, showElement } from "../../shared/domutils";
import { findLocalAsset, hiveAssetUrl, localOrHiveFallback } from "../../shared/localorhive";
import { getAllFileEntries, readFile, readEntry } from "../../shared/utils";
import Test from "../test";
import AoWBrowser from "./aowbrowser";
import Logger from "./logger";
import Viewer from "./viewer";

function normalizeCatalogPath(path) {
  return String(path || '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
}

const IMAGE_REFERENCE_EXTENSIONS = new Set([
  '', '.blp', '.dds', '.gif', '.jpeg', '.jpg', '.orm', '.png', '.tga', '.tif', '.tiff', '.webp',
]);
const LOCAL_RENDERABLE_TEXTURE_FORMATS = new Set([
  'blp', 'dds', 'gif', 'jpeg', 'jpg', 'png', 'tga', 'webp',
]);

function pathWithoutExtension(path) {
  let slash = path.lastIndexOf('/');
  let dot = path.lastIndexOf('.');

  return dot > slash ? path.slice(0, dot) : path;
}

function addUniquePath(map, path, asset) {
  if (!path) {
    return;
  }

  let current = map.get(path);

  if (current === undefined) {
    map.set(path, asset);
  } else if (current && current.path !== asset.path) {
    map.set(path, null);
  }
}

function createCatalogPathSolver(component, model) {
  const cascOnly = component.scope === 'casc-model-folder';
  let fullPaths = new Map();
  let suffixes = new Map();
  let imageStems = new Map();

  for (let asset of component.assets || []) {
    if (asset.type === 'texture' && !LOCAL_RENDERABLE_TEXTURE_FORMATS.has(String(asset.format).toLowerCase())) {
      continue;
    }

    let path = normalizeCatalogPath(asset.path);
    let parts = path.split('/');

    addUniquePath(fullPaths, path, asset);

    for (let i = 0; i < parts.length; i++) {
      let suffix = parts.slice(i).join('/');

      addUniquePath(suffixes, suffix, asset);

      if (asset.type === 'texture') {
        addUniquePath(imageStems, pathWithoutExtension(suffix), asset);
      }
    }
  }

  let modelPath = normalizeCatalogPath(model.path);
  let modelDirectory = modelPath.slice(0, modelPath.lastIndexOf('/'));

  function findComponentAsset(path) {
    let parts = path.split('/');
    let allowImageStem = IMAGE_REFERENCE_EXTENSIONS.has(extname(path));

    for (let i = 0; i < parts.length; i++) {
      let candidate = parts.slice(i).join('/');
      let asset = fullPaths.get(candidate) || suffixes.get(candidate);

      if (!asset && allowImageStem) {
        asset = imageStems.get(pathWithoutExtension(candidate));
      }

      if (asset) {
        return asset;
      }
    }

    return null;
  }

  return async (src, params) => {
    if (cascOnly) {
      return hiveAssetUrl(src.toLowerCase(), params);
    }

    let path = normalizeCatalogPath(src);
    let asset = fullPaths.get(path);

    if (asset) {
      return urlWithParams(asset.url, params);
    }

    if (path.includes('/')) {
      let localAsset = await findLocalAsset(src, params, model.path);

      if (localAsset) {
        return localAsset;
      }
    } else {
      asset = fullPaths.get(`${modelDirectory}/${path}`);

      if (!asset && IMAGE_REFERENCE_EXTENSIONS.has(extname(path))) {
        asset = imageStems.get(pathWithoutExtension(`${modelDirectory}/${path}`));
      }
    }

    asset = asset || findComponentAsset(path);

    if (asset) {
      return urlWithParams(asset.url, params);
    }

    return localOrHiveFallback(src, params, model.path);
  };
}

export default class SanityTester extends Component {
  constructor(parentElement) {
    super({ className: 'client' });

    this.tests = [];
    this.visibleTest = null;
    this.catalogTests = new Map();
    this.catalogLoadToken = 0;
    this.catalogAbortController = null;

    // Tests header
    let testsHeader = createElement({ className: 'tests-header', container: this.container });
    createElement({ tagName: 'h1', textContent: 'Warcraft III Model Browser', container: testsHeader });

    // Tests body
    let testsBody = createElement({ className: 'tests-body', container: this.container });
    this.browserElement = createElement({ className: 'aow-browser-host', container: testsBody });
    let loadedTests = createElement({ className: 'loaded-tests', container: testsBody });
    let loadedTestsHeader = createElement({ className: 'loaded-tests-header', container: loadedTests });
    createElement({ tagName: 'h2', textContent: 'Loaded models', container: loadedTestsHeader });
    this.loadedCountElement = createElement({ className: 'loaded-tests-count', textContent: '0', container: loadedTestsHeader });
    this.searchTests = createElement({ tagName: 'input', placeholder: 'Search loaded models', oninput: () => this.filterTests(), container: loadedTests });
    this.testsElement = createElement({ className: 'tests', container: loadedTests });

    // Results header
    let resultsHeader = createElement({ className: 'results-header', container: this.container });
    createElement({ tagName: 'h1', textContent: 'Test Results', container: resultsHeader, container: resultsHeader });
    this.unusedToggle = new Toggle('Hide Unused', 'Show Unused', () => this.filterResults(), { container: resultsHeader });
    this.warningToggle = new Toggle('Hide Warnings', 'Show Warnings', () => this.filterResults(), { container: resultsHeader });
    this.severeToggler = new Toggle('Hide Severe', 'Show Severe', () => this.filterResults(), { container: resultsHeader });
    this.errorToggler = new Toggle('Hide Errors', 'Show Errors', () => this.filterResults(), { container: resultsHeader });

    // Results body
    this.resultsBody = createElement({ className: 'results-body', container: this.container });

    // Viewer/Logger and MDL header
    let viewerLoggerMdlHeader = createElement({ className: 'viewer-and-mdl-header', container: this.container });
    let viewerLoggerMdlH1 = createElement({ tagName: 'h1', textContent: '3D View', container: viewerLoggerMdlHeader });

    // Viewer/Logger and MDL body
    let viewerLoggerMdlBody = createElement({ className: 'viewer-and-mdl-body', container: this.container });
    let viewerLogger = createElement({ className: 'viewer-and-console', container: viewerLoggerMdlBody });
    this.mdl = createElement({ className: 'mdl hidden', container: viewerLoggerMdlBody });

    // Viewer/Logger and MDL toggler
    this.mdlToggle = new Toggle('View in MDL', 'View in 3D', (e) => {
      if (e.clicked) {
        viewerLoggerMdlH1.textContent = 'MDL View';

        this.ensureMdl(this.visibleTest);

        hideElement(viewerLogger);
        showElement(this.mdl);

        if (!this.viewer.controls.animationToggle.clicked) {
          this.viewer.controls.animationToggle.toggle();
        }
      } else {
        viewerLoggerMdlH1.textContent = '3D View';

        showElement(viewerLogger);

        // If the page was resized in MDL view, the camera thinks the size of the canvas is 1x1.
        // Need to resize now that the canvas is visible again and has a real size.
        this.viewer.orbitCamera.onResize();

        hideElement(this.mdl);
      }
    }, { container: viewerLoggerMdlHeader });

    // Actual Viewer and Logger
    this.logger = new Logger({ container: viewerLogger });
    this.viewer = new Viewer(this, { container: viewerLogger });
    this.aowBrowser = new AoWBrowser(this.browserElement, {
      onOpen: (context) => this.openCatalogModel(context),
    });

    // Append at the end to avoid re-renders.
    parentElement.appendChild(this.container);
  }

  filterTests() {
    let term = this.searchTests.value.toLowerCase();

    for (let test of this.tests) {
      if (test.name.toLowerCase().includes(term)) {
        test.meta.show();
      } else {
        test.meta.hide();
      }
    }
  }

  filterResults() {
    if (this.visibleTest && this.visibleTest.results) {
      this.visibleTest.results.filter(this.unusedToggle.clicked, this.warningToggle.clicked, this.severeToggler.clicked, this.errorToggler.clicked);
    }
  }

  // pathSolver is used for API tests.
  test(name, buffer, render, pathSolver) {
    this.logger.info(`Parsing ${name}`);

    let test;

    try {
      test = new Test(this, name, buffer, pathSolver);
    } catch (e) {
      this.logger.error(`An error occured before the test could finish: ${e.stack}`)

      return null;
    }

    this.tests.push(test);
    this.loadedCountElement.textContent = String(this.tests.length);

    this.testsElement.appendChild(test.meta.container);
    test.meta.container.scrollIntoView();

    if (test.results) {
      this.resultsBody.appendChild(test.results.container);
    }

    test.loadPromise = this.viewer.load(test).catch((e) => {
      this.logger.error(`Failed to load ${name} in the viewer: ${e}`);
    });

    if (render) {
      this.render(test);
    } else {
      test.hide();
    }

    return test;
  }

  async openCatalogModel({ model, component }) {
    let key = normalizeCatalogPath(model.path);
    let cachedTest = this.catalogTests.get(key);
    let token = ++this.catalogLoadToken;

    if (this.catalogAbortController) {
      this.catalogAbortController.abort();
      this.catalogAbortController = null;
    }

    if (cachedTest) {
      this.render(cachedTest);
      await cachedTest.loadPromise;

      if (token !== this.catalogLoadToken) {
        return null;
      }

      if (!cachedTest.instance) {
        this.catalogTests.delete(key);
        throw new Error(`The viewer could not render ${model.name}`);
      }

      return cachedTest;
    }

    let controller = new AbortController();
    this.catalogAbortController = controller;

    try {
      let response = await fetch(model.url, { signal: controller.signal });

      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }

      let buffer = model.format === 'mdl' ? await response.text() : await response.arrayBuffer();

      if (token !== this.catalogLoadToken) {
        return null;
      }

      let test = this.test(model.path, buffer, true, createCatalogPathSolver(component, model));

      if (!test) {
        throw new Error(`The model parser could not open ${model.name}`);
      }

      this.catalogTests.set(key, test);
      await test.loadPromise;

      if (!test.instance) {
        this.catalogTests.delete(key);
        throw new Error(`The viewer could not render ${model.name}`);
      }

      return test;
    } catch (e) {
      if (e.name === 'AbortError') {
        return null;
      }

      throw e;
    } finally {
      if (this.catalogAbortController === controller) {
        this.catalogAbortController = null;
      }
    }
  }

  render(test) {
    if (test !== this.visibleTest) {
      if (this.visibleTest) {
        this.visibleTest.hide();
      }

      this.visibleTest = test;

      if (this.mdlToggle.clicked) {
        this.ensureMdl(test);
      }

      this.filterResults();

      test.show();

      this.viewer.render(test);
    }
  }

  ensureMdl(test) {
    if (!test) {
      return null;
    }

    const mdl = test.ensureMdl();

    if (mdl && !mdl.container.parentNode) {
      this.mdl.appendChild(mdl.container);
    }

    return mdl;
  }

  loadMap(name, buffer) {
    this.logger.info(`Parsing ${name}`);

    let map = new War3Map();

    try {
      map.load(buffer);
    } catch (e) {
      this.logger.error(`Failed to parse ${name}: ${e}`);

      return;
    }

    let pathSolver = (src, params) => {
      let file = map.get(src);

      if (file) {
        return file.bytes();
      }

      return localOrHiveFallback(src, params);
    };

    let render = true;

    for (let importName of map.getImportNames()) {
      let ext = extname(importName);

      if (ext === '.mdx' || ext === '.mdl' || ext === '.blp' || ext === '.dds' || ext === '.tga') {
        let file = map.get(importName);

        if (file) {
          if (ext === '.mdx') {
            this.test(`${name}:${importName}`, file.arrayBuffer(), render, pathSolver);
          } else if (ext === '.mdl') {
            this.test(`${name}:${importName}`, file.text(), render, pathSolver);
          } else if (ext === '.blp' || ext === '.dds' || ext === '.tga') {
            this.test(`${name}:${importName}`, file.arrayBuffer(), render);
          }

          render = false;
        } else {
          this.logger.error(`The map says it imports ${importName} but it couldn't be found`);
        }
      }
    }
  }

  /**
   * Load a file, e.g. resulting from a Drag & Drop action.
   */
  async loadFile(file) {
    let name = file.name;
    let ext = extname(name);

    if (ext === '.mdx' || ext === '.mdl' || ext === '.blp' || ext === '.dds' || ext === '.tga' || ext === '.w3x' || ext === '.w3m') {
      this.logger.info(`Reading ${name}`);

      let buffer = await readFile(file, ext === '.mdl');

      if (ext === '.w3m' || ext === '.w3x') {
        this.loadMap(name, buffer);
      } else {
        this.test(name, buffer, true);
      }
    } else {
      this.logger.info(`${name} is not a supported file, skipping it`);
    }
  }

  /**
   * Load all of the entries from a data transfer, e.g. resulting from a Drag & Drop action.
   */
  async loadDataTransfer(dataTransfer) {
    let entries = await getAllFileEntries(dataTransfer);
    let names = [];
    let promises = [];

    // First start reading all of the relevant files.
    for (let entry of entries) {
      let name = entry.name;
      let ext = extname(name);

      if (ext === '.mdx' || ext === '.mdl' || ext === '.blp' || ext === '.dds' || ext === '.tga' || ext === '.w3x' || ext === '.w3m') {
        this.logger.info(`Reading ${name}`);

        names.push(name.toLowerCase());
        promises.push(readEntry(entry, ext === '.mdl'));
      } else {
        this.logger.info(`${name} is not a supported file, skipping it`);
      }
    }

    // Finish reading...
    let buffers = await Promise.all(promises);

    // Now map from names to buffers.
    let overrides = new Map();

    for (let i = 0, l = names.length; i < l; i++) {
      overrides.set(names[i], buffers[i]);
    }

    // Path solver to see if a resource that needs loading is one of the files in the data transfer.
    let pathSolver = (src, params) => {
      let override = overrides.get(basename(src).toLowerCase());

      if (override) {
        return override;
      } else {
        return localOrHiveFallback(src, params);
      }
    };

    let render = true;

    // Finally load the tests.
    for (let [name, buffer] of overrides.entries()) {
      if (name.endsWith('.w3m') || name.endsWith('.w3x')) {
        this.loadMap(name, buffer);
      } else {
        this.test(name, buffer, render, pathSolver);
      }

      render = false;
    }
  }

  /**
   * Used by the Hiveworkshop to test resources.
   * 
   * file=url&file=url2&override[path]=url3
   */
  async loadAPI(api) {
    if (api !== '') {
      let files = [];
      let overrides = new Map();

      for (let param of api.slice(1).split('&')) {
        let [encodedKey, encodedValue] = param.split('=');
        let key = decodeURIComponent(encodedKey);
        let value = encodedValue === undefined ? undefined : decodeURIComponent(encodedValue);

        if (value !== undefined) {
          if (key.startsWith('override')) {
            // Discord changes \ to / in urls, ignoring escaping, so escape manually.
            overrides.set(key.slice(9, -1).replace(/\//g, '\\').toLowerCase(), value);
          } else {
            files.push(value);
          }
        }
      }

      if (files.length) {
        // Load URL overrides before constructing the model. Returning the buffers from
        // the path solver avoids briefly rendering the model with placeholder textures.
        let loadedOverrides = new Map();

        await Promise.all(Array.from(overrides, async ([path, url]) => {
          try {
            let response = await fetch(url);

            if (!response.ok) {
              throw new Error(`${response.status} ${response.statusText}`);
            }

            loadedOverrides.set(path, await response.arrayBuffer());
            this.logger.info(`Loaded ${url} as an override for ${path}`);
          } catch (e) {
            this.logger.error(`Failed to load override ${url}: ${e}`);
          }
        }));

        let pathSolver = (src, params) => {
          let path = basename(src).toLowerCase();
          let override = loadedOverrides.get(path);

          if (override) {
            return override;
          } else if (overrides.has(path)) {
            return overrides.get(path);
          } else {
            return localOrHiveFallback(src, params);
          }
        };

        for (let i = 0; i < files.length; i++) {
          let file = files[i];

          try {
            let response = await fetch(file);

            if (!response.ok) {
              throw new Error(`${response.status} ${response.statusText}`);
            }

            let buffer = file.endsWith('.mdl') ? await response.text() : await response.arrayBuffer();

            this.test(file, buffer, i === 0, pathSolver);
          } catch (e) {
            this.logger.error(`Failed to load ${file}: ${e}`);
          }
        }
      }
    }
  }
}
