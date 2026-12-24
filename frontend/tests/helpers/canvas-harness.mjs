import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const settle = () => new Promise((resolve) => setImmediate(resolve));
export const BOX = { id: 1, classId: 0, x: 20, y: 20, width: 30, height: 30 };
export const CLASSES = [
  { id: 0, name: "person", count: 1, color: "#EF4444" },
  { id: 1, name: "vehicle", count: 0, color: "#22C55E" },
];
export function textOf(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  return [node.props?.children].flat(Infinity).map(textOf).join("");
}
function elements(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];
}

export async function harness(t, overrides = {}) {
  const globals = new Map(["window", "document", "Node", "Element", "HTMLElement", "ResizeObserver"]
    .map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  class HostNode {
    parentElement = null;
    contains(node) {
      for (let current = node; current; current = current.parentElement) if (current === this) return true;
      return false;
    }
  }
  class HostElement extends HostNode {
    tagName = "DIV";
    props = {};
    isContentEditable = false;
    captures = new Set();
    listeners = new Map();
    closest(selectors) {
      const matches = (node, selector) => selector.startsWith(".")
        ? (node.props.className ?? "").split(" ").includes(selector.slice(1))
        : node.tagName === selector.toUpperCase();
      for (let node = this; node; node = node.parentElement) {
        if (selectors.split(",").some((selector) => matches(node, selector.trim()))) return node;
      }
      return null;
    }
    getBoundingClientRect() {
      const frame = this.props.className === "image-frame";
      return { left: 0, top: 0, width: frame ? 100 : 132, height: frame ? 100 : 132 };
    }
    replaceChildren(...children) { this.children = children; }
    setPointerCapture(id) { this.captures.add(id); }
    hasPointerCapture(id) { return this.captures.has(id); }
    releasePointerCapture(id) { this.captures.delete(id); }
    addEventListener(type, callback) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(callback);
    }
    removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
    focus() { globalThis.document.activeElement = this; }
  }
  const windowHost = new HostElement();
  const frames = new Map();
  let nextFrame = 0;
  windowHost.requestAnimationFrame = (callback) => { frames.set(++nextFrame, callback); return nextFrame; };
  windowHost.cancelAnimationFrame = (id) => frames.delete(id);
  Object.assign(globalThis, {
    window: windowHost, document: { activeElement: null },
    Node: HostNode, Element: HostElement, HTMLElement: HostElement,
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  const slots = [], pendingEffects = [];
  const cleanups = new Map();
  let cursor = 0, dirty = false;
  const sameDependencies = (before, after) => before && after
    && before.length === after.length && after.every((value, index) => Object.is(before[index], value));
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => {
        const next = typeof value === "function" ? value(slots[index]) : value;
        if (!Object.is(next, slots[index])) { slots[index] = next; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useCallback(callback, dependencies) {
      const index = cursor++;
      if (!sameDependencies(slots[index]?.dependencies, dependencies)) slots[index] = { callback, dependencies };
      return slots[index].callback;
    },
    useMemo(factory, dependencies) {
      const index = cursor++;
      if (!sameDependencies(slots[index]?.dependencies, dependencies)) slots[index] = { value: factory(), dependencies };
      return slots[index].value;
    },
    useEffect(callback, dependencies) {
      const index = cursor++;
      if (!sameDependencies(slots[index], dependencies)) {
        slots[index] = dependencies;
        pendingEffects.push(() => { cleanups.get(index)?.(); cleanups.set(index, callback()); });
      }
    },
  };
  const key = `__canvasReadOnly${Math.random().toString(16).slice(2)}`;
  globalThis[key] = react;
  t.after(() => {
    cleanups.forEach((cleanup) => cleanup?.());
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    delete globalThis[key];
  });
  const reactModule = moduleUrl(`export const {useState,useRef,useCallback,useEffect,useMemo} = globalThis[${JSON.stringify(key)}]; export const useId = () => "test-marker"; export const useLayoutEffect = useEffect;`);
  const jsxModule = moduleUrl(`
    export const jsx = (type, props) => type.name === "CanvasShortcuts" ? type(props) : {type,props}, jsxs = jsx, Fragment = "fragment";
    export const Icon = () => null, ClassColorPicker = () => null;
  `);
  const modules = new Map([["react", reactModule], ["react/jsx-runtime", jsxModule], ["./Icon", jsxModule], ["./ClassColorPicker", jsxModule]]);
  const compile = async path => {
    const source = await readFile(new URL("../../src/" + path, import.meta.url), "utf8");
    return moduleUrl(ts.transpileModule(source, { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText.replace(/from "([^"]+)"/g, (_match, dependency) => {
      assert.ok(modules.has(dependency), `unmapped dependency ${dependency}`);
      return `from "${modules.get(dependency)}"`;
    }));
  };
  modules.set("../utils/bboxShortcuts", await compile("utils/bboxShortcuts.ts"));
  modules.set("./CanvasShortcuts", await compile("components/CanvasShortcuts.tsx"));
  const { BboxCanvas } = await import(await compile("components/BboxCanvas.tsx"));
  const calls = { changes: [], undos: 0, retries: 0, renames: [], colors: [], navigations: [] };
  const props = {
    imageSrc: "fixture.jpg", imageWidth: 100, imageHeight: 100,
    boxes: [{ ...BOX }], classes: CLASSES.map((row) => ({ ...row })), catalogVersion: 5, saveState: "saved", undoDepth: 3,
    onChange(boxes) { calls.changes.push(structuredClone(boxes)); props.boxes = boxes; },
    onDrawingClassChange(classId) { props.drawingClassId = classId; },
    onUndo() { calls.undos++; }, onRetrySave() { calls.retries++; },
    onRenameClass: async (...args) => { calls.renames.push(args); },
    onChangeClassColor: (...args) => { calls.colors.push(args); },
    onNavigate: (...args) => { calls.navigations.push(args); }, ...overrides,
  };
  const hosts = new Map();
  const attachRefs = (element, path = "root", parent = null) => {
    if (!element || typeof element !== "object") return;
    let host = parent;
    if (typeof element.type === "string") {
      if (!hosts.has(path)) hosts.set(path, new HostElement());
      host = hosts.get(path);
      host.parentElement = parent; host.tagName = element.type.toUpperCase(); host.props = element.props;
      if (element.type === "polyline" && !host.points) {
        const items = [];
        host.ownerSVGElement = { createSVGPoint: () => ({ x: 0, y: 0 }) };
        host.points = {
          get numberOfItems() { return items.length; },
          appendItem(point) { items.push(point); },
          removeItem(index) { items.splice(index, 1); },
          clear() { items.length = 0; },
          toString() { return items.flatMap(({ x, y }) => [x, y]).join(" "); },
        };
      }
      element.host = host;
      if (typeof element.props.ref === "function") element.props.ref(host);
      else if (element.props.ref) element.props.ref.current = host;
    }
    [element.props.children].flat(Infinity).forEach((child, index) => attachRefs(child, `${path}.${index}`, host));
  };
  let tree;
  const render = () => {
    for (let pass = 0; pass < 20; pass++) {
      dirty = false; cursor = 0;
      tree = BboxCanvas(props); attachRefs(tree);
      pendingEffects.splice(0).forEach((effect) => effect());
      if (!dirty) return tree;
    }
    throw new Error("canvas did not settle after effects");
  };
  const find = (predicate) => elements(render()).find(predicate);
  const labeled = (label) => find((node) => node.props["aria-label"] === label);
  const button = (label) => find((node) => node.type === "button" && textOf(node) === label);
  const event = (target, overrides = {}) => ({ target, currentTarget: target, pointerId: 7, button: 0,
    clientX: 25, clientY: 25, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...overrides });
  const click = (node) => {
    assert.ok(node, "click target exists");
    // Native disabled buttons never dispatch click events.
    if (!node.props.disabled) node.props.onClick?.(event(node.host));
    render();
  };
  const paint = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach((callback) => callback());
    render();
  };
  const positions = new Map();
  const pointer = (node, kind, overrides = {}, autoPaint = true) => {
    assert.ok(node, "pointer target exists");
    const id = overrides.pointerId ?? 7;
    const prior = kind === "Down" ? {} : positions.get(id);
    const input = event(node.host, { ...prior, ...overrides });
    positions.set(id, { clientX: input.clientX, clientY: input.clientY });
    node.props[`onPointer${kind}`]?.(input);
    if (autoPaint) paint();
    else render();
  };
  const keydown = (key, code = key, overrides = {}) => {
    const target = labeled(props.inspection ? "이미지와 라벨" : "라벨 편집 캔버스").host;
    const value = event(target, { key, code, ctrlKey: false, metaKey: false, altKey: false, ...overrides });
    value.nativeEvent = value;
    value.target?.props.onKeyDown?.(value);
    if (!value.stopped) [...(windowHost.listeners.get("keydown") ?? [])].forEach((listener) => listener(value));
    render();
    return value;
  };
  render();
  return { calls, props, render, find, labeled, button, click, pointer, keydown, paint, frames,
    keyup(key, code = key) {
      for (const listener of windowHost.listeners.get("keyup") ?? []) listener({ key, code });
      render();
    },
    doubleClick(node, overrides = {}) { node.props.onDoubleClick?.(event(node.host, overrides)); render(); },
    setProps(next) { Object.assign(props, next); render(); },
    stage: () => labeled("라벨 편집 캔버스"),
    frame: () => find((node) => node.props.className === "image-frame"),
    box: () => labeled("person 바운딩 박스"),
  };
}

