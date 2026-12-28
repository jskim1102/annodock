import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const fields = ["전체", "[1]_산업·안전", "[2]_도로·교통", "[3]_해양·조선", "[5]_사람·행동", "[10]_빈 분류"];
const titles = [
  "공장 화재·연기 감지", "물류센터 지게차·작업자", "야간 교차로 차량·보행자",
  "금속 부품 표면 결함", "온실 토마토 익은 정도", "택배 허브 상자·송장",
  "야간 공사장 차량·작업자", "하역장 적재칸·팔레트 영역", "도심 도로 차량 통행량",
];
const fixtureRows = titles.map((title, i) => ({ id: i + 1, title,
  field: ["[1]_산업·안전", "[3]_해양·조선", "[2]_도로·교통", "[3]_해양·조선", "[5]_사람·행동", "[3]_해양·조선", "[1]_산업·안전", "[3]_해양·조선", "[2]_도로·교통"][i],
  image_count: [2400, 5840, 7200, 2600, 3400, 2900, 2100, 1800, 4300][i],
  label_type: ["polygon", "bbox", "bbox", "polygon", "polygon", "bbox", "bbox", "polygon", "bbox"][i],
  price: [89, 129, 149, 109, 119, 59, 49, 69, 89][i] * 10000,
  class_names: ["flame smoke", "forklift person pallet box", "car bus person", "part scratch dent",
    "ripe unripe leaf", "parcel label damaged", "truck person cone", "truck_bed pallet zone", "car person"][i].split(" "),
  seller_name: "AnnoDock", description: "", preview_count: 6,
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

async function harness(t, { shell = false, admin = false, kind = "team", role = "editor", rows = fixtureRows, storeRows, error = null, pending = false } = {}) {
  const key = `__market${Math.random().toString(16).slice(2)}`;
  const slots = [], effects = [], cleanups = new Map();
  let index = 0;
  const context = {
    calls: [], rows, storeRows, fields: fields.slice(1), error, pending,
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
    export const getStoreCatalog = async () => {
      if (h.storeRows instanceof Error) throw h.storeRows;
      return h.storeRows ? {fields:h.fields,listings:h.storeRows} : null;
    };
    export const getMarketListings = async () => { h.calls.push("list"); if(h.pending) return new Promise(()=>{}); if(h.error) throw new Error(h.error); return {fields:h.fields,listings:h.rows}; };
    export const getMarketPreview = async (id,n) => { h.calls.push(["preview",id,n]); return new Blob(["preview"],{type:"image/webp"}); };
    export const getMarketCover = async id => { h.calls.push(["cover",id]); return new Blob(["cover"],{type:"image/jpeg"}); };
    export const jsx = (type, props) => ({ type, props }), jsxs = jsx, Fragment = "fragment";
    export const AppShell = () => {}, Icon = () => {}, ThemeToggle = () => {}, WorkspaceSwitcher = () => {};
    export const MarketPreviewDialog = props => ({ type: "market-preview-dialog", props });
    export const useAuthSession = () => h.session, useWorkspace = () => h.workspace, getActiveWorkspaceId = () => h.workspace.active?.id ?? null;
    export const appHref = path => path + "?ws=" + h.workspace.active.id;
    export const canLeave = () => true, followAppLink = () => {}, getCachedStorageQuota = () => null, cachedAdminAccess = () => ${admin};
    export const probeAdminAccess = async () => ${admin}, resetAdminProbe = () => {};
    export const getStorageQuota = async () => ({ used_bytes: 0, limit_bytes: 1024 }), resetStorageQuotaCache = () => {};
    export const getRuns = async () => ({ total: 0 });
    export const STORAGE_QUOTA_INVALIDATED_EVENT = "quota", logoutCurrentSession = async () => {};
    export const getAccountPresentation = () => ({ label: "Test", initials: "T" }), formatBytes = String;
  `);
  const path = shell ? "../src/components/AppShell.tsx" : "../src/pages/MarketPage.tsx";
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const options = { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
  const hook = await readFile(new URL("../src/utils/useMarketCatalog.ts", import.meta.url), "utf8");
  const hookUrl = moduleUrl(ts.transpileModule(hook, options).outputText.replace('from "react"', `from "${dependency}"`));
  const code = ts.transpileModule(source, options).outputText.replace(/from "([^"]+)"/g, (_, name) =>
    `from "${name.endsWith("/useMarketCatalog") ? hookUrl : dependency}"`);
  const loaded = await import(moduleUrl(code));
  const component = shell ? loaded.AppShell : loaded.MarketPage;
  const render = () => {
    index = 0;
    const tree = component({ active: admin ? "admin" : "market" });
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

// v3: the page head (h1 + summary) replaces the shell's path line, so no breadcrumb is passed.
test("market page uses its shell, page head and actual nine-item total", async t => {
  const h = await harness(t);
  assert.equal(h.render().props.active, "market");
  assert.equal(h.render().props.breadcrumb, undefined);
  assert.equal(h.render().props.mainClassName, "workspace-list market-page");
  assert.equal(textOf(h.find(node => node.type === "h1")[0]), "데이터셋 마켓");
  assert.equal(h.summary(), "등록된 데이터셋 9개");
  assert.deepEqual(h.titles(), titles);
});

test("API cards keep counts, labels, prices and authenticated thumbnails", async t => {
  const h = await harness(t);
  const metadata = ["2,400장 · polygon", "5,840장 · bbox", "7,200장 · bbox", "2,600장 · polygon",
    "3,400장 · polygon", "2,900장 · bbox", "2,100장 · bbox", "1,800장 · polygon", "4,300장 · bbox"];
  const prices = [89, 129, 149, 109, 119, 59, 49, 69, 89];
  for (const [i, card] of h.cards().entries()) {
    assert.ok(textOf(card).includes(metadata[i]));
    assert.equal(textOf(elements(card, node => node.type === "b")[0]), `${prices[i]}만 원`);
    const image = elements(card, node => node.type === "img")[0];
    assert.ok(image);
    assert.match(image.props.src, /^blob:/);
    assert.equal(image.props.alt, "");
    assert.equal(image.props["aria-hidden"], true);

  }
});

test("NAS field chips keep one selection and calculate each category count", async t => {
  const h = await harness(t);
  const chips = () => h.find(node => node.type === "button" && node.props["aria-pressed"] !== undefined);
  const labels = ["전체", "산업·안전", "도로·교통", "해양·조선", "사람·행동", "빈 분류"];
  assert.deepEqual(chips().map(textOf), labels);
  for (const [i, field] of labels.entries()) {
    h.select(field);
    assert.deepEqual(chips().filter(node => node.props["aria-pressed"]).map(textOf), [field]);
    assert.equal(h.cards().length, [9, 2, 2, 4, 1, 0][i]);
    assert.equal(h.summary(), i === 0 ? "등록된 데이터셋 9개" : `${field} 데이터셋 ${h.cards().length}개`);
    assert.equal(chips().flatMap(node => elements(node, child => child.type === "b")).length, 0);
  }
});

test("a card with its own cover shows the cover instead of its first photo", async t => {
  const h = await harness(t, { rows: [{ ...fixtureRows[0], has_cover: true }, { ...fixtureRows[1], has_cover: false }] });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(h.context.calls.filter(call => Array.isArray(call)),
    [["cover", fixtureRows[0].id], ["preview", fixtureRows[1].id, 0]]);
});

// 4차 (lead 2026-12-21): 손님 목록 응답에는 상태가 없다 — 모든 카드가 공개라 초록 체크는 뜻이 없어 그리지 않는다
test("customer cards without a status carry no published badge", async t => {
  const h = await harness(t);
  assert.ok(h.cards().length > 0);
  assert.deepEqual(h.cards().map(card => elements(card, node => node.props?.className?.startsWith?.("market-published")).length),
    h.cards().map(() => 0));
});

test("published store cards carry a green check, drafts an orange one, and private previews stay on the admin response", async t => {
  const thumbnail = "data:image/jpeg;base64,dGVzdA==";
  const h = await harness(t, { storeRows: [
    { ...fixtureRows[0], status: "published" },
    { ...fixtureRows[1], status: "draft", price: null, thumbnail },
    { ...fixtureRows[2], status: "unlisted", id: "[2]_도로·교통/[1]_store/original", image_count: null, price: null, label_type: null, thumbnail },
  ] });
  const cards = h.cards();
  assert.equal(h.summary(), "데이터셋 3개");
  assert.deepEqual(cards.map(card => elements(card, node => node.props?.["aria-label"] === "사용자에게 공개됨").length), [1, 0, 0]);
  assert.deepEqual(cards.map(card => elements(card, node => node.props?.["aria-label"] === "비공개 · 사용자에게 보이지 않음").length), [0, 1, 0]);
  assert.deepEqual(h.context.calls, [["preview", fixtureRows[0].id, 0]]);
  assert.equal(elements(cards[1], node => node.type === "img")[0].props.src, thumbnail);
  assert.match(textOf(cards[1]), /가격 미정/);
  assert.match(textOf(cards[2]), /NAS 원본미등록/);
  // An admin can open registered cards (a draft uses the admin preview), never the unregistered NAS folder.
  assert.deepEqual(cards.map(card => card.props.role ?? null), ["button", "button", null]);
  assert.equal(cards[2].props.onClick, undefined);
  assert.equal(cards[2].props.tabIndex, undefined);
  cards[1].props.onClick({ currentTarget: { focus() {} } });
  assert.equal(h.find(node => node.type?.name === "MarketPreviewDialog")[0].props.target.published, false);
});

test("a NAS failure keeps public cards available and offers a retry", async t => {
  const h = await harness(t, { storeRows: new Error("NAS offline"), rows: fixtureRows.slice(0, 1) });
  assert.deepEqual(h.titles(), [titles[0]]);
  assert.match(textOf(h.find(node => node.props?.role === "alert")[0]), /공개 데이터셋만 표시합니다.*다시 시도/);
});

for (const [query, expected] of [
  ["지게차", [titles[1]]], ["FLAME", [titles[0]]], ["PaLlEt", [titles[1], titles[7]]],
  ["[1]_산업·안전", [titles[0], titles[6]]], ["AnnoDock", []],
]) {
  test(`search immediately matches title, class or field, not the hidden seller: ${query}`, async t => {
    const h = await harness(t);
    h.search(query);
    assert.deepEqual(h.titles(), expected);
    assert.equal(h.summary(), `‘${query}’ 검색 결과 ${expected.length}개`);
  });
}

test("search and field selection intersect, with search summary taking priority until cleared", async t => {
  const h = await harness(t);
  h.search("person");
  assert.equal(h.cards().length, 4);
  h.select("도로·교통");
  assert.deepEqual(h.titles(), [titles[2], titles[8]]);
  assert.equal(h.summary(), "‘person’ 검색 결과 2개");
  h.search("  bus  ");
  assert.deepEqual(h.titles(), [titles[2]]);
  assert.equal(h.summary(), "‘bus’ 검색 결과 1개");
  h.search("");
  assert.equal(h.summary(), "도로·교통 데이터셋 2개");
  h.search("   ");
  assert.equal(h.summary(), "도로·교통 데이터셋 2개");
  h.select("전체");
  assert.equal(h.summary(), "등록된 데이터셋 9개");
});

test("empty intersections retain the empty grid and recover when the search is cleared", async t => {
  const h = await harness(t);
  const empty = () => h.find(node => node.props?.className === "empty market-empty")[0];
  h.select("사람·행동");
  h.search("forklift");
  assert.deepEqual(h.cards(), []);
  assert.equal(h.find(node => node.props?.className === "market-grid").length, 1);
  assert.equal(h.summary(), "‘forklift’ 검색 결과 0개");
  assert.equal(textOf(empty()), "검색 결과가 없어요");
  assert.ok(!empty().props.hidden);
  h.search("");
  assert.deepEqual(h.titles(), [titles[4]]);
  assert.ok(!empty() || empty().props.hidden);
});

test("a published card opens its labeled preview; the card holds no inner controls or seller", async t => {
  const h = await harness(t);
  const dialog = () => h.find(node => node.type?.name === "MarketPreviewDialog")[0];
  for (const card of h.cards()) {
    assert.equal(card.props.role, "button");
    assert.equal(card.props.tabIndex, 0);
    assert.equal(elements(card.props.children, node => ["a", "button"].includes(node.type) || node.props?.onClick).length, 0);
  }
  assert.equal(dialog(), undefined);
  const focused = [];
  h.cards()[2].props.onClick({ currentTarget: { focus: () => focused.push("card") } });
  assert.deepEqual(dialog().props.target, { id: 3, title: titles[2], published: true, price: 1490000, meta: "7,200장 · bbox · 149만 원" });
  dialog().props.onClose();
  assert.equal(dialog(), undefined);
  assert.deepEqual(focused, ["card"]);
  let prevented = false;
  h.cards()[0].props.onKeyDown({ key: "Enter", preventDefault: () => { prevented = true; }, currentTarget: { focus() {} } });
  assert.equal(prevented, true);
  assert.equal(dialog().props.target.id, 1);
  assert.doesNotMatch(textOf(h.render()), /flame|forklift|truck_bed/);
  assert.doesNotMatch(textOf(h.render()), /AnnoDock/);
});

test("search, filter group and grid expose their accessible names", async t => {
  const h = await harness(t);
  assert.equal(textOf(h.find(node => node.props?.className === "sr-only")[0]), "데이터셋 검색");
  const input = h.find(node => node.type === "input")[0];
  assert.equal(input.props.placeholder, undefined);
  assert.equal(input.props.autoComplete, "off");
  assert.equal(h.find(node => node.props?.role === "group")[0].props["aria-label"], "분야");
  assert.equal(h.find(node => node.props?.className === "market-grid")[0].props["aria-label"], "데이터셋 목록");
});

for (const [kind, role] of [["personal", "owner"], ["team", "viewer"], ["team", "editor"], ["team", "admin"], ["team", "owner"]]) {
  test(`${kind} ${role} has no market link in the app sidebar`, async t => {
    const h = await harness(t, { shell: true, kind, role });
    const links = h.find(node => node.props?.className === "sidebar-link");
    assert.deepEqual(links.map(node => node.props.href), ["/projects?ws=71", "/runs?ws=71", "/members?ws=71", "/labeling-work?ws=71"]);
    const nav = h.find(node => node.type === "nav")[0];
    assert.equal(elements(nav, node => node.type === "hr" || node.props?.role === "separator").length, 0);
  });
}

test("site admin shell adds management links and sends the brand to projects", async t => {
  const h = await harness(t, { shell: true, admin: true });
  assert.deepEqual(h.find(node => node.props?.className === "sidebar-link").map(node => node.props.href), ["/projects?ws=71", "/runs?ws=71", "/members?ws=71", "/labeling-work?ws=71", "/admin?ws=71", "/admin/market?ws=71"]);
  assert.equal(h.find(node => node.props?.className === "sidebar-brand")[0].props.href, "/projects?ws=71");
});

test("the scoped market route resolves to the new page", async () => {
  const source = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("App.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const route = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "matchRoute");
  assert.ok(route);
  const code = ts.transpileModule(`export ${route.getText(parsed)}`, { compilerOptions: {
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const runtime = moduleUrl('export const jsx = (type,props) => ({type,props});');
  const module = await import(moduleUrl(`const MarketPage = "market", NotFound = "not-found";\n${code}`
    .replace(/from "react\/jsx-runtime"/, `from "${runtime}"`)));
  assert.equal(module.matchRoute("/market", new URLSearchParams()).page.type, "market");
  const pages = await readFile(new URL("../src/pages/lazyPages.ts", import.meta.url), "utf8");
  assert.match(pages, /const MarketPage = lazy\(.*import\("\.\/MarketPage"\)/);
});


test("catalog loading, failure, empty data and actual server totals", async t => {
  for (const options of [{pending:true}, {error:"목록 오류"}, {rows:[]}, {rows:fixtureRows.slice(0,2)}]) {
    await t.test(JSON.stringify(options), async t => {
      const h=await harness(t, options);
      assert.equal(h.context.calls.filter(c=>c==="list").length, 1);
      const text=textOf(h.render());
      if(options.pending) assert.match(text, /불러오는 중/);
      else if(options.error) assert.match(text, /목록 오류/);
      else if(!options.rows.length) assert.match(text, /아직 등록된 데이터셋이 없습니다/);
      else { assert.equal(h.cards().length,2); assert.match(h.summary(),/2개/); }
    });
  }
});

test("visible cards share four slots and filtered queued cards skip the request", async t => {
  const original = globalThis.IntersectionObserver;
  let notify;
  globalThis.IntersectionObserver = class {
    constructor(callback) { notify = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  t.after(() => {
    if (original === undefined) delete globalThis.IntersectionObserver;
    else globalThis.IntersectionObserver = original;
  });
  const h = await harness(t);
  const cards = h.cards();
  const targets = cards.map(card => {
    const target = {};
    card.props.ref(target);
    return target;
  });
  const reads = () => h.context.calls.filter(Array.isArray).map(call => call[1]);
  assert.deepEqual(reads(), []);
  notify(targets.slice(0, 6).map(target => ({ target, isIntersecting: true })));
  assert.deepEqual(reads(), [1, 2, 3, 4]);
  cards[4].props.ref(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads(), [1, 2, 3, 4, 6]);
  notify([{ target: targets[0], isIntersecting: true }]);
  assert.deepEqual(reads(), [1, 2, 3, 4, 6]);
});

test("cards use supplied thumbnails and covers can exist without sample images", async t => {
  const h = await harness(t, { rows: [
    { ...fixtureRows[0], thumbnail: "data:image/webp;base64,AA==" },
    { ...fixtureRows[1], has_cover: true, preview_count: 0 },
  ] });
  assert.deepEqual(h.context.calls.filter(Array.isArray), [["cover", 2]]);
});
