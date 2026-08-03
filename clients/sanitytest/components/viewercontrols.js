import { DebugRenderMode } from '../../../src/viewer/viewer';
import Component from "../../shared/component";
import Toggle from "../../shared/components/toggle";
import { clearSelect, createElement } from "../../shared/domutils";
import { TEAM_COLORS } from "./teamcolors";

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
      tagName: 'button', className: 'controls', textContent: 'Export STL',
      title: 'Freeze and export the currently displayed, skinned mesh as binary STL.',
      onclick: () => this.viewer.exportCurrentFrameAsStl(), container
    });
    this.exportStlButton.disabled = true;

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
    this.stlGeometrySelect.add(createElement({ tagName: 'option', textContent: 'Original mesh' }));
    this.stlGeometrySelect.add(createElement({ tagName: 'option', textContent: 'Detailed relief (experimental)' }));

    this.stlDetailOptions = createElement({ className: 'stl-detail-options hidden', container: stlPanel });

    stlRow = createElement({ className: 'stl-option-row', container: this.stlDetailOptions });
    createElement({ tagName: 'label', textContent: 'Quality', container: stlRow });
    this.stlQualitySelect = createElement({
      tagName: 'select', onchange: () => this.updateStlOptions(), container: stlRow
    });
    let qualityOption = createElement({ tagName: 'option', textContent: 'Fine · ≤300k triangles' });
    qualityOption.value = '300000';
    this.stlQualitySelect.add(qualityOption);
    qualityOption = createElement({ tagName: 'option', textContent: 'High · ≤1.2M · faster' });
    qualityOption.value = '1200000';
    this.stlQualitySelect.add(qualityOption);
    qualityOption = createElement({ tagName: 'option', textContent: 'Ultra · ≤4.5M · signed trim detail' });
    qualityOption.value = '4500000';
    this.stlQualitySelect.add(qualityOption);
    this.stlQualitySelect.selectedIndex = 2;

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
    this.setExportStatus('');
    this.viewer.updateStlAssetOverview();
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

  setExportStatus(message, error = false) {
    this.exportStatusElement.textContent = message;
    this.exportStatusElement.title = message;
    this.exportStatusElement.classList.toggle('error', error);
  }

  getStlOptions() {
    return {
      detailed: this.stlGeometrySelect.selectedIndex === 1,
      invertRelief: this.stlInvertRelief.checked,
      maximumTriangles: Number(this.stlQualitySelect.value),
      reliefPercent: Number(this.stlReliefDepth.value),
    };
  }

  setAssetOverview(summary, text) {
    this.stlAssetsSummary.textContent = summary;
    this.stlAssetsText.textContent = text;
  }

  setExportBusy(busy) {
    this.exportStlButton.disabled = busy;
    this.stlGeometrySelect.disabled = busy;
    this.stlQualitySelect.disabled = busy;
    this.stlReliefDepth.disabled = busy;
    this.stlInvertRelief.disabled = busy;
  }

  setStlOutputEstimate(text) {
    this.stlOutputEstimate.textContent = text;
  }

  updateStlOptions() {
    const options = this.getStlOptions();

    this.stlDetailOptions.classList.toggle('hidden', !options.detailed);
    this.exportStlButton.textContent = options.detailed ? 'Export Detailed STL' : 'Export STL';
    this.stlReliefDepthOutput.textContent = `${options.reliefPercent.toFixed(2)}%`;
    this.viewer.updateStlAssetOverview();
  }

  setCamera(camera) {
    this.camerasElement.selectedIndex = camera + 1;
  }
}
