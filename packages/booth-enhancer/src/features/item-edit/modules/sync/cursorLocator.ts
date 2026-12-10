const overlaySelector = '[data-collab-overlay]';
const modalSelector = '.modal-container';
const sectionSelector = '[data-section-id], .section-header-container';
const landmarkSelector = `${sectionSelector}, [data-node-id]`;
const controlSelector = [
  'button', 'input', 'textarea', 'select', 'a', '[role="button"]', '[role="tab"]',
  '.booth-toggle', '.section-header', '.draggable-card', '.node-item', '.tag-badge',
  '.item-select-card', '.tag-select-card'
].join(', ');
const maxKeyLength = 180;
const maxPathDepth = 14;
const pathStepPattern = /^([a-z][a-z\d-]*):(0|[1-9]\d*)$/;
const indexPattern = /^(0|[1-9]\d*)$/;
const pluginUiSelector = `#booth-enhancer-panel-root, .booth-enhancer-sidebar, .booth-enhancer-toggle, ${overlaySelector}`;
const pageControlSelector = [
  'button', 'input', 'textarea', 'select', 'a', '[role="button"]', '[role="combobox"]',
  '[role="option"]', '[role="checkbox"]', '[role="switch"]', '.charcoal-button', 'label'
].join(', ');
const pageIdPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const sidebarSectionLabels = new Map([
  ['edit-name', '商品名称'],
  ['edit-description', '商品描述'],
  ['edit-sections', 'Sections'],
  ['edit-tags', '标签'],
  ['edit-variations', 'Variations']
]);
const pageSectionLabels = new Map([
  ['name', '商品名称'],
  ['description', '商品描述'],
  ['item_tag', '商品标签'],
  ['category', '商品分类'],
  ['price', '价格']
]);

function isVisible(element: Element): element is HTMLElement {
  if (!(element instanceof HTMLElement)) return false;
  const { width, height } = element.getBoundingClientRect();
  if (width < 4 || height < 4) return false;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  return style?.visibility !== 'hidden' && style?.visibility !== 'collapse'
    && (element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true);
}

export function getActiveScrollContainer(root: HTMLElement): HTMLElement {
  const modalBodies = Array.from(root.querySelectorAll('.modal-container .modal-body')).reverse();
  const modalBody = modalBodies.find(body => !body.closest('.modal-leave-active') && isVisible(body));
  if (modalBody instanceof HTMLElement) return modalBody;

  for (const selector of ['.edit-tab-scrollable', '.node-tree', '.sidebar-content']) {
    const container = Array.from(root.querySelectorAll(selector)).find(isVisible);
    if (container) return container;
  }
  return root;
}

export function findHighlightableControl(target: EventTarget | null, root: HTMLElement): HTMLElement | null {
  if (!(target instanceof Element) || !root.contains(target) || target.closest(overlaySelector)) return null;
  const control = target.closest(controlSelector);
  return control && control !== root && root.contains(control) && isVisible(control) ? control : null;
}

function getSections(root: HTMLElement): Element[] {
  return Array.from(root.querySelectorAll('.edit-tab-scrollable .section-header-container'))
    .filter(section => !section.closest(modalSelector));
}

export function computeTargetKey(el: HTMLElement, root: HTMLElement): string | null {
  if (!root.contains(el) || el === root || el.closest(`${overlaySelector}, ${modalSelector}`)) return null;
  try {
    let anchor: Element = root;
    let prefix = 'p:';
    const landmark = el.closest(landmarkSelector);
    if (landmark && landmark !== root && root.contains(landmark)) {
      const nodeId = landmark.getAttribute('data-node-id');
      const sectionId = landmark.getAttribute('data-section-id');
      const sectionIndex = nodeId || sectionId ? -1 : getSections(root).indexOf(landmark);
      if (nodeId) prefix = `n:${encodeURIComponent(nodeId)}|`;
      else if (sectionId) prefix = `s:${encodeURIComponent(sectionId)}|`;
      else if (sectionIndex >= 0) prefix = `i:${sectionIndex}|`;
      if (prefix !== 'p:') anchor = landmark;
    }

    const path: string[] = [];
    for (let current: Element = el; current !== anchor;) {
      const parent: Element | null = current.parentElement;
      if (!parent || path.length >= maxPathDepth) return null;
      const tag = current.localName;
      const siblings = Array.from(parent.children).filter(child => child.localName === tag);
      path.push(`${tag}:${siblings.indexOf(current)}`);
      current = parent;
    }
    const key = prefix + path.reverse().join('>');
    return resolveTargetKey(key, root) === el ? key : null;
  } catch {
    return null;
  }
}

export function resolveTargetKey(key: string | null | undefined, root: HTMLElement): HTMLElement | null {
  if (typeof key !== 'string' || key.length > maxKeyLength) return null;
  let current: Element | undefined = root;
  let path = key.slice(2);
  if (!key.startsWith('p:')) {
    const match = /^([nsi]):([^|]+)\|(.*)$/.exec(key);
    if (!match) return null;
    const [, kind, value, childPath] = match;
    path = childPath;
    if (kind === 'i') {
      if (!indexPattern.test(value)) return null;
      current = getSections(root)[Number(value)];
    } else {
      let id: string;
      try {
        id = decodeURIComponent(value);
      } catch {
        return null;
      }
      const attribute = kind === 'n' ? 'data-node-id' : 'data-section-id';
      const landmarks = root.querySelectorAll(kind === 'n' ? '[data-node-id]' : '[data-section-id]');
      const matches = Array.from(landmarks).filter(landmark => landmark.getAttribute(attribute) === id);
      if (matches.length !== 1) return null;
      current = matches[0];
    }
  }
  if (!current) return null;

  const steps = path ? path.split('>') : [];
  if (steps.length > maxPathDepth) return null;
  for (const step of steps) {
    const match = pathStepPattern.exec(step);
    if (!match) return null;
    const [, tag, index] = match;
    current = Array.from(current.children).filter(child => child.localName === tag)[Number(index)];
    if (!current) return null;
  }

  return current !== root && !current.closest(`${overlaySelector}, ${modalSelector}`) && isVisible(current)
    ? current : null;
}

export function getBoothPageRoot(): HTMLElement {
  return document.getElementById('js-mount-point-manage-item-edit') || document.querySelector('main') || document.body;
}

export function isInsidePluginUi(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(pluginUiSelector));
}

export function findPageHighlightableControl(target: EventTarget | null, pageRoot: HTMLElement): HTMLElement | null {
  if (!(target instanceof Element) || !pageRoot.contains(target) || isInsidePluginUi(target)) return null;
  const control = target.closest(pageControlSelector);
  if (!control || !pageRoot.contains(control) || !isVisible(control)) return null;

  const { width, height } = control.getBoundingClientRect();
  if (width > 600 && height > 600) return null;
  if (control instanceof HTMLLabelElement && (!control.control || height > 120)) return null;
  return control;
}

function getPageTagPath(el: HTMLElement, anchor: Element): string | null {
  const path: string[] = [];
  for (let current: Element = el; current !== anchor;) {
    const parent: Element | null = current.parentElement;
    if (!parent || path.length >= maxPathDepth) return null;
    const tag = current.localName;
    const siblings = Array.from(parent.children).filter(child => child.localName === tag);
    path.push(`${tag}:${siblings.indexOf(current)}`);
    current = parent;
  }
  return path.reverse().join('>');
}

function isPageTargetName(name: string | null): name is string {
  return Boolean(name && name.length <= 80 && !name.includes('|'));
}

function encodePageTargetName(name: string): string | null {
  try {
    return encodeURIComponent(name);
  } catch {
    return null;
  }
}

export function computePageTargetKey(el: HTMLElement, pageRoot: HTMLElement): string | null {
  try {
    if (!pageRoot.contains(el) || isInsidePluginUi(el)) return null;

    const name = el.getAttribute('name');
    const encodedName = isPageTargetName(name) ? encodePageTargetName(name) : null;
    if (encodedName) {
      const key = `gn:${encodedName}`;
      if (resolvePageTargetKey(key, pageRoot) === el) return key;
    }

    let ids: Element[] | undefined;
    for (let anchor: Element | null = el; anchor && pageRoot.contains(anchor); anchor = anchor.parentElement) {
      const { id } = anchor;
      if (!pageIdPattern.test(id)) continue;
      ids ??= Array.from(pageRoot.ownerDocument.querySelectorAll('[id]'));
      if (ids.filter(candidate => candidate.id === id).length !== 1) continue;
      const path = getPageTagPath(el, anchor);
      if (path !== null) {
        const key = `gi:${encodeURIComponent(id)}|${path}`;
        if (resolvePageTargetKey(key, pageRoot) === el) return key;
      }
      break;
    }

    const path = getPageTagPath(el, pageRoot);
    if (path === null) return null;
    const key = `gp:${path}`;
    return resolvePageTargetKey(key, pageRoot) === el ? key : null;
  } catch {
    return null;
  }
}

export function resolvePageTargetKey(key: string | null | undefined, pageRoot: HTMLElement): HTMLElement | null {
  if (typeof key !== 'string' || key.length > maxKeyLength) return null;
  if (key.startsWith('gn:')) {
    let name: string;
    try {
      name = decodeURIComponent(key.slice(3));
    } catch {
      return null;
    }
    if (!isPageTargetName(name)) return null;
    const matches = Array.from(pageRoot.querySelectorAll('[name]')).filter(el => el.getAttribute('name') === name);
    const match = matches[0];
    return matches.length === 1 && !isInsidePluginUi(match) && isVisible(match) ? match : null;
  }

  let current: Element = pageRoot;
  let path = key.slice(3);
  if (key.startsWith('gi:')) {
    const separator = path.indexOf('|');
    if (separator === -1) return null;
    let id: string;
    try {
      id = decodeURIComponent(path.slice(0, separator));
    } catch {
      return null;
    }
    if (!pageIdPattern.test(id)) return null;
    const anchor = pageRoot.ownerDocument.getElementById(id);
    if (!anchor || !pageRoot.contains(anchor)) return null;
    current = anchor;
    path = path.slice(separator + 1);
  } else if (!key.startsWith('gp:')) {
    return null;
  }

  const steps = path ? path.split('>') : [];
  if (steps.length > maxPathDepth) return null;
  for (const step of steps) {
    const match = pathStepPattern.exec(step);
    if (!match) return null;
    const [, tag, index] = match;
    const child = Array.from(current.children).filter(el => el.localName === tag)[Number(index)];
    if (!child) return null;
    current = child;
  }
  return !isInsidePluginUi(current) && isVisible(current) ? current : null;
}

function shortControlLabel(value: string | null | undefined): string | null {
  const label = value?.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return label ? Array.from(label).slice(0, 14).join('') : null;
}

export function inferSidebarControlLabel(el: HTMLElement | null, root: HTMLElement): string | null {
  if (!el || !root.contains(el)) return null;

  const section = el.closest('[data-section-id]') ?? el.closest('.section-header-container');
  if (section && root.contains(section)) {
    const label = sidebarSectionLabels.get(section.getAttribute('data-section-id') ?? '')
      ?? shortControlLabel(section.querySelector('.section-header-title')?.textContent);
    if (label) return label;
  }

  const node = el.closest('[data-node-id]');
  if (node && root.contains(node)) {
    const label = shortControlLabel(node.querySelector('.name')?.textContent);
    if (label) return label;
  }

  return shortControlLabel(el.getAttribute('title'))
    ?? shortControlLabel(el.getAttribute('aria-label'))
    ?? shortControlLabel(el.getAttribute('placeholder'))
    ?? shortControlLabel(el.closest('button, [role="button"]')?.textContent);
}

export function inferPageControlLabel(el: HTMLElement | null, pageRoot: HTMLElement): string | null {
  if (!el || !pageRoot.contains(el) || isInsidePluginUi(el)) return null;

  const knownSection = el.closest('#name, #description, #item_tag, #category, #price');
  if (knownSection && pageRoot.contains(knownSection)) {
    const label = pageSectionLabels.get(knownSection.id);
    if (label) return label;
  }

  const label = shortControlLabel(el.getAttribute('aria-label'))
    ?? shortControlLabel(el.getAttribute('title'))
    ?? shortControlLabel(el.getAttribute('placeholder'))
    ?? shortControlLabel(el.textContent);
  if (label) return label;

  const section = el.closest('section, fieldset, [role="group"]');
  const container = section && pageRoot.contains(section) ? section : el.parentElement;
  if (!container || !pageRoot.contains(container)) return null;
  for (let parent = el.parentElement; parent && container.contains(parent); parent = parent.parentElement) {
    const heading = parent.querySelector('h1, h2, h3, h4, label');
    if (heading && !isInsidePluginUi(heading)) {
      const headingLabel = shortControlLabel(heading.textContent);
      if (headingLabel) return headingLabel;
    }
  }
  return null;
}
