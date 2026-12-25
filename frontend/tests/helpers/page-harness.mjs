import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
export class ApiError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}
export const settle = () => new Promise((resolve) => setImmediate(resolve));
export const dataset = {
  id: 91, project_id: 31, name: "합친 데이터", status: "ready", is_merged: true,
  image_count: 10, labeled_image_count: 8, annotation_count: 8, class_count: 1,
  progress: { total: 10, unlabeled: 2, in_progress: 0, labeled: 8 },
  labeling_confirmed_at: null,
  storage_bytes: 100, active_job: null, source_datasets: [],
  classes: [{ class_id: 0, name: "표지판", color: "#abcdef" }],
  created_at: "2026-10-01T00:00:00Z", split_counts: { train: 7, valid: 2, test: 1 },
};
export const project = {
  id: 31, name: "도로 프로젝트", archived: false, dataset_count: 1,
  image_count: 10, annotation_count: 8, class_count: 1, storage_bytes: 100,
  created_at: "2026-10-01T00:00:00Z", classes: dataset.classes, datasets: [dataset],
};

export function trainingInputs(label_type = "bbox", datasets = [dataset]) {
  return {
    project_id: project.id, label_type, datasets,
    catalog_versions: Object.fromEntries(datasets.map(({ id }, index) => [id, index + 1])),
    projects: [{
      id: project.id, name: project.name, label_type,
      classes: project.classes.map(row => ({ ...row, image_count: 8, annotation_count: 8 })),
    }],
  };
}

export async function settleRecommendation(view) {
  await view.flush();
  for (const timer of [...view.context.timers.values()]) {
    if (timer.delay === 300) timer.fire();
  }
  await view.flush();
}

export async function submitTraining(view) {
  const event = { preventDefault() {}, currentTarget: { isConnected: true } };
  await view.find(node => node.type === "form" && node.props.noValidate).props.onSubmit(event);
  await view.flush();
  return view.context.calls.find(([name]) => name === "startTraining");
}

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object") return [];
  return [node, ...elements(node.props?.children)];
}
export function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node && typeof node === "object" ? textOf(node.props?.children) : "";
}

export async function harness(t, page, role, props = {}, apiValues = {}, moduleOverrides = {}) {
  const key = `__roleControls${Math.random().toString(16).slice(2)}`;
  const active = { id: 71, kind: "team", role };
  const context = {
    moduleOverrides,
    isResumableUploadError: apiValues.isResumableUploadError ?? (error => error instanceof TypeError),
    ApiError, resumeUploadDatasetTarget: apiValues.resumeUploadDatasetTarget ?? (() => null),
    workspace: { active, items: [active], viewCache: {} }, calls: [], navigated: [],
    timers: new Map(),
  };
  const originalWindow = globalThis.window, originalDocument = globalThis.document;
  const listeners = new Map();
  const browser = {
    location: { search: "?project_id=31" },
    setTimeout(callback, delay) {
      const id = Symbol();
      context.timers.set(id, { delay, fire() { context.timers.delete(id); callback(); } });
      return id;
    },
    clearTimeout(id) { context.timers.delete(id); },
    addEventListener(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
    },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
    dispatchEvent(event) {
      listeners.get(event.type)?.forEach(listener => listener(event));
      return !event.defaultPrevented;
    },
  };
  globalThis.window = browser; globalThis.document = browser;
  const frames = new Map(), pendingEffects = [];
  let current, cursor = 0;
  const changedDeps = (previous, next) => !previous || !next || previous.length !== next.length
    || next.some((value, index) => !Object.is(value, previous[index]));
  const hooks = {
    useState(initial) {
      const frame = current, index = cursor++;
      if (!(index in frame.slots)) frame.slots[index] = typeof initial === "function" ? initial() : initial;
      return [frame.slots[index], (value) => {
        frame.slots[index] = typeof value === "function" ? value(frame.slots[index]) : value;
        context.onStateChange?.(frame.slots[index]);
      }];
    },
    useRef(value) { return current.slots[cursor++] ??= { current: value }; },
    useEffect(callback, deps) {
      const frame = current, index = cursor++;
      if (changedDeps(frame.slots[index]?.deps, deps)) pendingEffects.push(() => {
        frame.cleanups.get(index)?.(); frame.slots[index] = { deps };
        frame.cleanups.set(index, callback());
      });
    },
    useMemo(factory, deps) {
      const index = cursor++;
      if (changedDeps(current.slots[index]?.deps, deps)) current.slots[index] = { value: factory(), deps };
      return current.slots[index].value;
    },
    useCallback(callback, deps) { return hooks.useMemo(() => callback, deps); },
  };
  context.hooks = hooks;
  globalThis[key] = context;
  const unmount = () => {
    frames.forEach((frame) => frame.cleanups.forEach((cleanup) => cleanup?.()));
    frames.clear();
  };
  t.after(() => {
    unmount();
    globalThis.window = originalWindow; globalThis.document = originalDocument;
    delete globalThis[key];
  });
  const react = moduleUrl(`
    const c = globalThis[${JSON.stringify(key)}];
    export const {useState,useRef,useEffect,useMemo,useCallback} = c.hooks;
    export const jsx = (type,props,key) => ({type,props,key}), jsxs = jsx, Fragment = 'fragment';
    export const useWorkspace = () => c.workspace;
    export const dismissWorkspaceMessage = () => { c.workspace.message = null; };
    export const switchWorkspace = id => { c.calls.push(["switchWorkspace", id]); };
    export const useAuthSession = () => ({ user: { id: 1, username: "example" } });
  `);
  const compileCache = new Map();
  async function compile(file) {
    if (compileCache.has(file.href)) return compileCache.get(file.href);
    const source = await readFile(file, "utf8");
    let compiled = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText;
    for (const match of [...compiled.matchAll(/import\s+([^;]+?)\s+from\s+"([^"]+)";/g)]) {
      const [statement, bindings, dependency] = match;
      let url;
      if (["react", "react/jsx-runtime", "../store/workspace", "../store/auth"].includes(dependency)) url = react;
      else if (dependency.includes("/api/")) {
        const names = bindings.replace(/[{}]/g, "").split(",").map((name) => name.trim()).filter(Boolean);
        url = moduleUrl(`const c = globalThis[${JSON.stringify(key)}];\n${names.map((name) => {
          if (name === "jsonInit") return "export const jsonInit = (method, body) => ({ method, body: JSON.stringify(body) });";
          if (name === "ApiError") return "export const ApiError = c.ApiError;";
          if (name === "webgpuSupportError") return "export const webgpuSupportError = () => c.webgpuError ?? null;";
          if (name === "sourcePreviewUrl") return "export const sourcePreviewUrl = (_, key, index, part) => key + '/' + index + '/' + part;";
          if (name === "resumeUploadDatasetTarget") return "export const resumeUploadDatasetTarget = c.resumeUploadDatasetTarget;";
          if (name === "isResumableUploadError") return "export const isResumableUploadError = c.isResumableUploadError;";
          if (name === "captureWorkspaceId") return "export const captureWorkspaceId = () => c.workspace.active.id;";
          return `export const ${name} = (...args) => c.call(${JSON.stringify(name)}, args);`;
        }).join("\n")}`);
      } else if (dependency === "./Viewer") {
        url = moduleUrl("export const toEditorBox = shape => shape, toBoxDto = box => box;");
      } else if (["./RunDetailPage", "../components/ClassConflictResolutionPanel", "../components/RunCreatorTag", "../hooks/useRunNotice"].includes(dependency)) {
        url = await compile(new URL(`${dependency}.tsx`, file));
      } else if (dependency.includes("/components/") || ["./SelectMenu", "./Icon", "./AuthenticatedImage"].includes(dependency)) {
        const names = bindings.replace(/[{}]/g, "").split(",").map((name) => name.trim()).filter(Boolean);
        url = moduleUrl(names.map((name) => name === "Icon" ? "export const Icon = () => null;"
          : name === "prepareAuthenticatedImage" ? `export const prepareAuthenticatedImage = (...args) => globalThis[${JSON.stringify(key)}].call("prepareAuthenticatedImage", args);`
          : `export const ${name} = (props) => ({type:${JSON.stringify(name)},props});`).join("\n"));
      } else if (dependency === "../navigation") {
        url = moduleUrl(`const c=globalThis[${JSON.stringify(key)}]; export const appHref=(path)=>path; export const followAppLink=()=>{}, navigateWithinApp=(path)=>c.navigated.push(path);`);
      } else {
        assert.ok(dependency.startsWith("."), `unexpected dependency ${dependency}`);
        url = await compile(new URL(`${dependency}.ts`, file));
        if (dependency in moduleOverrides) {
          const names = Object.keys(moduleOverrides[dependency]);
          url = moduleUrl(`export * from "${url}";
            export const { ${names.join(", ")} } = globalThis[${JSON.stringify(key)}].moduleOverrides[${JSON.stringify(dependency)}];`);
        }
      }
      compiled = compiled.replace(statement, statement.replace(`"${dependency}"`, `"${url}"`));
    }
    const url = moduleUrl(compiled); compileCache.set(file.href, url); return url;
  }
  const defaultsModule = await compile(new URL("../../src/utils/trainingArguments.ts", import.meta.url));
  const { RTX_3090_TRAINING_DEFAULTS: defaults } = await import(defaultsModule);
  context.webgpuError = apiValues.webgpuSupportError;
  context.call = async (name, args) => {
    context.calls.push([name, ...args]);
    if (name in apiValues) return typeof apiValues[name] === "function" ? apiValues[name](...args) : structuredClone(apiValues[name]);
    if (name === "getProjects") return { items: [structuredClone(project)] };
    if (name === "listAutoLabels") return { items: [] };
    if (name === "listResumableUploads") return [];
    if (name === "getProject") return structuredClone(project);
    if (name === "getTrainingInputs") return trainingInputs("bbox",
      [args[0], ...args[1]].map(id => ({ id, name: dataset.name, image_count: dataset.image_count })));
    if (name === "invalidateStorageQuotaCache") return;
    if (name === "getDataset") return structuredClone(dataset);
    if (name === "getDatasetImages") return { items: [], next_cursor: null };
    if (name === "getProjectClassImageCounts") return { items: [] };
    if (name === "getModels") return [{ name: "yolo26s.pt", type: "preset", size_mb: 20 }];
    if (name === "getTrainingRecommendation") return {
      ...defaults, goal: args[1].goal, total_images: 10, labeled_images: 8, unlabeled_images: 2, train_images: 7,
      small_object_ratio: 0, effective_max_imgsz: 640, reasons: [],
      object_px_p10: null, based_on_run_id: null, effective_optimizer: "AdamW", effective_lr0: 0.002,
      recommended_weights: "yolo26s.pt", recommended_weights_reason: "",
    };
    if (name === "startTraining") return { run_id: 501, warnings: [] };
    throw new Error(`unexpected API call ${name}`);
  };
  const loaded = await import(await compile(new URL(`../../src/pages/${page}.tsx`, import.meta.url)));
  const evaluate = (component, componentProps, path) => {
    if (!frames.has(path)) frames.set(path, { slots: [], cleanups: new Map() });
    current = frames.get(path); cursor = 0;
    return expand(component(componentProps), path);
  };
  const expand = (node, path) => {
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}/${child?.key ?? index}`));
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return evaluate(node.type, node.props, `${path}:${node.type.name}`);
    return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}/children`) } };
  };
  const render = () => {
    const tree = evaluate(loaded[page.split("/").at(-1)], props, "root");
    pendingEffects.splice(0).forEach((effect) => effect());
    return tree;
  };
  const flush = async () => { for (let turn = 0; turn < 5; turn++) { render(); await settle(); } };
  await flush();
  return {
    context, render, flush, unmount, text: () => textOf(render()),
    find: (predicate) => elements(render()).find(predicate),
    button: (name) => elements(render()).find((node) => node.type === "button" && textOf(node).trim() === name),
  };
}

