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
function textOf(tree) {
  if (Array.isArray(tree)) return tree.map(textOf).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  return tree && typeof tree === "object" ? textOf(tree.props?.children) : "";
}
const classes = [{ id: 0, name: "person", color: "#EF4444" }];
const folders = [{ name: "[1]_정상", count: 14 }, { name: "[4]_밀림", count: 3 }];
const photo = id => ({ id, width: 640, height: 512, shapes: [{ class_id: 0, cx: 0.5, cy: 0.5, w: 0.1, h: 0.2, points: null }] });
// A fake server: 14 photos in 정상 and 3 in 밀림, twelve per page.
function browse(folder, offset) {
  const name = folder ?? folders[0].name, total = folders.find(item => item.name === name).count;
  const first = name === "[1]_정상" ? 100 : 200;
  const images = Array.from({ length: Math.max(0, Math.min(12, total - offset)) }, (_, i) => photo(first + offset + i));
  return { folders, folder: name, offset, limit: 12, total, classes, images };
}

// Renders the real dialog with hooks, the API and its children replaced at the boundary.
async function harness(t, target, { pages = browse, fail = false } = {}) {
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
      const plain = args.filter(arg => !(arg instanceof AbortSignal));
      context.calls.push([name, ...plain]);
      if (name.endsWith("Browse")) return fail ? Promise.reject(new Error("down")) : Promise.resolve(pages(plain[1], plain[2]));
      return Promise.resolve(new Blob(["photo"], { type: "image/webp" }));
    },
  };
  const previousWindow = globalThis.window;
  globalThis.window = { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) };
  globalThis[key] = context;
  t.after(() => { cleanups.forEach(cleanup => cleanup?.()); globalThis.window = previousWindow; delete globalThis[key]; });
  const api = ["getMarketBrowse", "getMarketImage", "getAdminMarketBrowse", "getAdminMarketImage"];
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
  const settle = async () => { render(); for (let turn = 0; turn < 3; turn++) { await new Promise(resolve => setImmediate(resolve)); render(); } };
  await settle();
  const find = predicate => elements(render(), predicate);
  const button = label => find(node => node.type === "button" && textOf(node).trim().startsWith(label))[0];
  return { context, render, settle, listeners, find, button };
}

test("a published listing opens on its first folder with labeled photos and folder tabs", async t => {
  const h = await harness(t, { id: 7, title: "볼트 부품", meta: "4,053장 · bbox · 3만 원", published: true });
  assert.deepEqual(h.context.calls[0], ["getMarketBrowse", 7, null, 0]);
  assert.equal(h.context.calls.filter(([name]) => name === "getMarketImage").length, 12);
  const tabs = h.find(node => node.type === "button" && node.props.className === "chip");
  assert.deepEqual(tabs.map(textOf), ["정상 14", "밀림 3"]);
  assert.deepEqual(tabs.map(tab => tab.props["aria-pressed"]), [true, false]);
  const photos = h.find(node => node.props?.className === "preview-labeled");
  assert.equal(photos.length, 12);
  const overlay = elements(photos[0], node => node.type?.name === "PreviewLabels")[0];
  assert.equal(overlay.props.image.id, 100);
  assert.equal(overlay.props.classes, classes);
  assert.match(textOf(h.find(node => node.props?.className === "market-preview-pager")[0]), /1–12 \/ 14장/);
});

test("next and previous page through a folder, and a tab switches folders from the start", async t => {
  const h = await harness(t, { id: 7, title: "볼트 부품", meta: "", published: true });
  assert.equal(h.button("이전").props.disabled, true);
  h.button("다음").props.onClick(); await h.settle();
  assert.deepEqual(h.context.calls.filter(([name]) => name === "getMarketBrowse").at(-1), ["getMarketBrowse", 7, "[1]_정상", 12]);
  assert.equal(h.find(node => node.props?.className === "preview-labeled").length, 2);
  assert.equal(h.button("다음").props.disabled, true);
  h.button("이전").props.onClick(); await h.settle();
  assert.deepEqual(h.context.calls.filter(([name]) => name === "getMarketBrowse").at(-1), ["getMarketBrowse", 7, "[1]_정상", 0]);
  h.button("밀림").props.onClick(); await h.settle();
  assert.deepEqual(h.context.calls.filter(([name]) => name === "getMarketBrowse").at(-1), ["getMarketBrowse", 7, "[4]_밀림", 0]);
  assert.equal(h.find(node => node.props?.className === "preview-labeled").length, 3);
  assert.equal(h.find(node => node.props?.className === "market-preview-pager").length, 0, "one page needs no pager");
});

test("a draft opened by an admin reads the admin pages; a single folder shows no tabs", async t => {
  const single = (folder, offset) => ({ folders: [{ name: "", count: 2 }], folder: "", offset, limit: 12, total: 2, classes, images: [photo(1), photo(2)] });
  const h = await harness(t, { id: 9, title: "드론", meta: "", published: false }, { pages: single });
  assert.deepEqual(h.context.calls.map(([name]) => name), ["getAdminMarketBrowse", "getAdminMarketImage", "getAdminMarketImage"]);
  assert.equal(h.find(node => node.props?.className === "market-preview-folders").length, 0);
});

test("Escape, the close button and the backdrop close the dialog; a failed load says so", async t => {
  const h = await harness(t, { id: 3, title: "실패", meta: "", published: true }, { fail: true });
  assert.match(textOf(h.find(node => node.props?.role === "alert")[0]), /미리보기를 불러오지 못했습니다/);
  h.listeners.get("keydown")({ key: "Escape", preventDefault() {} });
  h.find(node => node.props?.["aria-label"] === "닫기")[0].props.onClick();
  const backdrop = h.find(node => node.props?.className === "dialog-backdrop")[0];
  backdrop.props.onMouseDown({ target: "inside", currentTarget: "backdrop" });
  backdrop.props.onMouseDown({ target: "backdrop", currentTarget: "backdrop" });
  assert.equal(h.context.closed, 3);
});
