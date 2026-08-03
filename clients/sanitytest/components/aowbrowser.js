import Component from "../../shared/component";
import { createElement } from "../../shared/domutils";

let nextBrowserId = 0;

function displayName(value) {
  return String(value || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizedText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[_\\/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase();
}

function normalizedPath(value) {
  return String(value || '').replace(/\\/g, '/').toLocaleLowerCase();
}

function isPortrait(model) {
  return Boolean(model.portrait) || normalizedText(model.name).includes('portrait');
}

function modelDisplayName(model, component) {
  const modelPath = String(model.path || '').replace(/\\/g, '/');
  const componentPath = String(component.path || '').replace(/\\/g, '/').replace(/\/$/, '');
  const relativePath = modelPath.startsWith(`${componentPath}/`)
    ? modelPath.slice(componentPath.length + 1)
    : model.name || modelPath;

  return relativePath.split('/').map(displayName).filter(Boolean).join(' › ');
}

function compareLabels(left, right) {
  return String(left.label || left.name || left.id || '')
    .localeCompare(String(right.label || right.name || right.id || ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    });
}

function addOption(select, value, label) {
  const option = createElement({ tagName: 'option', textContent: label });

  option.value = value;
  select.add(option);
}

export default class AoWBrowser extends Component {
  constructor(container, { onOpen, endpoint = '/api/components' } = {}) {
    super({ className: 'aow-browser', container });

    this.onOpen = typeof onOpen === 'function' ? onOpen : null;
    this.endpoint = endpoint;
    this.catalog = null;
    this.selectedPath = '';
    this.modelButtons = new Map();
    this.fetchController = null;
    this.fetchToken = 0;
    this.openToken = 0;
    this.renderToken = 0;
    this.renderFrame = 0;

    const browserId = `aow-browser-${++nextBrowserId}`;

    createElement({ tagName: 'h2', className: 'aow-browser-title', textContent: 'Installed Warcraft III models', container: this.container });

    const controls = createElement({ className: 'aow-browser-controls', container: this.container });
    let control = createElement({ className: 'aow-browser-control aow-browser-search-control', container: controls });
    let label = createElement({ tagName: 'label', textContent: 'Search', container: control });

    this.searchElement = createElement({
      tagName: 'input',
      placeholder: 'Name, folder, race, or file',
      oninput: () => this.scheduleRender(),
      container: control,
    });
    this.searchElement.type = 'search';
    this.searchElement.id = `${browserId}-search`;
    this.searchElement.autocomplete = 'off';
    label.htmlFor = this.searchElement.id;

    control = createElement({ className: 'aow-browser-control', container: controls });
    label = createElement({ tagName: 'label', textContent: 'Collection', container: control });
    this.categoryElement = createElement({
      tagName: 'select',
      onchange: () => {
        this.populateRaces();
        this.scheduleRender();
      },
      container: control,
    });
    this.categoryElement.id = `${browserId}-category`;
    label.htmlFor = this.categoryElement.id;

    control = createElement({ className: 'aow-browser-control', container: controls });
    label = createElement({ tagName: 'label', textContent: 'Group / race', container: control });
    this.raceElement = createElement({
      tagName: 'select',
      onchange: () => this.scheduleRender(),
      container: control,
    });
    this.raceElement.id = `${browserId}-race`;
    label.htmlFor = this.raceElement.id;

    control = createElement({ className: 'aow-browser-control aow-browser-portrait-control', container: controls });
    this.portraitsElement = createElement({
      tagName: 'input',
      onchange: () => this.scheduleRender(),
      container: control,
    });
    this.portraitsElement.type = 'checkbox';
    this.portraitsElement.id = `${browserId}-portraits`;
    label = createElement({ tagName: 'label', textContent: 'Include portraits', container: control });
    label.htmlFor = this.portraitsElement.id;

    this.refreshElement = createElement({
      tagName: 'button',
      className: 'aow-browser-refresh',
      textContent: 'Refresh',
      title: 'Scan the entire installed Warcraft III root for models again.',
      onclick: () => this.refresh(),
      container: controls,
    });
    this.refreshElement.type = 'button';

    this.statusElement = createElement({ className: 'aow-browser-status', container: this.container });
    this.statusElement.setAttribute('role', 'status');
    this.statusElement.setAttribute('aria-live', 'polite');

    this.errorElement = createElement({ className: 'aow-browser-error error', container: this.container });
    this.errorElement.setAttribute('role', 'alert');
    this.errorElement.hidden = true;

    this.resultsElement = createElement({ className: 'aow-browser-results', container: this.container });
    this.resultsElement.setAttribute('aria-label', 'Installed Warcraft III models');

    this.setControlsDisabled(true);
    this.refresh();
  }

  setControlsDisabled(disabled) {
    this.searchElement.disabled = disabled;
    this.categoryElement.disabled = disabled;
    this.raceElement.disabled = disabled;
    this.portraitsElement.disabled = disabled;
  }

  setBusy(busy) {
    this.container.setAttribute('aria-busy', busy ? 'true' : 'false');
    this.refreshElement.disabled = busy;
  }

  setStatus(message) {
    this.statusElement.textContent = message || '';
  }

  setError(message) {
    const text = message ? String(message) : '';

    this.errorElement.textContent = text;
    this.errorElement.hidden = !text;
  }

  async refresh() {
    const token = ++this.fetchToken;

    if (this.fetchController) {
      this.fetchController.abort();
    }

    this.fetchController = typeof AbortController === 'undefined' ? null : new AbortController();
    this.openToken += 1;
    this.cancelScheduledRender();
    this.setBusy(true);
    this.setControlsDisabled(true);
    this.setError('');
    this.setStatus('Discovering installed Warcraft III models…');

    try {
      const options = { headers: { Accept: 'application/json' } };

      if (this.fetchController) {
        options.signal = this.fetchController.signal;
      }

      const response = await fetch(this.endpoint, options);

      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }

      const catalog = await response.json();

      if (token !== this.fetchToken) {
        return;
      }

      if (!catalog || !Array.isArray(catalog.categories)) {
        throw new Error('The local catalog returned an invalid response.');
      }

      const previousCategory = this.categoryElement.value;
      const previousRace = this.raceElement.value;

      this.catalog = catalog;
      this.populateCategories(previousCategory);
      this.populateRaces(previousRace);
      this.setControlsDisabled(false);
      this.renderModels();
    } catch (error) {
      if (token !== this.fetchToken || (error && error.name === 'AbortError')) {
        return;
      }

      this.catalog = null;
      this.modelButtons.clear();
      this.resultsElement.textContent = '';
      this.setStatus('Installed model catalog unavailable.');
      this.setError(`Could not discover the installed Warcraft III models: ${error instanceof Error ? error.message : error}`);
    } finally {
      if (token === this.fetchToken) {
        this.setBusy(false);
        this.refreshElement.disabled = false;
      }
    }
  }

  populateCategories(previousValue = '') {
    this.categoryElement.textContent = '';

    const categories = this.catalog.categories
      .filter((category) => category && Array.isArray(category.races))
      .slice()
      .sort(compareLabels);

    for (const category of categories) {
      addOption(this.categoryElement, String(category.id), category.label || displayName(category.id) || 'Models');
    }

    const values = Array.from(this.categoryElement.options, (option) => option.value);
    const unitsIndex = categories.findIndex((category) => normalizedText(category.id) === 'units');

    if (values.includes(previousValue)) {
      this.categoryElement.value = previousValue;
    } else if (unitsIndex !== -1) {
      this.categoryElement.selectedIndex = unitsIndex;
    }
  }

  selectedCategory() {
    if (!this.catalog) {
      return null;
    }

    return this.catalog.categories.find((category) => String(category.id) === this.categoryElement.value) || null;
  }

  populateRaces(previousValue = '') {
    this.raceElement.textContent = '';
    addOption(this.raceElement, '', 'All groups');

    const category = this.selectedCategory();
    const races = category && Array.isArray(category.races) ? category.races.slice().sort(compareLabels) : [];

    for (const race of races) {
      addOption(this.raceElement, String(race.id), race.label || displayName(race.id) || 'Unlabelled race');
    }

    const values = Array.from(this.raceElement.options, (option) => option.value);

    this.raceElement.value = values.includes(previousValue) ? previousValue : '';
  }

  cancelScheduledRender() {
    this.renderToken += 1;

    if (this.renderFrame && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.renderFrame);
    }

    this.renderFrame = 0;
  }

  scheduleRender() {
    const token = ++this.renderToken;

    if (this.renderFrame && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.renderFrame);
    }

    const render = () => {
      this.renderFrame = 0;

      if (token === this.renderToken) {
        this.renderModels();
      }
    };

    if (typeof requestAnimationFrame === 'undefined') {
      Promise.resolve().then(render);
    } else {
      this.renderFrame = requestAnimationFrame(render);
    }
  }

  modelMatches(model, component, race, category, terms) {
    if (!this.portraitsElement.checked && isPortrait(model)) {
      return false;
    }

    if (!terms.length) {
      return true;
    }

    const searchable = normalizedText([
      category.label,
      category.id,
      race.label,
      race.id,
      component.label,
      component.id,
      model.name,
      model.path,
      model.format,
    ].join(' '));

    return terms.every((term) => searchable.includes(term));
  }

  sortedModels(models, component) {
    const primaryPath = normalizedPath(component.primaryModel);

    return models.slice().sort((left, right) => {
      const leftPrimary = normalizedPath(left.path) === primaryPath;
      const rightPrimary = normalizedPath(right.path) === primaryPath;

      if (leftPrimary !== rightPrimary) {
        return leftPrimary ? -1 : 1;
      }

      if (isPortrait(left) !== isPortrait(right)) {
        return isPortrait(left) ? 1 : -1;
      }

      return compareLabels(left, right);
    });
  }

  renderModels() {
    this.cancelScheduledRender();
    this.modelButtons.clear();
    this.resultsElement.textContent = '';

    const category = this.selectedCategory();

    if (!category) {
      this.setStatus('No renderable model categories were found.');
      return;
    }

    const selectedRace = this.raceElement.value;
    const terms = normalizedText(this.searchElement.value).split(' ').filter(Boolean);
    let modelCount = 0;
    let componentCount = 0;
    const races = Array.isArray(category.races) ? category.races.slice().sort(compareLabels) : [];

    for (const race of races) {
      if (selectedRace && String(race.id) !== selectedRace) {
        continue;
      }

      const raceElement = createElement({ tagName: 'section', className: 'aow-browser-race' });
      createElement({ tagName: 'h3', textContent: race.label || displayName(race.id) || 'Unlabelled race', container: raceElement });

      let raceModelCount = 0;
      const components = Array.isArray(race.components) ? race.components.slice().sort(compareLabels) : [];

      for (const component of components) {
        const models = Array.isArray(component.models)
          ? this.sortedModels(component.models, component).filter((model) => this.modelMatches(model, component, race, category, terms))
          : [];

        if (!models.length) {
          continue;
        }

        const componentElement = createElement({ tagName: 'section', className: 'aow-browser-component', container: raceElement });
        createElement({ tagName: 'h4', textContent: component.label || displayName(component.id) || 'Models', container: componentElement });
        const modelsElement = createElement({ className: 'aow-browser-models', container: componentElement });

        for (const model of models) {
          const modelPath = normalizedPath(model.path);
          const format = String(model.format || '').toUpperCase();
          const name = modelDisplayName(model, component) || displayName(model.name) || displayName(model.path) || 'Unnamed model';
          const isPrimary = modelPath === normalizedPath(component.primaryModel);
          const suffix = `${format ? ` · ${format}` : ''}${isPrimary ? ' · default' : ''}`;
          const button = createElement({
            tagName: 'button',
            className: 'aow-browser-model',
            textContent: `${name}${suffix}`,
            title: model.path,
            onclick: () => this.openModel({ model, component, race, category }),
            container: modelsElement,
          });

          button.type = 'button';
          button.dataset.modelPath = model.path;
          this.modelButtons.set(modelPath, button);
          this.updateButtonSelection(button, modelPath);
          raceModelCount += 1;
          modelCount += 1;
        }

        componentCount += 1;
      }

      if (raceModelCount) {
        this.resultsElement.appendChild(raceElement);
      }
    }

    if (modelCount) {
      const installedCount = this.catalog.totals && Number(this.catalog.totals.models);
      let status = `${modelCount} ${modelCount === 1 ? 'model' : 'models'} in ${componentCount} ${componentCount === 1 ? 'component' : 'components'}`;

      if (Number.isFinite(installedCount) && installedCount !== modelCount) {
        status += ` · ${installedCount} installed total`;
      }

      this.setStatus(`${status}.`);
    } else {
      this.setStatus('No renderable models match these filters.');
      createElement({ className: 'aow-browser-empty', textContent: 'Try another race, include portraits, or clear the search.', container: this.resultsElement });
    }
  }

  updateButtonSelection(button, modelPath) {
    const selected = Boolean(this.selectedPath) && modelPath === this.selectedPath;

    button.classList.toggle('selected', selected);

    if (selected) {
      button.setAttribute('aria-current', 'true');
    } else {
      button.removeAttribute('aria-current');
    }
  }

  setSelected(path) {
    this.selectedPath = normalizedPath(path);

    for (const [modelPath, button] of this.modelButtons) {
      this.updateButtonSelection(button, modelPath);
    }
  }

  async openModel(context) {
    const token = ++this.openToken;
    const name = displayName(context.model.name) || displayName(context.model.path) || 'model';

    this.setError('');
    this.setBusy(true);
    this.setStatus(`Opening ${name}…`);

    try {
      if (this.onOpen) {
        await this.onOpen(context);
      }

      if (token !== this.openToken) {
        return;
      }

      this.setSelected(context.model.path);
      this.setStatus(`Opened ${name}.`);
    } catch (error) {
      if (token !== this.openToken) {
        return;
      }

      this.setStatus(`Could not open ${name}.`);
      this.setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (token === this.openToken) {
        this.setBusy(false);
      }
    }
  }
}
