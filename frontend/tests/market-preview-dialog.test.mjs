import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
function elements(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap(child => elements(child, predicate));
  if (!tree || typeof tree !== "object") return [];
  return [...(predicate(tree) ? [tree] : []), ...elements(tree.props?.children, predicate)];
}
const labels = { classes: [{ id: 0, name: "person", color: "#EF4444" }],
  images: [{ width: 640, height: 512, shapes: [{ class_id: 0, cx: 0.5, cy: 0.5, w: 0.1, h: 0.2, points: null }] }] };

// Renders the real dialog with hooks, the API and its children replaced at the boundary.
async function harness(t, target) {
  const key = `__previewDialog${Math.random().toString(16).slice(2)}`;
  const slots = [], effects = [], cleanups = new Map(), listeners = new Map();
  let index = 0;
  const context = {
    calls: [], closed: 0,
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = typeof value === "function" ? value(slots[slot]) : value; }];
    },
    useRef(current) { return slots[index++] ??= { current }; },
    useEffect(callback, deps) {
      const slot = index++;
      if (!(slot in slots) || deps.some((value, i) => value !== slots[slot][i])) {
        effects.push(() => { cleanups.get(slot)?.(); cleanups.set(slot, callback()); slots[slot] = deps; });
      }
    },
    read(name, args) {
      context.calls.push([name, ...args.filter(arg => !(arg instanceof AbortSignal))]);
      return name.endsWith("Labels") ? Promise.resolve(labels) : Promise.resolve(new Blob(["photo"], { type: "image/webp" }));
    },
  };
  const previousWindow = globalThis.window;
  globalThis.window = { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) };
  globalThis[key] = context;
  t.after(() => { cleanups.forEach(cleanup => cleanup?.()); globalThis.window = previousWindow; delete globalThis[key]; });
  const api = ["getMarketPreview", "getMarketPreviewLabels", "getAdminMarketPreview", "getAdminMarketPreviewLabels"];
  const dependency = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const { useState, useRef, useEffect } = h;
    ${api.map(name => `export const ${name} = (...args) => h.read(${JSON.stringify(name)}, args);`).join("\n")}
    export const jsx = (type, props) => ({ type, props }), jsxs = jsx;
    export const Icon = () => null, PreviewLabels = props => ({ type: "preview-labels", props });
  `);
  const source = await readFile(new URL("../src/components/MarketPreviewDialog.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } })
    .outputText.replace(/from "([^"]+)"/g, `from "${dependency}"`);
  const { MarketPreviewDialog } = await import(moduleUrl(code));
  const render = () => {
    index = 0;
    const tree = MarketPreviewDialog({ target, onClose: () => { context.closed++; } });
    effects.splice(0).forEach(effect => effect());
    return tree;
  };
  render();
  for (let turn = 0; turn < 3; turn++) { await new Promise(resolve => setImmediate(resolve)); render(); }
  return { context, render, listeners, find: predicate => elements(render(), predicate) };
}

test("a published listing loads its public photos and labels into a labeled grid", async t => {
  const h = await harness(t, { id: 7, title: "드론 열화상 보행자 탐지", meta: "3,820장 · bbox · 3만 원", count: 2, published: true });
  assert.deepEqual(h.context.calls, [["getMarketPreviewLabels", 7], ["getMarketPreview", 7, 0], ["getMarketPreview", 7, 1]]);
  const dialog = h.find(node => node.props?.role === "dialog")[0];
  assert.equal(dialog.props["aria-modal"], "true");
  const photos = h.find(node => node.props?.className === "preview-labeled");
  assert.equal(photos.length, 2);
  assert.equal(elements(photos[0], node => node.type?.name === "PreviewLabels")[0].props.image, labels.images[0]);
  assert.equal(elements(photos[1], node => node.type?.name === "PreviewLabels").length, 0, "a photo without labels shows no overlay");
  assert.match(elements(photos[0], node => node.type === "img")[0].props.alt, /미리보기 1/);
});

test("a draft opened by an admin reads the admin preview", async t => {
  const h = await harness(t, { id: 9, title: "초안", meta: "", count: 1, published: false });
  assert.deepEqual(h.context.calls, [["getAdminMarketPreviewLabels", 9], ["getAdminMarketPreview", 9, 0]]);
});

test("Escape, the close button and the backdrop close the dialog; an empty listing says so", async t => {
  const h = await harness(t, { id: 3, title: "빈 상품", meta: "", count: 0, published: true });
  assert.deepEqual(h.context.calls, [["getMarketPreviewLabels", 3]]);
  assert.equal(h.find(node => node.props?.className === "market-preview-none").length, 1);
  h.listeners.get("keydown")({ key: "Escape", preventDefault() {} });
  h.find(node => node.props?.["aria-label"] === "닫기")[0].props.onClick();
  const backdrop = h.find(node => node.props?.className === "dialog-backdrop")[0];
  backdrop.props.onMouseDown({ target: "inside", currentTarget: "backdrop" });
  backdrop.props.onMouseDown({ target: "backdrop", currentTarget: "backdrop" });
  assert.equal(h.context.closed, 3);
});
