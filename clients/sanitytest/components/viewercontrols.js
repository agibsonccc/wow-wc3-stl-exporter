import { DebugRenderMode } from '../../../src/viewer/viewer';
import Component from "../../shared/component";
import Toggle from "../../shared/components/toggle";
import { clearSelect, createElement } from "../../shared/domutils";
import { TEAM_COLORS } from "./teamcolors";

const STL_SHAPE_SMOOTHING_STORAGE_KEY = 'mdx-m3-viewer.stl-shape-smoothing-v2';
const STL_PRINT_PREP_STORAGE_KEY = 'mdx-m3-viewer.stl-print-prep-mm-v6';
const STL_PRINT_PREP_CUSTOM_STORAGE_KEY = 'mdx-m3-viewer.stl-print-prep-custom-mm-v6';
const STL_PRINT_HEIGHT_STORAGE_KEY = 'mdx-m3-viewer.stl-print-height-mm-v1';
const STL_PRINT_HEIGHT_CUSTOM_STORAGE_KEY = 'mdx-m3-viewer.stl-print-height-custom-mm-v1';

function loadShapeSmoothingSelection() {
  try {
    return window.sessionStorage.getItem(STL_SHAPE_SMOOTHING_STORAGE_KEY);
  } catch (error) {
    return null;
  }
}

function saveShapeSmoothingSelection(value) {
  try {
    window.sessionStorage.setItem(STL_SHAPE_SMOOTHING_STORAGE_KEY, value);
  } catch (error) {
    // Storage can be unavailable in a hardened/private browser context. The
    // select still persists normally for the lifetime of the current page.
  }
}

function loadPrintPrepSelection() {
  try {
    return window.sessionStorage.getItem(STL_PRINT_PREP_STORAGE_KEY);
  } catch (error) {
    return null;
  }
}

function savePrintPrepSelection(value) {
  try {
    window.sessionStorage.setItem(STL_PRINT_PREP_STORAGE_KEY, value);
  } catch (error) {
    // Keep the in-page selection even when session storage is unavailable.
  }
}

function loadCustomPrintPrepMillimetres() {
  try {
    const value = Number(window.sessionStorage.getItem(STL_PRINT_PREP_CUSTOM_STORAGE_KEY));

    return Number.isFinite(value) && value >= 0.2 && value <= 2 ? value : 0.4;
  } catch (error) {
    return 0.4;
  }
}

function loadPrintHeightSelection() {
  try {
    return window.sessionStorage.getItem(STL_PRINT_HEIGHT_STORAGE_KEY);
  } catch (error) {
    return null;
  }
}

function savePrintHeightSelection(value) {
  try {
    window.sessionStorage.setItem(STL_PRINT_HEIGHT_STORAGE_KEY, value);
  } catch (error) {
    // Keep the in-page selection even when session storage is unavailable.
  }
}

function loadCustomPrintHeightMillimetres() {
  try {
    const value = Number(window.sessionStorage.getItem(STL_PRINT_HEIGHT_CUSTOM_STORAGE_KEY));

    return Number.isFinite(value) && value >= 10 && value <= 500 ? value : 75;
  } catch (error) {
    return 75;
  }
}

function saveCustomPrintHeightMillimetres(value) {
  try {
    window.sessionStorage.setItem(STL_PRINT_HEIGHT_CUSTOM_STORAGE_KEY, `${value}`);
  } catch (error) {
    // Keep the in-page value even when session storage is unavailable.
  }
}

function saveCustomPrintPrepMillimetres(value) {
  try {
    window.sessionStorage.setItem(STL_PRINT_PREP_CUSTOM_STORAGE_KEY, `${value}`);
  } catch (error) {
    // Keep the in-page value even when session storage is unavailable.
  }
}

export default class ViewerControls extends Component {
  constructor(viewer, options) {
    super({ ...options, className: 'viewer-controls' });

    this.viewer = viewer;

    // Team colors.
    let container = createElement({ container: this.container });

    createElement({ textContent: 'Team color:', container });

    this.teamColorElement = createElement({ tagName: 'div', className: 'controls teamcolor', style: 'background-color:red', container });

    this.teamColorsElement = createElement({
      tagName: 'select', className: 'controls', onchange: () => {
        this.viewer.setTeamColor(this.teamColorsElement.selectedIndex);

        this.teamColorElement.style.backgroundColor = TEAM_COLORS[this.teamColorsElement.selectedIndex].color;
      }, container
    });

    for (let teamColor of TEAM_COLORS) {
      this.teamColorsElement.add(createElement({ tagName: 'option', textContent: teamColor.name }));
    }

    // Extents.
    container = createElement({ container: this.container });

    createElement({ textContent: 'Show extents:', container });
    this.extentElement = createElement({
      tagName: 'select', className: 'controls', onchange: () => this.viewer.updateExtents(), container
    });

    this.extentElement.add(createElement({ tagName: 'option', textContent: 'No' }));
    this.extentElement.add(createElement({ tagName: 'option', textContent: 'Box' }));
    this.extentElement.add(createElement({ tagName: 'option', textContent: 'Sphere' }));
    this.extentElement.add(createElement({ tagName: 'option', textContent: 'Both' }));
    this.extentElement.selectedIndex = 0;

    // Collision shapes.
    container = createElement({ container: this.container });

    createElement({ textContent: 'Show collisions:', container });
    this.collisionsToggle = new Toggle('No', 'Yes', (e) => {
      this.viewer.showCollisions(e.clicked);
    }, { className: 'controls', container });

    // Cycle animations.
    container = createElement({ container: this.container });

    createElement({ textContent: 'Cycle Animations:', container });
    this.cycleToggle = new Toggle('Yes', 'No', null, { className: 'controls', container });

    // Select animations.
    container = createElement({ container: this.container });

    createElement({ textContent: 'Animations:', container });
    this.sequencesElement = createElement({
      tagName: 'select', className: 'controls', onchange: () => {
        if (!this.cycleToggle.clicked) {
          this.cycleToggle.toggle();
        }

        this.viewer.viewer.clearEmittedObjects();

        this.viewer.setSequence(this.sequencesElement.selectedIndex - 1);
      }, container
    });

    // Frame.
    container = createElement({ container: this.container });

    createElement({ textContent: 'Frame:', container });
    this.frameElement = createElement({ container });
    this.frameSlider = createElement({
      tagName: 'input', className: 'controls frame-slider', oninput: () => {
        if (!this.animationToggle.clicked) {
          this.animationToggle.toggle();
        }

        this.viewer.setFrame(Number(this.frameSlider.value));
      }, container
    });
    this.frameSlider.type = 'range';
    this.frameSlider.step = '1';
    this.frameSlider.disabled = true;

    // Pose controls.
    container = createElement({ container: this.container });
    container.className = 'frame-tools-row';

    createElement({ textContent: 'Frame tools:', container });
    this.animationToggle = new Toggle('Freeze Frame', 'Resume', null, { className: 'controls', container });
    this.exportStlButton = createElement({
      tagName: 'button', className: 'controls', textContent: 'Queue STL',
      title: 'Snapshot this model, pose, and the current STL settings, then add it to the sequential export queue.',
      onclick: () => this.viewer.exportCurrentFrameAsStl(), container
    });
    this.exportStlButton.disabled = true;

    this.stlQueueElement = createElement({ tagName: 'details', className: 'controls stl-queue', container });
    this.stlQueueSummary = createElement({ tagName: 'summary', textContent: 'Queue · empty', container: this.stlQueueElement });
    this.stlQueuePanel = createElement({ className: 'stl-queue-panel', container: this.stlQueueElement });
    const queueHeader = createElement({ className: 'stl-queue-header', container: this.stlQueuePanel });
    createElement({ tagName: 'h2', textContent: 'STL modeling queue', container: queueHeader });
    this.stlQueueClearButton = createElement({
      tagName: 'button', textContent: 'Clear finished',
      onclick: () => this.viewer.clearFinishedStlExportJobs(), container: queueHeader
    });
    this.stlQueueClearButton.disabled = true;
    this.stlQueueList = createElement({ className: 'stl-queue-list', container: this.stlQueuePanel });
    createElement({ className: 'stl-queue-empty', textContent: 'No models queued.', container: this.stlQueueList });

    this.stlOptionsElement = createElement({ tagName: 'details', className: 'controls stl-options', container });
    createElement({ tagName: 'summary', textContent: 'Options', container: this.stlOptionsElement });

    let stlPanel = createElement({ className: 'stl-panel', container: this.stlOptionsElement });
    createElement({ tagName: 'h2', textContent: 'STL export', container: stlPanel });

    let stlRow = createElement({ className: 'stl-option-row', container: stlPanel });
    createElement({ tagName: 'label', textContent: 'Detail evidence', container: stlRow });
    this.stlEvidenceSelect = createElement({
      tagName: 'select', onchange: () => {
        const modes = [DebugRenderMode.None, DebugRenderMode.Diffuse, DebugRenderMode.ReliefEvidence];

        this.setDebugRenderMode(modes[this.stlEvidenceSelect.selectedIndex]);
      }, container: stlRow
    });
    this.stlEvidenceSelect.add(createElement({ tagName: 'option', textContent: 'Rendered model' }));
    this.stlEvidenceSelect.add(createElement({ tagName: 'option', textContent: 'Diffuse artwork' }));
    this.stlEvidenceSelect.add(createElement({ tagName: 'option', textContent: 'Normal-authored detail · no color' }));
    createElement({
      className: 'stl-evidence-note',
      textContent: 'Compare Diffuse artwork with Normal-authored detail. A decoration that survives the no-color view has authored surface slopes that can defensibly become STL relief. Diffuse-only artwork has no source depth.',
      container: stlPanel
    });

    stlRow = createElement({ className: 'stl-option-row', container: stlPanel });
    createElement({ tagName: 'label', textContent: 'Geometry', container: stlRow });
    this.stlGeometrySelect = createElement({
      tagName: 'select', onchange: () => this.updateStlOptions(), container: stlRow
    });
    this.stlGeometrySelect.add(createElement({
      tagName: 'option', textContent: 'Base mesh + cutouts · no surface relief'
    }));
    this.stlGeometrySelect.add(createElement({
      tagName: 'option', textContent: 'Detailed normal relief · resin default'
    }));
    this.stlGeometrySelect.selectedIndex = 1;

    stlRow = createElement({ className: 'stl-option-row', container: stlPanel });
    const shapeSmoothingLabel = createElement({ tagName: 'label', textContent: 'Shape smoothing', container: stlRow });
    this.stlBaseSmoothingSelect = createElement({
      tagName: 'select', onchange: () => {
        saveShapeSmoothingSelection(this.stlBaseSmoothingSelect.value);
        this.updateStlOptions();
      }, container: stlRow
    });
    this.stlBaseSmoothingSelect.id = 'stl-shape-smoothing';
    shapeSmoothingLabel.htmlFor = this.stlBaseSmoothingSelect.id;
    let baseSmoothingOption = createElement({ tagName: 'option', textContent: 'Off · authored facets ×1' });
    baseSmoothingOption.value = '0';
    this.stlBaseSmoothingSelect.add(baseSmoothingOption);
    baseSmoothingOption = createElement({ tagName: 'option', textContent: 'Light · ×4' });
    baseSmoothingOption.value = '1';
    this.stlBaseSmoothingSelect.add(baseSmoothingOption);
    baseSmoothingOption = createElement({ tagName: 'option', textContent: 'Character smooth · ×16' });
    baseSmoothingOption.value = '2';
    this.stlBaseSmoothingSelect.add(baseSmoothingOption);
    baseSmoothingOption = createElement({ tagName: 'option', textContent: 'Resin smooth · ×64 (default, large export)' });
    baseSmoothingOption.value = '3';
    this.stlBaseSmoothingSelect.add(baseSmoothingOption);
    const storedShapeSmoothing = loadShapeSmoothingSelection();

    this.stlBaseSmoothingSelect.value = ['0', '1', '2', '3'].includes(storedShapeSmoothing)
      ? storedShapeSmoothing
      : '3';
    createElement({
      className: 'stl-evidence-note',
      textContent: 'Resin smooth is the one-click default. It curves compatible posed surfaces while real boundaries, divergent authored seams, and extreme ≥75° creases remain linear. Switch Off for buildings and mechanical models when exact hard surfaces matter.',
      container: stlPanel
    });

    this.stlQualityRow = createElement({ className: 'stl-option-row hidden', container: stlPanel });
    stlRow = this.stlQualityRow;
    createElement({ tagName: 'label', textContent: 'Quality', container: stlRow });
    this.stlQualitySelect = createElement({
      tagName: 'select', onchange: () => this.updateStlOptions(), container: stlRow
    });
    let qualityOption = createElement({ tagName: 'option', textContent: 'Fine · ≤300k · lighter' });
    qualityOption.value = '300000';
    this.stlQualitySelect.add(qualityOption);
    qualityOption = createElement({ tagName: 'option', textContent: 'High · ≤1.2M' });
    qualityOption.value = '1200000';
    this.stlQualitySelect.add(qualityOption);
    qualityOption = createElement({ tagName: 'option', textContent: 'Ultra · ≤4.5M · finest' });
    qualityOption.value = '4500000';
    this.stlQualitySelect.add(qualityOption);
    this.stlQualitySelect.selectedIndex = 2;

    stlRow = createElement({ className: 'stl-option-row', container: stlPanel });
    const printPrepLabel = createElement({ tagName: 'label', textContent: 'Printer prep', container: stlRow });
    this.stlPrintPrepSelect = createElement({
      tagName: 'select', onchange: () => {
        savePrintPrepSelection(this.stlPrintPrepSelect.value);
        this.updateStlOptions();
      }, container: stlRow
    });
    this.stlPrintPrepSelect.id = 'stl-print-reinforcement';
    printPrepLabel.htmlFor = this.stlPrintPrepSelect.id;
    let printPrepOption = createElement({ tagName: 'option', textContent: 'Off · unchanged' });
    printPrepOption.value = 'off';
    this.stlPrintPrepSelect.add(printPrepOption);
    printPrepOption = createElement({ tagName: 'option', textContent: 'Fine · 0.3 mm features / 0.4 mm broad cloth' });
    printPrepOption.value = 'fine';
    this.stlPrintPrepSelect.add(printPrepOption);
    printPrepOption = createElement({ tagName: 'option', textContent: 'Standard · 0.4 mm features / 0.6 mm broad cloth (default)' });
    printPrepOption.value = 'standard';
    this.stlPrintPrepSelect.add(printPrepOption);
    printPrepOption = createElement({ tagName: 'option', textContent: 'Durable unsupported detail · 0.6 mm' });
    printPrepOption.value = 'durable';
    this.stlPrintPrepSelect.add(printPrepOption);
    printPrepOption = createElement({ tagName: 'option', textContent: 'Custom…' });
    printPrepOption.value = 'custom';
    this.stlPrintPrepSelect.add(printPrepOption);
    const storedPrintPrep = loadPrintPrepSelection();

    this.stlPrintPrepSelect.value = ['off', 'fine', 'standard', 'durable', 'custom'].includes(storedPrintPrep)
      ? storedPrintPrep
      : 'standard';

    this.stlPrintCustomRow = createElement({ className: 'stl-option-row hidden', container: stlPanel });
    const printThicknessLabel = createElement({ tagName: 'label', textContent: 'Wall target', container: this.stlPrintCustomRow });
    this.stlPrintThickness = createElement({
      tagName: 'input', oninput: () => {
        saveCustomPrintPrepMillimetres(Number(this.stlPrintThickness.value));
        this.updateStlOptions();
      }, container: this.stlPrintCustomRow
    });
    this.stlPrintThickness.id = 'stl-print-minimum-thickness';
    printThicknessLabel.htmlFor = this.stlPrintThickness.id;
    this.stlPrintThickness.type = 'range';
    this.stlPrintThickness.min = '0.2';
    this.stlPrintThickness.max = '2';
    this.stlPrintThickness.step = '0.05';
    this.stlPrintThickness.value = `${loadCustomPrintPrepMillimetres()}`;
    this.stlPrintThicknessOutput = createElement({ tagName: 'output', container: this.stlPrintCustomRow });
    this.stlPrintThicknessOutput.setAttribute('for', this.stlPrintThickness.id);

    stlRow = createElement({ className: 'stl-option-row', container: stlPanel });
    const printHeightLabel = createElement({ tagName: 'label', textContent: 'Finished height', container: stlRow });
    this.stlPrintHeightSelect = createElement({
      tagName: 'select', onchange: () => {
        savePrintHeightSelection(this.stlPrintHeightSelect.value);
        this.updateStlOptions();
      }, container: stlRow
    });
    this.stlPrintHeightSelect.id = 'stl-print-final-height';
    printHeightLabel.htmlFor = this.stlPrintHeightSelect.id;
    let printHeightOption = createElement({ tagName: 'option', textContent: 'Keep source units' });
    printHeightOption.value = '0';
    this.stlPrintHeightSelect.add(printHeightOption);
    printHeightOption = createElement({ tagName: 'option', textContent: 'Tabletop miniature · 32 mm' });
    printHeightOption.value = '32';
    this.stlPrintHeightSelect.add(printHeightOption);
    printHeightOption = createElement({ tagName: 'option', textContent: 'Display miniature · 75 mm (default)' });
    printHeightOption.value = '75';
    this.stlPrintHeightSelect.add(printHeightOption);
    printHeightOption = createElement({ tagName: 'option', textContent: 'Display model · 150 mm' });
    printHeightOption.value = '150';
    this.stlPrintHeightSelect.add(printHeightOption);
    printHeightOption = createElement({ tagName: 'option', textContent: 'Custom…' });
    printHeightOption.value = 'custom';
    this.stlPrintHeightSelect.add(printHeightOption);
    const storedPrintHeight = loadPrintHeightSelection();

    this.stlPrintHeightSelect.value = ['0', '32', '75', '150', 'custom'].includes(storedPrintHeight)
      ? storedPrintHeight
      : '75';

    this.stlPrintHeightCustomRow = createElement({ className: 'stl-option-row hidden', container: stlPanel });
    const customPrintHeightLabel = createElement({ tagName: 'label', textContent: 'Height target', container: this.stlPrintHeightCustomRow });
    this.stlPrintHeight = createElement({
      tagName: 'input', oninput: () => {
        saveCustomPrintHeightMillimetres(Number(this.stlPrintHeight.value));
        this.updateStlOptions();
      }, container: this.stlPrintHeightCustomRow
    });
    this.stlPrintHeight.id = 'stl-print-custom-final-height';
    customPrintHeightLabel.htmlFor = this.stlPrintHeight.id;
    this.stlPrintHeight.type = 'range';
    this.stlPrintHeight.min = '10';
    this.stlPrintHeight.max = '500';
    this.stlPrintHeight.step = '1';
    this.stlPrintHeight.value = `${loadCustomPrintHeightMillimetres()}`;
    this.stlPrintHeightOutput = createElement({ tagName: 'output', container: this.stlPrintHeightCustomRow });
    this.stlPrintHeightOutput.setAttribute('for', this.stlPrintHeight.id);
    createElement({
      className: 'stl-evidence-note',
      textContent: 'Standard keeps closed walls and ordinary open accessories at 0.4 mm, adds focused edge/tip checks for tapered weapons, closes orientable open volumes with boundary caps, and gives large zero-volume cloth panels 0.6 mm paired faces. Size and open-boundary checks select panels such as the Amani Beastmaster loincloth without applying the extra margin to hair, shoulder pads, weapons, or mostly closed body pieces. This is not the 1–1.5 mm outer wall of a deliberately hollowed resin model.',
      container: stlPanel
    });

    this.stlDetailOptions = createElement({ className: 'stl-detail-options hidden', container: stlPanel });

    stlRow = createElement({ className: 'stl-option-row', container: this.stlDetailOptions });
    createElement({ tagName: 'label', textContent: 'Relief depth', container: stlRow });
    this.stlReliefDepth = createElement({
      tagName: 'input', oninput: () => this.updateStlOptions(), container: stlRow
    });
    this.stlReliefDepth.type = 'range';
    this.stlReliefDepth.min = '0';
    this.stlReliefDepth.max = '2';
    this.stlReliefDepth.step = '0.05';
    this.stlReliefDepth.value = '0.60';
    this.stlReliefDepthOutput = createElement({ tagName: 'output', container: stlRow });

    stlRow = createElement({ className: 'stl-option-row', container: this.stlDetailOptions });
    createElement({ tagName: 'label', textContent: 'Relief smoothing', container: stlRow });
    this.stlSmoothingSelect = createElement({
      tagName: 'select', onchange: () => this.updateStlOptions(), container: stlRow
    });
    let smoothingOption = createElement({ tagName: 'option', textContent: 'Off · exact relief' });
    smoothingOption.value = '0';
    this.stlSmoothingSelect.add(smoothingOption);
    smoothingOption = createElement({ tagName: 'option', textContent: 'Light · 1 cycle' });
    smoothingOption.value = '1';
    this.stlSmoothingSelect.add(smoothingOption);
    smoothingOption = createElement({ tagName: 'option', textContent: 'Resin · 2 cycles (recommended)' });
    smoothingOption.value = '2';
    this.stlSmoothingSelect.add(smoothingOption);
    smoothingOption = createElement({ tagName: 'option', textContent: 'Strong · 4 cycles' });
    smoothingOption.value = '4';
    this.stlSmoothingSelect.add(smoothingOption);
    this.stlSmoothingSelect.selectedIndex = 2;
    createElement({
      className: 'stl-evidence-note',
      textContent: 'Rounds generated relief for printing. Source silhouettes, hard seams, cutout boundaries, and confirmed trim remain protected.',
      container: this.stlDetailOptions
    });

    stlRow = createElement({ className: 'stl-option-row', container: this.stlDetailOptions });
    createElement({ tagName: 'label', textContent: 'Invert grooves', container: stlRow });
    this.stlInvertRelief = createElement({ tagName: 'input', container: stlRow });
    this.stlInvertRelief.type = 'checkbox';

    stlRow = createElement({ className: 'stl-option-row', container: stlPanel });
    createElement({ tagName: 'label', textContent: 'Output', container: stlRow });
    this.stlOutputEstimate = createElement({ className: 'stl-output-estimate', container: stlRow });

    this.stlAssetsElement = createElement({ tagName: 'details', className: 'stl-asset-overview', container: stlPanel });
    this.stlAssetsSummary = createElement({ tagName: 'summary', textContent: 'Assets · select a model', container: this.stlAssetsElement });
    this.stlAssetsText = createElement({ tagName: 'pre', container: this.stlAssetsElement });

    createElement({
      className: 'stl-contract',
      textContent: 'STL stores geometry only; surface maps are converted into triangles, not embedded.',
      container: stlPanel
    });

    this.exportStatusElement = createElement({ className: 'frame-export-status', container });
    this.exportStatusElement.setAttribute('role', 'status');
    this.exportStatusElement.setAttribute('aria-live', 'polite');
    this.updateStlOptions();

    // Camera.
    container = createElement({ container: this.container });

    createElement({ textContent: 'Camera:', container });
    this.camerasElement = createElement({ tagName: 'select', className: 'controls', onchange: () => this.viewer.setCamera(this.camerasElement.selectedIndex - 1), container });

    // Debug modes.
    container = createElement({ container: this.container });

    createElement({ textContent: 'Debug Mode:', container });
    this.debugRenderSelect = createElement({
      tagName: 'select', className: 'controls', onchange: () => {
        this.setDebugRenderMode(this.debugRenderSelect.selectedIndex);
      }, container
    });
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'None' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Diffuse' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Normal map' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Normal detail evidence (no color)' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Occlusion' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Roughness' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Metallic' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'TC Factor' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Emissive' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'TexCoords' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Normals' }));
    this.debugRenderSelect.add(createElement({ tagName: 'option', textContent: 'Tangents' }));
  }

  setDebugRenderMode(mode) {
    this.viewer.viewer.debugRenderMode = mode;

    if (this.debugRenderSelect) {
      this.debugRenderSelect.selectedIndex = mode;
    }

    if (this.stlEvidenceSelect) {
      if (mode === DebugRenderMode.None) {
        this.stlEvidenceSelect.selectedIndex = 0;
      } else if (mode === DebugRenderMode.Diffuse) {
        this.stlEvidenceSelect.selectedIndex = 1;
      } else if (mode === DebugRenderMode.ReliefEvidence) {
        this.stlEvidenceSelect.selectedIndex = 2;
      } else {
        this.stlEvidenceSelect.selectedIndex = -1;
      }
    }
  }

  frame(frame) {
    const roundedFrame = Math.floor(frame);

    this.frameElement.textContent = `${roundedFrame}`;

    if (!this.frameSlider.disabled) {
      this.frameSlider.value = `${roundedFrame}`;
    }
  }

  updateInstance(instance) {
    clearSelect(this.sequencesElement);

    this.sequencesElement.add(createElement({ tagName: 'option', textContent: 'None' }));

    for (let sequence of instance.model.sequences) {
      this.sequencesElement.add(createElement({ tagName: 'option', textContent: sequence.name }));
    }

    clearSelect(this.camerasElement);

    this.camerasElement.add(createElement({ tagName: 'option', textContent: 'None' }));

    for (let camera of instance.model.cameras) {
      this.camerasElement.add(createElement({ tagName: 'option', textContent: camera.name }));
    }

    this.exportStlButton.disabled = false;
    if (!this.viewer.stlExporting) {
      this.setExportStatus('');
    }
    this.updateStlOptions();
  }

  setSequence(sequence) {
    if (this.sequencesElement.options.length === 1) {
      sequence = -1;
    }

    this.sequencesElement.selectedIndex = sequence + 1;

    if (sequence >= 0) {
      const interval = this.viewer.visibleTest.instance.model.sequences[sequence].interval;

      this.frameSlider.min = `${interval[0]}`;
      this.frameSlider.max = `${Math.max(interval[0], interval[1] - 1)}`;
      this.frameSlider.value = `${Math.floor(this.viewer.visibleTest.instance.frame)}`;
      this.frameSlider.disabled = false;
    } else {
      this.frameSlider.min = '0';
      this.frameSlider.max = '0';
      this.frameSlider.value = '0';
      this.frameSlider.disabled = true;
    }
  }

  setExportStatus(message, error = false, warning = false) {
    this.exportStatusElement.textContent = message;
    this.exportStatusElement.title = message;
    this.exportStatusElement.classList.toggle('error', error);
    this.exportStatusElement.classList.toggle('warning', warning && !error);
  }

  getStlOptions() {
    const printPrepPreset = this.stlPrintPrepSelect.value;
    const customThickness = Number(this.stlPrintThickness.value);
    let printMinimumThicknessMm = 0;
    let printSheetThicknessMm = 0;
    let printBroadSheetThicknessMm = 0;

    if (printPrepPreset === 'fine') {
      printMinimumThicknessMm = 0.3;
      printSheetThicknessMm = 0.3;
      printBroadSheetThicknessMm = 0.4;
    } else if (printPrepPreset === 'standard') {
      printMinimumThicknessMm = 0.4;
      printSheetThicknessMm = 0.4;
      printBroadSheetThicknessMm = 0.6;
    } else if (printPrepPreset === 'durable') {
      printMinimumThicknessMm = 0.6;
      printSheetThicknessMm = 0.6;
      printBroadSheetThicknessMm = 0.6;
    } else if (printPrepPreset === 'custom') {
      printMinimumThicknessMm = customThickness;
      printSheetThicknessMm = customThickness;
      printBroadSheetThicknessMm = customThickness;
    }
    const printFinalHeightMm = this.stlPrintHeightSelect.value === 'custom'
      ? Number(this.stlPrintHeight.value)
      : Number(this.stlPrintHeightSelect.value);

    return {
      baseSubdivisionPasses: Number(this.stlBaseSmoothingSelect.value),
      detailed: this.stlGeometrySelect.selectedIndex === 1,
      invertRelief: this.stlInvertRelief.checked,
      maximumTriangles: Number(this.stlQualitySelect.value),
      printFinalHeightMm,
      printBroadSheetThicknessMm,
      printMinimumThicknessMm,
      printSheetThicknessMm,
      reliefPercent: Number(this.stlReliefDepth.value),
      smoothingPasses: Number(this.stlSmoothingSelect.value),
    };
  }

  setAssetOverview(summary, text) {
    this.stlAssetsSummary.textContent = summary;
    this.stlAssetsText.textContent = text;
  }

  setExportBusy(busy) {
    this.exportStlButton.disabled = busy;
    this.stlBaseSmoothingSelect.disabled = busy;
    this.stlGeometrySelect.disabled = busy;
    this.stlPrintPrepSelect.disabled = busy;
    this.stlPrintThickness.disabled = busy;
    this.stlPrintHeightSelect.disabled = busy;
    this.stlPrintHeight.disabled = busy;
    this.stlQualitySelect.disabled = busy;
    this.stlReliefDepth.disabled = busy;
    this.stlSmoothingSelect.disabled = busy;
    this.stlInvertRelief.disabled = busy;
  }

  updateStlQueue(jobs, activeId = null) {
    const queued = jobs.filter((job) => job.state === 'queued').length;
    const processing = jobs.filter((job) => job.state === 'processing').length;
    const completed = jobs.filter((job) => job.state === 'completed').length;
    const failed = jobs.filter((job) => job.state === 'failed').length;
    const summary = [];

    if (processing > 0) summary.push(`${processing} active`);
    if (queued > 0) summary.push(`${queued} waiting`);
    if (completed > 0) summary.push(`${completed} ready`);
    if (failed > 0) summary.push(`${failed} failed`);

    this.stlQueueSummary.textContent = summary.length > 0 ? `Queue · ${summary.join(' · ')}` : 'Queue · empty';
    this.stlQueueSummary.title = this.stlQueueSummary.textContent;
    this.stlQueueClearButton.disabled = completed + failed === 0;
    this.stlQueueList.replaceChildren();

    if (jobs.length === 0) {
      createElement({ className: 'stl-queue-empty', textContent: 'No models queued.', container: this.stlQueueList });
      return;
    }

    for (const job of jobs) {
      const row = createElement({ className: `stl-queue-job ${job.state}`, container: this.stlQueueList });
      const body = createElement({ className: 'stl-queue-job-body', container: row });
      const name = createElement({ className: 'stl-queue-job-name', textContent: job.label, container: body });
      const settings = createElement({ className: 'stl-queue-job-settings', textContent: job.settingsLabel, container: body });
      const status = createElement({ className: 'stl-queue-job-status', textContent: job.status, container: body });

      name.title = job.label;
      settings.title = job.settingsLabel;
      status.title = job.status;

      if (job.id === activeId) {
        row.setAttribute('aria-current', 'true');
      }

      const actions = createElement({ className: 'stl-queue-job-actions', container: row });

      if (job.state === 'processing') {
        createElement({
          tagName: 'button',
          className: 'stl-queue-remove',
          textContent: 'Cancel',
          title: 'Cancel this export and continue with the next waiting model.',
          onclick: () => this.viewer.cancelStlExportJob(job.id),
          container: actions,
        });
      } else {
        if (job.state === 'completed' && job.outputUrl) {
          createElement({
            tagName: 'button',
            className: 'stl-queue-download',
            textContent: 'Download',
            title: job.outputName || 'Download this completed STL.',
            onclick: () => this.viewer.downloadStlExportJob(job.id),
            container: actions,
          });
        }

        createElement({
          tagName: 'button',
          className: 'stl-queue-remove',
          textContent: job.state === 'queued' ? 'Remove' : 'Dismiss',
          title: job.state === 'queued' ? 'Remove this waiting export.' : 'Remove this finished entry from the queue history.',
          onclick: () => this.viewer.removeStlExportJob(job.id),
          container: actions,
        });
      }
    }
  }

  setStlOutputEstimate(text) {
    this.stlOutputEstimate.textContent = text;
  }

  updateStlOptions() {
    const options = this.getStlOptions();

    this.stlDetailOptions.classList.toggle('hidden', !options.detailed);
    this.stlPrintCustomRow.classList.toggle('hidden', this.stlPrintPrepSelect.value !== 'custom');
    this.stlPrintHeightCustomRow.classList.toggle('hidden', this.stlPrintHeightSelect.value !== 'custom');
    this.stlQualityRow.classList.toggle('hidden', !options.detailed
      && options.baseSubdivisionPasses === 0
      && options.printMinimumThicknessMm === 0
      && options.printSheetThicknessMm === 0
      && options.printBroadSheetThicknessMm === 0);
    this.exportStlButton.textContent = options.detailed ? 'Queue Detailed STL' : 'Queue STL';
    this.stlPrintThicknessOutput.textContent = `${options.printMinimumThicknessMm.toFixed(2)} mm`;
    this.stlPrintHeightOutput.textContent = `${options.printFinalHeightMm.toFixed(0)} mm`;
    this.stlReliefDepthOutput.textContent = `${options.reliefPercent.toFixed(2)}%`;
    this.viewer.updateStlAssetOverview();
  }

  setCamera(camera) {
    this.camerasElement.selectedIndex = camera + 1;
  }
}
