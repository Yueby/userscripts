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
