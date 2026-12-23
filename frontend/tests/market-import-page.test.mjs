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
const listing = (id, label_type = "bbox") => ({ id, title: `상품 ${id}`, field: null, price: 30000, label_type,
  seller_name: "AnnoDock", description: "", image_count: 4017, class_names: ["bolt"], preview_count: 6 });
const project = (id, name, label_type = "bbox", classes = []) => ({ id, name, label_type,
  classes: classes.map((className, class_id) => ({ class_id, name: className, color: "#000000" })) });

// Renders the real page with hooks, the API and navigation replaced at the boundary.
async function harness(t, { listingId = 7, listings = [listing(7)], projects = [], load = null, save = null } = {}) {
  const key = `__marketImport${Math.random().toString(16).slice(2)}`;
  const slots = [], effects = [];
  let index = 0;
  const context = {
    saved: [], went: [], invalidated: 0, viewCache: { projects }, active: { id: 71, kind: "team", role: "editor" },
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = typeof value === "function" ? value(slots[slot]) : value; }];
    },
    useEffect(callback, deps) {
      const slot = index++;
      if (!(slot in slots) || deps.some((value, i) => value !== slots[slot][i])) effects.push(() => { callback(); slots[slot] = deps; });
    },
    getMarketListings: () => load ? load() : Promise.resolve({ fields: [], listings }),
    getProjects: () => Promise.resolve({ items: projects, total: projects.length }),
    importMarketListing: (id, target) => { context.saved.push([id, target]); return save ? save() : Promise.resolve({ project_id: 1, dataset_id: 2 }); },
  };
  const transpile = { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
  // The real palette, so the test pins the colors the page shows.
  const palette = await readFile(new URL("../src/utils/classColors.ts", import.meta.url), "utf8");
  context.CLASS_COLOR_PRESETS = (await import(moduleUrl(ts.transpileModule(palette, transpile).outputText))).CLASS_COLOR_PRESETS;
  globalThis[key] = context;
  t.after(() => { delete globalThis[key]; });
  const dependency = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const { useState, useEffect, getMarketListings, getProjects, importMarketListing, CLASS_COLOR_PRESETS } = h;
    export const invalidateStorageQuotaCache = () => { h.invalidated++; };
    export const useWorkspace = () => h;
    export const jsx = (type, props) => ({ type, props }), jsxs = jsx;
    export const AppShell = props => ({ type: "shell", props }), SelectMenu = props => ({ type: "select-menu", props });
    export const appHref = path => path, followAppLink = () => {}, navigateWithinApp = path => { h.went.push(path); };
    // v3 상품 카드의 사진과 아이콘 — 사진은 없는 것으로 둔다.
    export const Icon = () => null;
    export const getMarketCover = () => Promise.reject(new Error("no cover"));
    export const getMarketPreview = () => Promise.reject(new Error("no preview"));
  `);
  const source = await readFile(new URL("../src/pages/MarketImportPage.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, transpile)
    .outputText.replace(/from "([^"]+)"/g, `from "${dependency}"`);
  const { MarketImportPage } = await import(moduleUrl(code));
  const render = () => {
    index = 0;
    const tree = MarketImportPage({ listingId });
    effects.splice(0).forEach(effect => effect());
    return tree;
  };
  const settle = async () => { render(); for (let turn = 0; turn < 3; turn++) { await new Promise(resolve => setImmediate(resolve)); render(); } };
  await settle();
  const find = predicate => elements(render(), predicate);
  const button = label => find(node => (node.type === "button" || node.type === "a") && textOf(node).trim() === label)[0];
  const submit = () => find(node => node.type === "form")[0].props.onSubmit({ preventDefault() {} });
  return { context, settle, find, button, submit, text: () => textOf(render()) };
}

test("importing needs an active workspace membership", async t => {
  const h = await harness(t);
  h.context.active = null;
  assert.equal(h.button("가져오기").props.disabled, true);
  h.submit();
  assert.deepEqual(h.context.saved, []);
});

test("projects of the same label type are offered first; the listing goes into the chosen one", async t => {
  const h = await harness(t, { projects: [project(3, "공장 A"), project(4, "다각형만", "polygon"), project(5, "공장 B")] });
  assert.match(h.text(), /내 프로젝트로 가져오기/);
  assert.match(h.text(), /상품 7.*4,017장 · 박스/);
  assert.equal(h.button("기존 프로젝트").props["aria-pressed"], true);
  const picker = h.find(node => node.type?.name === "SelectMenu")[0];
  assert.deepEqual(picker.props.options, [{ value: "3", label: "공장 A" }, { value: "5", label: "공장 B" }]);
  assert.equal(picker.props.value, "3");
  picker.props.onChange("5");
  h.submit();
  assert.equal(h.button("가져오는 중…").props.disabled, true);
  await h.settle();
  assert.deepEqual(h.context.saved, [[7, { project_id: 5, dataset_name: "상품 7" }]]);
  assert.deepEqual(h.context.went, ["/projects"]);
  assert.equal(h.context.viewCache.projects, undefined);
  assert.equal(h.context.invalidated, 1);
});

test("choosing a project announces the classes the listing adds to it", async t => {
  const h = await harness(t, {
    listings: [{ ...listing(7), class_names: ["crack", "double", "person"] }],
    projects: [project(3, "사람", "bbox", ["person", "full_body", "upper_body"]), project(5, "볼트", "bbox", ["person", "double", "crack"])],
  });
  const notice = () => h.find(node => node.props?.role === "status" && /추가됩니다/.test(textOf(node)))[0];
  const pick = id => h.find(node => node.type?.name === "SelectMenu")[0].props.onChange(id);
  assert.equal(textOf(notice()), "이 프로젝트에 클래스 2개가 추가됩니다 (3개 → 5개)");
  // Every class of the listing is a chip like the project page's: new ones in the colors their ids (3, 4) will get,
  // one the project already has in that class's color.
  const chips = () => h.find(node => node.props?.className?.startsWith("class-image-count market-import-class")).map(chip => {
    const [, dot, name] = chip.props.children;
    return [name.props.value, dot.props.style.background];
  });
  assert.deepEqual(chips(), [["crack", "#3b82f6"], ["double", "#8b5cf6"], ["person", "#000000"]]);
  // The project's own classes stand before them, so the box shows the whole class list the project will have.
  const existing = () => h.find(node => node.props?.className === "class-image-count").map(textOf);
  assert.deepEqual(existing(), ["person", "full_body", "upper_body"]);
  // The notice follows the chosen project; a project that already has every class gets none.
  pick("5");
  assert.equal(notice(), undefined);
  assert.match(h.text(), /추가되는 클래스 없이 이 프로젝트의 클래스로 가져옵니다/);
  assert.equal(chips().length, 3);
  assert.deepEqual(existing(), ["person", "double", "crack"]);
  pick("3");
  assert.match(textOf(notice()), /2개가 추가됩니다/);
  h.button("새 프로젝트").props.onClick();
  assert.equal(notice(), undefined);
  assert.match(h.text(), /새 프로젝트에 클래스 3개가 만들어집니다/);
  assert.deepEqual(chips(), [["crack", "#ef4444"], ["double", "#f59e0b"], ["person", "#22c55e"]]);
  assert.deepEqual(existing(), []);
});

test("the buyer chooses which classes to bring and what to call them", async t => {
  const h = await harness(t, {
    listings: [{ ...listing(7), class_names: ["bag", "full_body", "upper_body"] }],
    projects: [project(3, "사람", "bbox", ["person"])],
  });
  const input = label => h.find(node => node.type === "input" && node.props["aria-label"] === label)[0];
  const rename = (name, value) => input(`${name} 클래스 이름`).props.onChange({ target: { value } });
  assert.match(h.text(), /클래스 3개가 추가됩니다 \(1개 → 4개\)/);
  // Under the name of a class the project has, nothing is added; an unchecked class is left behind.
  rename("full_body", " person ");
  input("bag 가져오기").props.onChange();
  assert.match(h.text(), /클래스 1개가 추가됩니다 \(1개 → 2개\)/);
  assert.equal(input("bag 가져오기").props.checked, false);
  assert.equal(input("bag 클래스 이름").props.disabled, true);
  // A blank name cannot be sent.
  rename("upper_body", "  ");
  assert.equal(h.button("가져오기").props.disabled, true);
  rename("upper_body", "torso");
  assert.equal(h.button("가져오기").props.disabled, false);
  h.submit();
  await h.settle();
  assert.deepEqual(h.context.saved, [[7, { project_id: 3, dataset_name: "상품 7",
    classes: [{ name: "full_body", rename: "person" }, { name: "upper_body", rename: "torso" }] }]]);
});

test("with every class unchecked the pictures come without labels", async t => {
  const h = await harness(t, { projects: [project(3, "공장 A")] });
  h.find(node => node.type === "input" && node.props["aria-label"] === "bolt 가져오기")[0].props.onChange();
  assert.match(h.text(), /라벨 없이 이미지만 가져옵니다/);
  h.submit();
  await h.settle();
  assert.deepEqual(h.context.saved, [[7, { project_id: 3, dataset_name: "상품 7", classes: [] }]]);
});

test("a team member can import the listing into a new project named after it", async t => {
  const h = await harness(t, { listings: [listing(7, "polygon")], projects: [project(3, "박스만")] });
  assert.equal(h.button("기존 프로젝트").props.disabled, true);
  assert.equal(h.button("새 프로젝트").props["aria-pressed"], true);
  assert.match(h.text(), /다각형 프로젝트가 아직 없어 새 프로젝트로 가져옵니다/);
  const input = id => h.find(node => node.type === "input" && node.props.id === id)[0];
  // Both names start as the bought dataset's name; neither may be blank.
  assert.equal(input("market-import-name").props.value, "상품 7");
  assert.equal(input("market-import-dataset").props.value, "상품 7");
  for (const id of ["market-import-name", "market-import-dataset"]) {
    input(id).props.onChange({ target: { value: "   " } });
    assert.equal(h.button("가져오기").props.disabled, true, id);
    input(id).props.onChange({ target: { value: id.endsWith("dataset") ? " 해양 1차 " : " 새 해양 " } });
  }
  assert.equal(h.button("가져오기").props.disabled, false);
  h.submit();
  await h.settle();
  assert.deepEqual(h.context.saved, [[7, { project_name: "새 해양", dataset_name: "해양 1차" }]]);
});

test("a refused import shows the server's reason and lets the user try again", async t => {
  const h = await harness(t, { projects: [project(3, "공장 A")], save: () => Promise.reject(new Error("사용자 저장공간 쿼터를 초과합니다.")) });
  h.button("새 프로젝트").props.onClick();
  h.submit();
  await h.settle();
  assert.match(textOf(h.find(node => node.props?.role === "alert")[0]), /쿼터를 초과/);
  assert.equal(h.button("가져오기").props.disabled, false);
  assert.deepEqual(h.context.went, []);
});

test("an unknown listing, or a failed load, offers only the way back to the market", async t => {
  const missing = await harness(t, { listingId: 99 });
  assert.match(missing.text(), /데이터셋을 찾을 수 없습니다/);
  assert.equal(missing.find(node => node.type === "form").length, 0);
  assert.equal(missing.button("마켓으로 돌아가기").props.href, "/market");
});

test("a failed load says why", async t => {
  const h = await harness(t, { load: () => Promise.reject(new Error("요청 실패 (503)")) });
  assert.match(h.text(), /요청 실패 \(503\)/);
  assert.equal(h.find(node => node.type === "form").length, 0);
});
