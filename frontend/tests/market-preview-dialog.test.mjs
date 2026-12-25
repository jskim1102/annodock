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
// A fake server: 14 photos in 정상 and 3 in 밀림; it shows the first twelve of a folder.
function browse(folder) {
  const name = folder ?? folders[0].name, total = folders.find(item => item.name === name).count;
  const first = name === "[1]_정상" ? 100 : 200;
  const images = Array.from({ length: Math.min(12, total) }, (_, i) => photo(first + i));
  return { folders, folder: name, total, classes, images };
}

// Renders the real dialog with hooks, the API and its children replaced at the boundary.
async function harness(t, target, { pages = browse, fail = false } = {}) {
  const key = `__previewDialog${Math.random().toString(16).slice(2)}`;
  const slots = [], effects = [], cleanups = new Map(), listeners = new Map();
  let index = 0;
  const context = {
    calls: [], closed: 0, opened: [],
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
      if (name.endsWith("Browse")) return fail ? Promise.reject(new Error("down")) : Promise.resolve(pages(plain[1]));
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
    export const openAppPage = path => { h.opened.push(path); };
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
  assert.deepEqual(h.context.calls[0], ["getMarketBrowse", 7, null]);
  assert.equal(h.context.calls.filter(([name]) => name === "getMarketImage").length, 12);
  const tabs = h.find(node => node.type === "button" && node.props.className === "chip");
  assert.deepEqual(tabs.map(textOf), ["정상 14", "밀림 3"]);
  assert.deepEqual(tabs.map(tab => tab.props["aria-pressed"]), [true, false]);
  const photos = h.find(node => node.props?.className === "preview-labeled");
  assert.equal(photos.length, 12);
  const overlay = elements(photos[0], node => node.type?.name === "PreviewLabels")[0];
  assert.equal(overlay.props.image.id, 100);
  assert.equal(overlay.props.classes, classes);
  assert.equal(textOf(h.find(node => node.props?.className === "market-preview-foot")[0]), "테스트구매하기");
  assert.equal(h.button("테스트").props.disabled, false);
  h.button("테스트").props.onClick();
  assert.deepEqual(h.context.opened, ["/market/test/7"]);
  assert.equal(h.button("다음"), undefined, "the preview never pages");
});

test("a tab switches to the first twelve of another folder", async t => {
  const h = await harness(t, { id: 7, title: "볼트 부품", meta: "", published: true });
  h.button("밀림").props.onClick(); await h.settle();
  assert.deepEqual(h.context.calls.filter(([name]) => name === "getMarketBrowse").at(-1), ["getMarketBrowse", 7, "[4]_밀림"]);
  assert.equal(h.find(node => node.props?.className === "preview-labeled").length, 3);
  assert.equal(textOf(h.find(node => node.props?.className === "market-preview-foot")[0]), "테스트구매하기");
});

test("a draft opened by an admin reads the admin preview; a single folder shows no tabs", async t => {
  const single = () => ({ folders: [{ name: "", count: 2 }], folder: "", total: 2, classes, images: [photo(1), photo(2)] });
  const h = await harness(t, { id: 9, title: "드론", meta: "", published: false }, { pages: single });
  assert.deepEqual(h.context.calls.map(([name]) => name), ["getAdminMarketBrowse", "getAdminMarketImage", "getAdminMarketImage"]);
  assert.equal(h.find(node => node.props?.className === "market-preview-folders").length, 0);
});

test("구매하기 opens the temporary payment window: methods are disabled, Escape closes only that window, 결제하기 goes on to the import page", async t => {
  const h = await harness(t, { id: 7, title: "볼트 부품", meta: "4,053장 · bbox · 3만 원", price: 30000, published: true });
  const pay = () => h.find(node => node.props?.className === "dialog market-pay-dialog")[0];
  assert.equal(pay(), undefined);
  h.button("구매하기").props.onClick();
  assert.match(textOf(pay()), /준비 중/);
  assert.equal(textOf(elements(pay(), node => node.props?.className === "market-pay-sum")[0]), "결제 금액 (부가세 포함)30,000원");
  const methods = elements(pay(), node => node.type === "button" && node.props.className === "btn btn-secondary" && node.props.disabled);
  assert.deepEqual(methods.map(textOf), ["신용카드", "계좌이체", "네이버페이", "토스페이", "카카오페이", "법인카드"]);
  assert.equal(elements(pay(), node => ["input", "select", "textarea"].includes(node.type)).length, 0);
  h.render();
  h.listeners.get("keydown")({ key: "Escape", preventDefault() {} });
  assert.equal(pay(), undefined);
  assert.equal(h.context.closed, 0, "the preview stays open");
  h.button("구매하기").props.onClick();
  const go = elements(pay(), node => node.type === "button" && textOf(node) === "결제하기")[0];
  assert.ok(!go.props.disabled);
  go.props.onClick();
  assert.deepEqual(h.context.opened, ["/market/import/7"]);
});

for (const [reason, target] of [
  ["a listing without a price", { id: 7, title: "볼트 부품", meta: "", price: null, published: true }],
  ["a draft an admin previews", { id: 9, title: "드론", meta: "", price: 30000, published: false }],
]) test(`${reason} cannot be bought`, async t => {
  const h = await harness(t, target);
  assert.equal(h.button("구매하기").props.disabled, true);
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

test("the selected folder is a no-op and changing folders clears the previous frame immediately", async t => {
  const h = await harness(t, { id: 7, title: "볼트 부품", meta: "", published: true });
  h.button("정상").props.onClick();
  await h.settle();
  assert.equal(h.context.calls.filter(([name]) => name === "getMarketBrowse").length, 1);
  h.button("밀림").props.onClick();
  assert.equal(h.find(node => node.props?.className === "preview-labeled").length, 0);
  await h.settle();
  assert.equal(h.find(node => node.props?.className === "preview-labeled").length, 3);
});
