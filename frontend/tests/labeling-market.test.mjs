import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const fields = ["전체", "건설·안전", "물류", "교통", "제조", "농업"];
const titles = [
  "공장 화재·연기 감지", "물류센터 지게차·작업자", "야간 교차로 차량·보행자",
  "금속 부품 표면 결함", "온실 토마토 익은 정도", "택배 허브 상자·송장",
  "야간 공사장 차량·작업자", "하역장 적재칸·팔레트 영역", "도심 도로 차량 통행량",
];
const fixtureRows = titles.map((title, i) => ({ id: i + 1, title,
  field: ["건설·안전", "물류", "교통", "제조", "농업", "물류", "건설·안전", "물류", "교통"][i],
  image_count: [2400, 5840, 7200, 2600, 3400, 2900, 2100, 1800, 4300][i],
  label_type: ["polygon", "bbox", "bbox", "polygon", "polygon", "bbox", "bbox", "polygon", "bbox"][i],
  price: [89, 129, 149, 109, 119, 59, 49, 69, 89][i] * 10000,
  class_names: ["flame smoke", "forklift person pallet box", "car bus person", "part scratch dent",
    "ripe unripe leaf", "parcel label damaged", "truck person cone", "truck_bed pallet zone", "car person"][i].split(" "),
  seller_name: "AnnoDock", description: "라벨링할 원본 그림", preview_count: 6,
}));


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

async function harness(t, { shell = false, admin = false, kind = "team", role = "editor", rows = fixtureRows, studioRows, error = null, pending = false } = {}) {
  const key = `__market${Math.random().toString(16).slice(2)}`;
  const slots = [], effects = [], cleanups = new Map();
  let index = 0;
  const context = {
    calls: [], rows, studioRows, error, pending,
    workspace: { active: { id: 71, kind, role } },
    session: { accessToken: "access", user: { id: 1 } },
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
      return [slots[slot], value => { slots[slot] = typeof value === "function" ? value(slots[slot]) : value; }];
    },
    useRef(current) { return slots[index++] ??= { current }; },
    useEffect(callback, deps) {
      const slot = index++;
      if (!(slot in slots) || deps.some((value, i) => value !== slots[slot][i])) {
        effects.push(() => { cleanups.get(slot)?.(); cleanups.set(slot, callback()); slots[slot] = deps; });
      }
    },
  };
  const previousWindow = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, clearTimeout() {} };
  globalThis[key] = context;
  t.after(() => {
    cleanups.forEach(cleanup => cleanup?.());
    globalThis.window = previousWindow;
    delete globalThis[key];
  });
  const dependency = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const { useState, useRef, useEffect } = h;
    export const useMemo = factory => factory();
    export const subscribeAdminAccess = () => () => {}, useSyncExternalStore = (_, read) => read();
    export const getLabelingStudioCatalog = async () => h.studioRows ? {listings:h.studioRows} : null;
    export const getLabelingMarketListings = async () => { h.calls.push("list"); if(h.pending) return new Promise(()=>{}); if(h.error) throw new Error(h.error); return {listings:h.rows}; };
    export const getLabelingMarketPreview = async (id,n) => { h.calls.push(["preview",id,n]); return new Blob(["preview"],{type:"image/webp"}); };
    export const jsx = (type, props) => ({ type, props }), jsxs = jsx, Fragment = "fragment";
    export const AppShell = () => {}, Icon = () => {}, ThemeToggle = () => {}, WorkspaceSwitcher = () => {};
    export const useAuthSession = () => h.session, useWorkspace = () => h.workspace, getActiveWorkspaceId = () => h.workspace.active?.id ?? null;
    export const appHref = path => path + "?ws=" + h.workspace.active.id;
    export const appSiteUrl = () => h.appUrl ?? "";
    export const canLeave = () => true, followAppLink = () => {}, getCachedStorageQuota = () => null, cachedAdminAccess = () => ${admin};
    export const probeAdminAccess = async () => ${admin}, resetAdminProbe = () => {};
    export const getStorageQuota = async () => ({ used_bytes: 0, limit_bytes: 1024 }), resetStorageQuotaCache = () => {};
    export const getRuns = async () => ({ total: 0 });
    export const STORAGE_QUOTA_INVALIDATED_EVENT = "quota", logoutCurrentSession = async () => {};
    export const getAccountPresentation = () => ({ label: "Test", initials: "T" }), formatBytes = String;
  `);
  const path = shell ? "../src/components/AppShell.tsx" : "../src/pages/LabelingMarketPage.tsx";
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const options = { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
  const hook = await readFile(new URL("../src/utils/useMarketCatalog.ts", import.meta.url), "utf8");
  const hookUrl = moduleUrl(ts.transpileModule(hook, options).outputText.replace('from "react"', `from "${dependency}"`));
  const code = ts.transpileModule(source, options).outputText.replace(/from "([^"]+)"/g, (_, name) =>
    `from "${name.endsWith("/useMarketCatalog") ? hookUrl : dependency}"`);
  const loaded = await import(moduleUrl(code));
  const component = shell ? loaded.AppShell : loaded.LabelingMarketPage;
  const render = () => {
    index = 0;
    const tree = component({ active: admin ? "admin" : "labeling-market" });
    effects.splice(0).forEach(effect => effect());
    return shell ? tree.type(tree.props) : tree;
  };
  const find = predicate => elements(render(), predicate);
  render();
  await new Promise(resolve => setImmediate(resolve));
  return {
    context, render, find,
    cards: () => find(node => node.type === "article"),
    titles: () => find(node => node.type === "h3").map(textOf),
    summary: () => textOf(find(node => node.props?.["aria-live"] === "polite")[0]),
    search(value) {
      const input = find(node => node.type === "input" && node.props.type === "search")[0];
      const handler = input.props.onInput ?? input.props.onChange;
      assert.equal(typeof handler, "function", "search must respond directly to input");
      handler({ currentTarget: { value }, target: { value } });
    },
    select(label) {
      const chip = find(node => node.type === "button" && textOf(node) === label)[0];
      assert.ok(chip, `missing field ${label}`);
      chip.props.onClick();
    },
  };
}

test("labeling cards show Korean type, counts, description and authenticated previews without selling controls", async t => {
  const h = await harness(t);
  assert.equal(h.render().props.active, "labeling-market");
  assert.equal(h.render().props.breadcrumb, undefined); // v3 page head replaces the path line
  assert.equal(h.cards().length, 9);
  assert.match(textOf(h.cards()[0]), /2,400장 · 다각형/);
  assert.match(textOf(h.cards()[1]), /5,840장 · 박스/);
  assert.match(textOf(h.cards()[0]), /라벨링할 원본 그림/);
  assert.doesNotMatch(textOf(h.render()), /AnnoDock/);
  assert.equal(h.find(n => n.type === "button" || n.props?.className === "chip").length, 0);
  assert.equal(h.find(n => n.type === "b").length, 0);
  assert.match(h.find(n => n.type === "img")[0].props.src, /^blob:/);
  assert.deepEqual(h.context.calls.filter(Array.isArray).map(c => c[2]), Array(9).fill(0));
  h.search("화재"); assert.equal(h.cards().length, 1); assert.match(h.summary(), /검색 결과 1개/);
  h.search("라벨링할 원본"); assert.equal(h.cards().length, 9);
  h.search("absent"); assert.equal(h.cards().length, 0); assert.match(textOf(h.render()), /검색 결과가 없어요/);
});

test("labeling loading, error retry, empty catalog and no-preview item", async t => {
  for (const options of [{pending:true}, {error:"목록 오류"}, {rows:[]}, {rows:[{...fixtureRows[0],preview_count:0}]}]) {
    await t.test(JSON.stringify(options), async t => {
      const h=await harness(t, options);
      const text=textOf(h.render());
      if(options.pending) assert.match(text, /불러오는 중/);
      else if(options.error) {
        assert.match(text, /목록 오류/);
        h.context.error=null; h.context.rows=[];
        h.find(n=>n.type === "button" && textOf(n)==="다시 시도")[0].props.onClick();
        h.render(); await new Promise(resolve=>setImmediate(resolve));
        assert.match(textOf(h.render()), /아직 공개된 라벨링 항목이 없습니다\./);
      } else if(!options.rows.length) assert.match(text, /아직 공개된 라벨링 항목이 없습니다\./);
      else { assert.equal(h.cards().length,1); assert.equal(h.context.calls.filter(Array.isArray).length,0); }
    });
  }
});

test("the studio mixes published, draft and raw media without requesting private previews publicly", async t => {
  const raw = {id:"[5]_사람·행동/[2]_labeling/실내", title:"실내", status:"unlisted", media_type:"video",
    description:"", seller_name:"", label_type:null, image_count:null, preview_count:0};
  const draft = {...fixtureRows[1],status:"draft",thumbnail:"data:image/jpeg;base64,AA=="};
  const h = await harness(t, { studioRows: [{...fixtureRows[0],status:"published"}, draft, raw] });
  assert.equal(h.summary(), "라벨링 항목 3개");
  assert.deepEqual(h.cards().map(card => elements(card, node => node.props?.["aria-label"] === "사용자에게 공개됨").length), [1,0,0]);
  assert.deepEqual(h.context.calls, [["preview",fixtureRows[0].id,0]]);
  h.search("영상");
  assert.equal(h.cards().length, 1);
  assert.match(textOf(h.cards()[0]), /NAS 영상 원본 · 미등록/);
});

for (const [kind, role] of [["personal", "owner"], ["team", "viewer"], ["team", "editor"], ["team", "admin"], ["team", "owner"]]) {
  test(`${kind} ${role} has no market links in the app sidebar`, async t => {
    const h = await harness(t, { shell: true, kind, role });
    const links = h.find(node => node.props?.className === "sidebar-link");
    assert.deepEqual(links.map(node => node.props.href), ["/projects?ws=71", "/runs?ws=71", "/members?ws=71", "/labeling-work?ws=71"]);
    assert.deepEqual(links.map(textOf), ["프로젝트", "AI 학습", "팀 스페이스", "내 작업"]);
  });
}

const startLinks = h => h.find(node => node.type === "a" && node.props.className?.includes("studio-start"));

test("published studio items show unit prices and pictures left, with a start link that always goes to the app", async t => {
  const rows = [
    { ...fixtureRows[0], price_object: 10, price_empty: 2, remaining: 812 },
    { ...fixtureRows[1], price_object: 1200, price_empty: 3, remaining: 0 },
  ];
  const h = await harness(t, { rows });
  const [first, second] = h.cards();
  assert.match(textOf(first), /객체 1개 10크레딧 · 더 그릴 것 없음 2크레딧/);
  assert.match(textOf(first), /남은 그림 812장/);
  assert.match(textOf(second), /객체 1개 1,200크레딧/);
  assert.match(textOf(second), /남은 그림 없음/);
  // 라벨링 시작은 단추가 아니라 링크 — 카드에는 여전히 단추 · <b> 가 없다
  assert.equal(h.find(node => node.type === "button" || node.type === "b").length, 0);
  // 나누지 않은 주소(dev): 이 주소 안의 라벨링 화면으로
  assert.deepEqual(startLinks(h).map(link => [link.props.href, typeof link.props.onClick]),
    [["/labeling-work/1?ws=71", "function"], ["/labeling-work/2?ws=71", "function"]]);
  assert.equal(startLinks(h)[0].props["aria-label"], `${fixtureRows[0].title} 라벨링 시작`);
  // market 주소: app 주소로 통째로 옮긴다 (로그인 전이면 app 이 로그인으로 보낸다)
  h.context.appUrl = "https://app.example.com/";
  assert.deepEqual(startLinks(h).map(link => [link.props.href, link.props.onClick]),
    [["https://app.example.com/labeling-work/1", undefined], ["https://app.example.com/labeling-work/2", undefined]]);
});

test("admin previews of drafts and unregistered NAS folders get no start link", async t => {
  const raw = {id:"[5]_사람·행동/실내", title:"실내", status:"unlisted", media_type:"image",
    description:"", seller_name:"", label_type:null, image_count:null, preview_count:0};
  const h = await harness(t, { studioRows: [
    {...fixtureRows[0], status:"published", price_object:10, price_empty:2, remaining:5},
    {...fixtureRows[1], status:"draft", price_object:10, price_empty:2, remaining:5}, raw] });
  assert.deepEqual(h.cards().map(card => elements(card, node => node.props?.className?.includes?.("studio-start")).length), [1, 0, 0]);
  assert.deepEqual(h.cards().map(card => /크레딧/.test(textOf(card))), [true, false, false]);
});

test("a list from a server without prices still offers the start link", async t => {
  const h = await harness(t, { rows: [fixtureRows[0]] });
  assert.doesNotMatch(textOf(h.cards()[0]), /크레딧|남은 그림/);
  assert.equal(startLinks(h).length, 1);
});
