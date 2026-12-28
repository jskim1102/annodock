import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const GiB = 1024 ** 3;
const workspaceRows = [
  { id: 82, kind: "team", name: "검수 팀", owner_user_id: 2, member_count: 3,
    bytes_used: 3 * GiB, limit_bytes: 5 * GiB, quota_override: true },
  { id: 71, kind: "personal", name: "Alice 개인", owner_user_id: 1, member_count: 1,
    bytes_used: GiB, limit_bytes: 2 * GiB, quota_override: false },
];
const userRows = [
  { id: 1, email: "alice@example.test", username: "alice", created_at: "2026-10-01T00:00:00Z",
    login_methods: ["password"], bytes_used: GiB, limit_bytes: 2 * GiB,
    workspaces: [{ ...workspaceRows[1], role: "owner" }, { ...workspaceRows[0], role: "editor" }] },
  { id: 2, email: "bob@example.test", username: "bob", created_at: "2026-10-02T00:00:00Z",
    login_methods: [], bytes_used: 0, limit_bytes: 2 * GiB,
    workspaces: [{ ...workspaceRows[0], role: "owner" }] },
];
const overview = { user_count: 2, storage_total_bytes: 4 * GiB };
const ownedTeams = [{ id: 82, name: "검수 팀" }, { id: 93, name: "분석 팀" }];
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return !node || typeof node !== "object" ? [] : [node, ...elements(node.props?.children)];
}
function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node && typeof node === "object" ? textOf(node.props?.children) : "";
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Exercise the real page, local dialogs, effects, and formatting modules.
// Only API responses and the enclosing shell are replaced at the boundary.
async function harness(t, options = {}) {
  const key = `__adminWorkspaces${Math.random().toString(16).slice(2)}`;
  class ApiError extends Error {
    constructor(status, message, detail) { super(message); this.status = status; this.detail = detail; }
  }
  const context = { cachedAdmin: options.cachedAdmin ?? null, ApiError, calls: [], updatesAfterUnmount: 0, users: structuredClone(options.users ?? userRows),
    workspaces: structuredClone(options.workspaces ?? workspaceRows) };
  context.call = async (name, args) => {
    context.calls.push([name, ...args]);
    if (options.api?.[name]) return options.api[name](...args, context);
    if (name === "probeAdminAccess") return true;
    if (name === "getAdminOverview") return overview;
    if (name === "getAdminUsers") return { users: structuredClone(context.users) };
    if (name === "getAdminWorkspaces") return { workspaces: structuredClone(context.workspaces) };
    if (name === "invalidateStorageQuotaCache") return;
    if (["getAdminMarketPreview", "getAdminLabelingPreview"].includes(name)) return new Blob(["preview"], {type:"image/webp"});
    if (name === "getAdminMarketSources") return {sources: []};
    if (name === "getAdminMarketListings") return {fields: [], listings: []};
    if (name === "getAdminLabelingListings") return {listings: []};
    throw new Error(`unexpected API call ${name}`);
  };
  const previousWindow = globalThis.window, previousDocument = globalThis.document;
  const listeners = new Map();
  const browser = {
    location: { origin: "https://annodock.test" }, setTimeout, clearTimeout,
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(callback);
    },
    removeEventListener(name, callback) { listeners.get(name)?.delete(callback); },
  };
  globalThis.window = browser; globalThis.document = browser;
  const frames = new Map(), effects = [];
  let current, cursor = 0, disposed = false;
  const changed = (old, next) => !old || !next || old.length !== next.length
    || next.some((value, index) => !Object.is(value, old[index]));
  const hooks = {
    useState(initial) {
      const frame = current, index = cursor++;
      if (!(index in frame.slots)) frame.slots[index] = typeof initial === "function" ? initial() : initial;
      return [frame.slots[index], value => {
        if (frame.unmounted) { context.updatesAfterUnmount++; return; }
        frame.slots[index] = typeof value === "function" ? value(frame.slots[index]) : value;
      }];
    },
    useRef(value) { return current.slots[cursor++] ??= { current: value }; },
    useEffect(callback, deps) {
      const frame = current, index = cursor++;
      if (changed(frame.slots[index]?.deps, deps)) effects.push(() => {
        frame.cleanups.get(index)?.();
        frame.slots[index] = { deps }; frame.cleanups.set(index, callback());
      });
    },
    useMemo(factory, deps) {
      const index = cursor++;
      if (changed(current.slots[index]?.deps, deps)) current.slots[index] = { value: factory(), deps };
      return current.slots[index].value;
    },
    useCallback(callback, deps) { return hooks.useMemo(() => callback, deps); },
    useId() { return `admin-${cursor++}`; },
  };
  context.hooks = hooks; globalThis[key] = context;
  const cleanup = frame => { frame.unmounted = true; frame.cleanups.forEach(fn => fn?.()); };
  const unmount = () => { disposed = true; frames.forEach(cleanup); frames.clear(); };
  t.after(() => {
    unmount(); globalThis.window = previousWindow; globalThis.document = previousDocument;
    delete globalThis[key];
  });
  const bridge = `const c=globalThis[${JSON.stringify(key)}];`;
  const shared = moduleUrl(`${bridge}
    export const {useState,useRef,useEffect,useMemo,useCallback,useId}=c.hooks;
    export const jsx=(type,props,key)=>({type,props,key}),jsxs=jsx,Fragment="fragment";
    export const useWorkspace=()=>({userId: 1});
    export const WORKSPACE_ROLE_LABELS={owner:"소유자",admin:"관리자",editor:"라벨러",viewer:"보기 전용"};
  `);
  const cache = new Map();
  async function compile(file) {
    if (cache.has(file.href)) return cache.get(file.href);
    const source = await readFile(file, "utf8");
    let javascript = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText;
    for (const match of [...javascript.matchAll(/import\s+([^;]+?)\s+from\s+"([^"]+)";/g)]) {
      const [statement, bindings, dependency] = match;
      const names = bindings.replace(/[{}]/g, "").split(",").map(name => name.trim()).filter(Boolean);
      let dependencyUrl;
      if (["react", "react/jsx-runtime", "../store/workspace"].includes(dependency)) dependencyUrl = shared;
      else if (dependency === "../api/client" || dependency === "../utils/adminAccess") {
        dependencyUrl = moduleUrl(`${bridge}\n${names.map(name => name === "ApiError"
          ? "export const ApiError=c.ApiError;"
          : name === "cachedAdminAccess" ? "export const cachedAdminAccess=()=>c.cachedAdmin;"
          : `export const ${name}=(...args)=>c.call(${JSON.stringify(name)},args);`).join("\n")}`);
      } else if (dependency.endsWith("/AppShell")) {
        dependencyUrl = moduleUrl("export const AppShell=props=>({type:'app-shell',props});");
      } else if (dependency.endsWith("/MarketSourceViewer")) dependencyUrl = moduleUrl("export const MarketSourceViewer=props=>({type:'source-viewer',props});");
      else if (dependency.endsWith("/Icon")) dependencyUrl = moduleUrl("export const Icon=()=>null;");
      else {
        assert.ok(dependency.startsWith("."), `unmapped dependency ${dependency}`);
        dependencyUrl = await compile(new URL(`${dependency}.ts`, file)).catch(() => compile(new URL(`${dependency}.tsx`, file)));
      }
      javascript = javascript.replace(statement, statement.replace(`"${dependency}"`, `"${dependencyUrl}"`));
    }
    const url = moduleUrl(javascript); cache.set(file.href, url); return url;
  }
  const { AdminMarketPage } = await import(await compile(new URL("../src/pages/AdminPage.tsx", import.meta.url)));
  let seen;
  const evaluate = (component, props, path) => {
    if (!frames.has(path)) frames.set(path, { slots: [], cleanups: new Map(), unmounted: false });
    seen.add(path); current = frames.get(path); cursor = 0;
    return expand(component(props), path);
  };
  const expand = (node, path) => {
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}/${child?.key ?? index}`));
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return evaluate(node.type, node.props, `${path}:${node.type.name}:${node.key ?? ""}`);
    return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}/children`) } };
  };
  const render = () => {
    if (disposed) return null;
    seen = new Set();
    const tree = evaluate(AdminMarketPage, { inspectPath: options.inspectPath, tab: options.tab }, "root");
    for (const [path, frame] of frames) if (!seen.has(path)) { cleanup(frame); frames.delete(path); }
    effects.splice(0).forEach(effect => effect());
    return tree;
  };
  const flush = async () => { for (let turn = 0; turn < 4; turn++) { render(); await new Promise(resolve => setImmediate(resolve)); } };
  render();
  return {
    context, ApiError, render, flush, unmount, text: () => textOf(render()),
    find: predicate => elements(render()).find(predicate),
    button(label, within = render()) {
      const button = elements(within).find(node => node.type === "button" && (node.props["aria-label"] ?? textOf(node).trim()) === label);
      assert.ok(button, `button '${label}' exists`); return button;
    },
  };
}

function rowContaining(h, name) {
  const row = h.find(node => node.type === "tr" && textOf(node).includes(name));
  assert.ok(row, `row '${name}' exists`); return row;
}
async function showWorkspaces(h) { h.button("워크스페이스").props.onClick(); await h.flush(); }
function selectUser(h, email) {
  const checkbox = h.find(node => node.props?.["aria-label"] === `${email} 선택`);
  assert.ok(checkbox); checkbox.props.onClick(); h.render();
}
function submitQuota(h, value) {
  const dialog = h.find(node => node.props?.role === "dialog");
  assert.ok(dialog, "quota dialog exists");
  const input = elements(dialog).find(node => node.type === "input" && node.props.type === "number");
  assert.ok(input); input.props.onChange({ target: { value } });
  const form = h.find(node => node.type === "form");
  assert.ok(form); form.props.onSubmit({ preventDefault() {} });
}
function deletionConfirmation() {
  return { code: "admin-user-delete-confirmation-required", requires_confirmation: true,
    warning: "이 작업은 되돌릴 수 없습니다.", email: "alice@example.test", username: "alice",
    project_count: 1, dataset_count: 2, bytes_used: GiB };
}


const listing={id:1,dataset_id:11,source_folder:'[1]_fire',title:'fire · 박스',field:null,price:null,description:'',status:'draft',seller_name:'AnnoDock',label_type:'bbox',image_count:6602,class_names:['fire'],preview_count:6,updated_at:'2026-11-03T10:00:00Z'};
const labeling={id:1,dataset_id:12,source_folder:'[1]_fire',title:'fire · 라벨링',description:'라벨링 설명',status:'draft',seller_name:'AnnoDock',label_type:'polygon',image_count:1195,preview_count:6,updated_at:listing.updated_at};
const report={bbox:{images:6600,annotations:9802,empty:140,added:100},polygon:{images:277,annotations:742,empty:2,added:20},excluded:Array.from({length:65},(_,i)=>({path:`alone/${i}.jpg`,reason:'no_label'})),issues:[]};
const source={name:'[1]_fire',path:'[1]_fire',registered:true,labeling_label_type:null,last_import:{id:5,kind:'dataset',state:'done',phase:'done',created_at:'2026-11-03T10:00:00Z',report},last_labeling_import:null};
async function market(t,api={}){const h=await harness(t,{api:{getAdminMarketSources:path=>({root:'annodock',sources:path?[]:[source]}),getAdminMarketListings:()=>({fields:["[2]_도로·교통"],listings:[listing]}),getAdminLabelingListings:()=>({listings:[labeling]}),...api}});await h.flush();return h;}
function selectSource(h, name = '[1]_fire') {
  const button = h.find(n => n.type === 'button' && n.props.className === 'nas-folder' && textOf(n) === name);
  assert.ok(button, name);
  button.props.onClick();
  h.render();
}
function tab(h,name){const el=h.find(n=>n.props?.role==='tab'&&textOf(n).startsWith(name));assert.ok(el,name);el.props.onClick();h.render();}
function row(h,title){return h.find(n=>n.type==='tr'&&n.props?.tabIndex===0&&textOf(n).includes(title));}
function open(h,kind='dataset'){tab(h,kind==='dataset'?'데이터셋 마켓':'라벨링 스튜디오');row(h,kind==='dataset'?listing.title:labeling.title).props.onClick();h.render();}
function input(h,id,value){const n=h.find(n=>n.props?.id===id);assert.ok(n,id);n.props.onChange({currentTarget:{value}});h.render();}
function sheet(h){return h.find(n=>n.type==='aside'&&n.props.className==='admin-market-sheet');}

test("only a manual request queues an already published dataset with no model", async t => {
  const existing = { ...listing, status: "published", price: 500, test_state: "unprepared" };
  const h = await market(t, {
    getAdminMarketListings: () => ({ fields: [], listings: [existing] }),
    updateAdminMarketListing: (id, body) => {
      assert.equal(id, existing.id);
      assert.deepEqual(body, { prepare_model: true });
      return { ...existing, test_state: "queued" };
    },
  });
  open(h);
  assert.equal(h.context.calls.some(([name]) => name === "updateAdminMarketListing"), false);
  h.button("학습").props.onClick();
  await h.flush();
  assert.match(h.text(), /학습 대기 중/);
  assert.equal(h.button("학습").props.disabled, true);
  assert.doesNotMatch(h.text(), /모델 학습 요청/);
});

test("published model confirms retraining and switches between save and train", async t => {
  const existing = { ...listing, status: "published", price: 500, test_state: "ready" };
  const calls = [];
  const h = await market(t, {
    getAdminMarketListings: () => ({ fields: [], listings: [existing] }),
    updateAdminMarketListing: (_, body) => {
      calls.push(body);
      return body.prepare_model ? { ...existing, test_state: "running" } : { ...existing, ...body };
    },
  });
  open(h);
  assert.match(h.text(), /준비 완료/);
  window.confirm = () => false;
  h.button("학습").props.onClick();
  assert.equal(calls.length, 0);
  input(h, "amk-price", "600");
  h.button("저장").props.onClick();
  await h.flush();
  assert.equal(calls[0].price, 600);
  window.confirm = () => true;
  h.button("학습").props.onClick();
  await h.flush();
  assert.deepEqual(calls[1], { prepare_model: true });
  assert.equal(h.button("학습").props.disabled, true);
});

test('labeling tab lists only registered items with the same filters as the dataset tab', async t => {
  const h = await market(t);
  const chips = () => elements(h.find(n => n.props?.['aria-label'] === '상태')).filter(n => n.type === 'button').map(textOf);
  tab(h,'데이터셋 마켓'); const dataset = chips();
  tab(h,'라벨링 스튜디오');
  assert.deepEqual(chips(), ['전체 1','비공개 1','공개 0']);
  assert.deepEqual(chips(), dataset);
  assert.match(h.text(), /비공개는 손님에게 보이지 않습니다/);
  assert.doesNotMatch(h.text(), /미등록/);
});

test('three tabs show current counts and the selected folder links to the NAS viewer',async t=>{
 const h=await market(t);assert.deepEqual(elements(h.render()).filter(n=>n.props?.role==='tab').map(textOf),['원본 폴더 1','데이터셋 마켓 1','라벨링 스튜디오 1']);
 assert.match(h.text(),/불러올 폴더를 선택하세요/);assert.equal(sheet(h),undefined);
 selectSource(h);
 const link=h.find(n=>n.type==='a' && textOf(n)==='데이터 확인');
 assert.equal(new URL(link.props.href, 'https://annodock.test').searchParams.get('inspect'),source.path);
 assert.doesNotMatch(h.text(),/불러오기 내역/);
 assert.equal(h.context.calls.some(([name])=>['getAdminOverview','getAdminUsers','getAdminWorkspaces'].includes(name)),false);
});
test('NAS folders show a registration check for each actual market destination', async t => {
  let studio = null;
  const h = await market(t, {getAdminMarketSources: () => ({root:'annodock', sources: [
    {...source, name:'old-key', path:'상품'},
    {...source, name:'작업', path:'작업', registered:false, labeling_label_type:'polygon'},
    {...source, name:'양쪽', path:'양쪽', labeling_label_type:'bbox'},
    {...source, name:'빈 폴더', path:'빈 폴더', registered:false, labeling_label_type:studio},
  ]})});
  const mark = name => {
    const button = h.find(n => n.props?.className === 'nas-folder' && n.props.title === name);
    return elements(button).find(n => n.props?.className === 'nas-folder-check')?.props;
  };
  assert.equal(mark('상품')['aria-label'], '데이터셋 마켓 등록됨');
  assert.equal(mark('작업').title, '라벨링 스튜디오 등록됨');
  assert.equal(mark('양쪽').title, '데이터셋 마켓 · 라벨링 스튜디오 등록됨');
  assert.equal(mark('빈 폴더'), undefined);
  studio = 'bbox';
  h.button('새로고침').props.onClick();
  await h.flush();
  assert.equal(mark('빈 폴더').title, '라벨링 스튜디오 등록됨');
});

test('a labeling import says what it left out', async t => {
  const folder = (name, images, excluded = []) => ({...source, name, path:name,
    last_labeling_import:{...source.last_import, id:9, kind:'labeling', label_type:'bbox', report:{...report, excluded, labeling:{images, added:images}}}});
  const h = await market(t, {getAdminMarketSources: path => ({root:'annodock', sources: path ? [] : [folder('빈 결과', 0), folder('정상', 3), folder('종류 다름', 3, [{path:'a.jpg', reason:'label_type_mismatch'}])]})});
  selectSource(h, '빈 결과');
  assert.match(h.text(), /불러온 그림이 없습니다/);
  selectSource(h, '정상');
  assert.doesNotMatch(h.text(), /불러온 그림이 없습니다|불러오지 않았습니다/);
  selectSource(h, '종류 다름');
  assert.match(h.text(), /라벨이 다각형인 그림 1장은 불러오지 않았습니다/);
});

test('NAS selection opens one column at a time and imports only the chosen path', async t => {
  const people = '[5]_사람·행동', branch = '[2]_labeling', leaf = '[1]_휴대폰매장(실내)';
  const dataset = [people, branch, leaf].join('/');
  const folder = path => ({ ...source, name: 'annodock/' + path, path, last_import: null });
  const pending = deferred();
  const tree = { '': [folder(people), folder('다른 분야')], [people]: [folder(people + '/' + branch)],
    [people + '/' + branch]: [folder(dataset)], [dataset]: [] };
  const counts = { [dataset]: 1234 };
  const h = await market(t, {
    getAdminMarketSources: path => path === '다른 분야' ? pending.promise : {root: 'annodock', sources: tree[path], image_count: counts[path] ?? 0},
    startAdminMarketImport: name => ({id: 9, kind: 'dataset', source_folder: name, state: 'done'}),
  });
  selectSource(h, '다른 분야');
  selectSource(h, people);
  await h.flush();
  pending.resolve({root:'annodock', sources:[folder('다른 분야/늦은 응답')]});
  await h.flush();
  assert.doesNotMatch(h.text(), /늦은 응답/);
  for (const name of [branch, leaf]) { selectSource(h, name); await h.flush(); }
  assert.match(h.text(), /데이터 1,234개/);
  assert.ok(h.text().includes('annodock/' + dataset));
  const inspection=h.find(n=>n.type==='a' && textOf(n)==='데이터 확인');
  assert.equal(new URL(inspection.props.href,'https://annodock.test').searchParams.get('inspect'),dataset);
  assert.equal(h.context.calls.some(([name]) => name.startsWith('startAdmin')), false);
  h.button('데이터셋 마켓으로 불러오기').props.onClick({ stopPropagation() {} });
  await h.flush();
  assert.deepEqual(h.context.calls.find(([name]) => name === 'startAdminMarketImport').slice(1), ['annodock/' + dataset]);
  h.button('annodock').props.onClick(); h.render();
  assert.match(h.text(), /불러올 폴더를 선택하세요/);
  assert.doesNotMatch(h.text(), /휴대폰매장/);
});

test('there is no open datasets tab and the arrow keys wrap across the three tabs',async t=>{
 const h=await market(t);const tabs=()=>elements(h.render()).filter(n=>n.props?.role==='tab');const selected=()=>tabs().filter(n=>String(n.props['aria-selected'])==='true').map(textOf);
 assert.doesNotMatch(h.text(),/오픈 데이터셋/);tab(h,'라벨링 스튜디오');
 const key=(index,name)=>{tabs()[index].props.onKeyDown({key:name,preventDefault(){}});h.render();};
 key(2,'ArrowRight');assert.deepEqual(selected(),['원본 폴더 1']);key(0,'ArrowLeft');assert.deepEqual(selected(),['라벨링 스튜디오 1']);
 key(2,'Home');assert.deepEqual(selected(),['원본 폴더 1']);key(0,'End');assert.deepEqual(selected(),['라벨링 스튜디오 1']);
});
test('a false admin verdict hides the market and performs no catalog calls',async t=>{
 const h=await market(t,{probeAdminAccess:()=>false});
 assert.match(h.text(),/페이지를 찾을 수 없습니다/);assert.equal(h.find(n=>n.type==='app-shell'),undefined);assert.equal(h.context.calls.some(([n])=>n==='getAdminMarketSources'),false);
});
test('late access verdict never updates an unmounted page',async t=>{const d=deferred();const h=await market(t,{probeAdminAccess:()=>d.promise});assert.equal(h.render(),null);h.unmount();d.resolve(overview);await h.flush();assert.equal(h.context.updatesAfterUnmount,0);});
test('access errors retain the market management heading',async t=>{const h=await market(t,{probeAdminAccess:()=>{throw {unavailable:true};}});assert.match(h.text(),/마켓 관리 정보를 불러오지 못했습니다/);assert.equal(h.find(n=>n.type==='h1').props.children,'마켓 관리');});
test('each tab handles loading, failed fetch and an empty list independently',async t=>{
 const d=deferred();const h=await market(t,{getAdminMarketSources:()=>d.promise,getAdminMarketListings:()=>{throw Error('상품 오류');},getAdminLabelingListings:()=>({listings:[]})});
 assert.equal(String(h.find(n=>n.props?.className==='nas-column').props['aria-busy']),'true');d.resolve({sources:[]});await h.flush();assert.match(h.text(),/NAS에 원본 폴더가 없습니다/);
 tab(h,'데이터셋 마켓');assert.match(h.text(),/상품 오류/);assert.ok(h.button('다시 시도'));tab(h,'라벨링 스튜디오');assert.match(h.text(),/아직 라벨링 항목이 없습니다/);
});
test('dataset import starts directly, replaces buttons with progress, and persists after refresh',async t=>{
 const job={id:7,kind:'dataset',state:'running',phase:'classifying',report:null,progress:{processed:4,total:10}};
 const h=await market(t,{startAdminMarketImport:()=>job,getAdminMarketImport:()=>job});selectSource(h);h.button('데이터셋 마켓으로 불러오기').props.onClick({stopPropagation(){}});await h.flush();
 assert.match(h.text(),/그림과 라벨 확인/);assert.match(h.text(),/4 \/ 10/);assert.equal(sheet(h),undefined);
 assert.equal(h.context.calls.filter(c=>c[0]==='startAdminMarketImport').length,1);
});
test('terminal job refreshes all three lists before polling stops',async t=>{
 let reads=0;const h=await market(t,{getAdminMarketSources:()=>({sources:[reads?source:{...source,last_import:{id:7,kind:'dataset',state:'running'}}]}),getAdminMarketListings:()=>{reads++;return {fields:[],listings:[listing]};},getAdminMarketImport:()=>({id:7,kind:'dataset',state:'done',report})});
 await h.flush();assert.ok(h.context.calls.filter(c=>c[0]==='getAdminMarketSources').length>=2);assert.ok(h.context.calls.filter(c=>c[0]==='getAdminLabelingListings').length>=2);
});
test('folder progress and the inspection link both remain available with a zero-total copy',async t=>{
 const job={...source.last_import,state:'running',phase:'copying',report:null,progress:{processed:0,total:0}};
 const h=await market(t,{getAdminMarketSources:()=>({sources:[{...source,last_import:job}]}),getAdminMarketImport:()=>job});
 selectSource(h);assert.match(h.text(),/데이터셋 마켓으로 불러오는 중/);
 assert.ok(h.find(n=>n.type==='a' && textOf(n)==='데이터 확인'));
 assert.ok(h.find(n=>n.props?.className==='bar is-waiting'));
});
test('labeling dialog chooses polygon, says existing labels come along and confirms once',async t=>{
 const job={id:8,kind:'labeling',label_type:'polygon',state:'running',phase:'classifying'};
 const h=await market(t,{getAdminLabelingListings:()=>({listings:[]}),startAdminLabelingImport:(name,type)=>{assert.equal(type,'polygon');return job;},getAdminMarketImport:()=>job});
 selectSource(h);h.button('라벨링 스튜디오로 불러오기').props.onClick({stopPropagation(){}});h.render();
 assert.equal(textOf(h.find(n=>n.props?.id==='amk-dialog-title')),'라벨링 스튜디오로 불러오기');
 assert.match(h.text(),/이미 있는 라벨도 함께/);
 h.button('다각형').props.onClick();h.render();h.button('불러오기').props.onClick();await h.flush();assert.match(h.text(),/라벨링 스튜디오로 불러오는 중/);assert.ok(h.find(n=>n.props?.className==='bar is-waiting'));assert.equal(h.find(n=>n.props?.role==='dialog'),undefined);
});
test('existing labeling kind is locked and reimport submits its original type',async t=>{
 const h=await market(t,{startAdminLabelingImport:(name,type)=>{assert.equal(type,'polygon');return {id:9,kind:'labeling',state:'queued',label_type:type};},getAdminMarketImport:()=>({id:9,kind:'labeling',state:'running'})});
 selectSource(h);h.button('라벨링 스튜디오로 불러오기').props.onClick({stopPropagation(){}});h.render();assert.match(h.text(),/다각형 · 이미 정해짐/);h.button('새 그림 불러오기').props.onClick();await h.flush();
 assert.equal(h.context.calls.filter(c=>c[0]==='startAdminLabelingImport').length,1);
});
test('labeling confirmation can be cancelled without starting a job',async t=>{const h=await market(t);selectSource(h);h.button('라벨링 스튜디오로 불러오기').props.onClick({stopPropagation(){}});h.render();h.button('취소').props.onClick();assert.equal(h.find(n=>n.props?.role==='dialog'),undefined);assert.equal(h.context.calls.some(c=>c[0]==='startAdminLabelingImport'),false);});
test('source failure still permits listing edits',async t=>{
 const h=await market(t,{getAdminMarketSources:()=>{throw new Error('원본 설정 없음');}});assert.match(h.text(),/원본 설정 없음/);open(h);assert.ok(sheet(h));
});
test('failed import shows its detail on the selected folder',async t=>{const h=await market(t,{getAdminMarketSources:()=>({sources:[{...source,last_import:{...source.last_import,state:'failed',error:'가져오기 실패'}}]})});selectSource(h);assert.match(h.text(),/가져오기 실패/);});
test('status filters count all rows and can show an empty filtered state',async t=>{const h=await market(t);tab(h,'데이터셋 마켓');h.button('공개 0').props.onClick();h.render();assert.match(h.text(),/이 상태의 상품이 없습니다/);h.button('전체 1').props.onClick();assert.ok(row(h,listing.title));});
test('admin draft previews fetch all six positions from the admin API',async t=>{const h=await market(t);open(h);await h.flush();const calls=h.context.calls.filter(c=>c[0]==='getAdminMarketPreview');assert.deepEqual([...new Set(calls.map(c=>c[2]))].sort(),[0,1,2,3,4,5]);assert.equal(h.context.calls.some(c=>c[0]==='getMarketPreview'),false);});
test('dataset preview photos draw boxes and polygons over the photo; labeling previews draw none',async t=>{
 const labels={classes:[{id:0,name:'fire',color:'#EF4444'}],images:[
  {width:640,height:512,shapes:[{class_id:0,cx:.5,cy:.5,w:.2,h:.4,points:null}]},
  {width:640,height:512,shapes:[{class_id:1,cx:.2,cy:.2,w:.2,h:.2,points:[.1,.1,.3,.1,.2,.3]}]}]};
 const asked=[];const h=await market(t,{getAdminMarketPreviewLabels:id=>{asked.push(id);return labels;}});open(h);await h.flush();
 const near=(a,b)=>a.length===b.length&&a.every((v,i)=>Math.abs(v-b[i])<1e-6);
 const svgs=elements(h.render()).filter(n=>n.type==='svg'&&n.props.className==='preview-labels');
 assert.equal(svgs.length,2);assert.equal(svgs[0].props.viewBox,'0 0 640 512');assert.equal(svgs[0].props.preserveAspectRatio,'xMidYMid slice');
 const rect=elements(svgs[0]).find(n=>n.type==='rect'&&n.props.stroke==='#EF4444');assert.ok(near([rect.props.x,rect.props.y,rect.props.width,rect.props.height],[256,153.6,128,204.8]));
 assert.equal(rect.props.fill,'#EF4444');assert.ok(rect.props.fillOpacity>0&&rect.props.fillOpacity<1);assert.ok(rect.props.strokeWidth>0&&rect.props.strokeWidth<=2,'a thin line over the fill');
 assert.equal(elements(svgs[0]).filter(n=>n.type==='rect').length,2,'a dark halo sits under each colored box');
 const polygon=elements(svgs[1]).find(n=>n.type==='polygon'&&n.props.stroke==='#f59e0b');assert.ok(near(polygon.props.points.split(/[ ,]/).map(Number),[64,51.2,192,51.2,128,153.6]));
 assert.equal(polygon.props.fill,'#f59e0b');assert.ok(polygon.props.fillOpacity>0&&polygon.props.fillOpacity<1);
 assert.deepEqual(asked,[listing.id]);
 h.button('닫기').props.onClick();h.render();open(h,'labeling');await h.flush();
 assert.equal(elements(h.render()).some(n=>n.type==='svg'&&n.props.className==='preview-labels'),false);assert.deepEqual(asked,[listing.id]);
});
test('dataset edits update the customer preview, save and publish then unpublish as draft',async t=>{
 const calls=[];const h=await market(t,{updateAdminMarketListing:(id,body)=>{calls.push(body);return {...listing,...body,updated_at:String(calls.length)};}});open(h);
 assert.ok(h.button('저장').props.disabled);input(h,'amk-title','수정 제목');input(h,'amk-price','890000');
 assert.equal(h.find(n=>n.props?.id==='amk-description'),undefined);assert.doesNotMatch(textOf(sheet(h)),/라벨 종류|원본 라벨 그대로/);
 assert.match(textOf(h.find(n=>n.props?.className==='admin-market-customer')),/수정 제목.*89만 원/);
 h.button('저장하고 공개').props.onClick();await h.flush();assert.equal(calls[0].status,'published');assert.equal(calls[0].price,890000);assert.match(h.text(),/공개했습니다/);
 h.button('비공개로 전환').props.onClick();await h.flush();assert.equal(calls[1].status,'draft');assert.ok(sheet(h));
});
test('deleting a dataset listing asks first, then removes it and closes the sheet',async t=>{
 const ids=[];let gone=false;const h=await market(t,{deleteAdminMarketListing:id=>{ids.push(id);gone=true;},getAdminMarketListings:()=>({fields:[],listings:gone?[]:[listing]})});open(h);
 const confirmRow=()=>h.find(n=>n.props?.className==='admin-market-discard');
 h.button('삭제').props.onClick();h.render();assert.match(textOf(confirmRow()),/6,602장을 삭제합니다/);assert.deepEqual(ids,[]);
 h.button('취소',confirmRow()).props.onClick();h.render();assert.equal(confirmRow(),undefined);assert.deepEqual(ids,[]);
 h.button('삭제').props.onClick();h.render();h.button('삭제',confirmRow()).props.onClick();await h.flush();
 assert.deepEqual(ids,[listing.id]);assert.equal(sheet(h),undefined);assert.equal(row(h,listing.title),undefined);
});
test('failed delete keeps the listing and shows the error',async t=>{
 const h=await market(t,{deleteAdminMarketListing:()=>{throw Error('삭제 실패');}});open(h);
 h.button('삭제').props.onClick();h.render();h.button('삭제',h.find(n=>n.props?.className==='admin-market-discard')).props.onClick();await h.flush();
 assert.ok(sheet(h));assert.match(h.text(),/삭제 실패/);assert.equal(h.find(n=>n.props?.className==='admin-market-discard'),undefined);
});
test('labeling items have no delete button',async t=>{const h=await market(t);open(h,'labeling');assert.equal(elements(h.render()).some(n=>n.type==='button'&&textOf(n).trim()==='삭제'),false);});
for(const [value,message] of [['','제목과 가격'],['-1','가격은 0 이상의 정수'],['1.5','가격은 0 이상의 정수']])test(`invalid dataset price '${value}' prevents publication`,async t=>{const h=await market(t);open(h);input(h,'amk-price',value);h.button('저장하고 공개').props.onClick();await h.flush();assert.match(h.text(),new RegExp(message));assert.equal(h.context.calls.some(c=>c[0]==='updateAdminMarketListing'),false);});
test('labeling editor excludes price and field, publishes title and description only',async t=>{
 const calls=[];const h=await market(t,{updateAdminLabelingListing:(id,body)=>{calls.push(body);return {...labeling,...body};}});open(h,'labeling');await h.flush();assert.equal(h.find(n=>n.props?.id==='amk-price'),undefined);assert.equal(h.find(n=>n.props?.id==='amk-field'),undefined);
 input(h,'amk-title',' 새 제목 ');input(h,'amk-description','새 설명');h.button('저장하고 공개').props.onClick();await h.flush();assert.deepEqual(calls,[{title:'새 제목',description:'새 설명',status:'published'}]);assert.ok(h.context.calls.some(c=>c[0]==='getAdminLabelingPreview'));
});
test('dirty close and tab switching require a choice and resume the requested action',async t=>{
 const h=await market(t);open(h);input(h,'amk-title','지키기');h.button('닫기').props.onClick();h.render();assert.match(h.text(),/저장하지 않은 변경이 있습니다/);assert.equal(h.find(n=>n.props?.className==='admin-market-sheet-foot').props.hidden,true);
 h.button('계속 편집').props.onClick();assert.equal(h.find(n=>n.props?.id==='amk-title').props.value,'지키기');tab(h,'라벨링 스튜디오');assert.ok(sheet(h));h.button('버리고 닫기').props.onClick();h.render();assert.equal(sheet(h),undefined);assert.ok(row(h,labeling.title));
});
test('failed save preserves edits and successful save keeps the sheet open',async t=>{let fail=true;const h=await market(t,{updateAdminMarketListing:(id,body)=>{if(fail)throw Error('저장 실패');return {...listing,...body};}});open(h);input(h,'amk-title','보존');h.button('저장').props.onClick();await h.flush();assert.match(h.text(),/저장 실패/);assert.equal(h.find(n=>n.props?.id==='amk-title').props.value,'보존');fail=false;h.button('저장').props.onClick();await h.flush();assert.match(h.text(),/저장했습니다/);assert.ok(sheet(h));});
test('polling does not overwrite an unsaved editor',async t=>{const h=await market(t);open(h);input(h,'amk-title','미저장');h.button('새로고침').props.onClick();await h.flush();assert.equal(h.find(n=>n.props?.id==='amk-title').props.value,'미저장');});
test('keyboard row activation ignores nested controls and opens the focused row',async t=>{const h=await market(t);tab(h,'데이터셋 마켓');const r=row(h,listing.title);const tr={};r.props.onKeyDown({key:'Enter',target:{},currentTarget:tr,preventDefault(){}});assert.equal(sheet(h),undefined);r.props.onKeyDown({key:' ',target:tr,currentTarget:tr,preventDefault(){}});assert.ok(sheet(h));});

test("the inspection screen skips directory and catalog reads", async t => {
  const h = await harness(t, { inspectPath: source.path });
  await h.flush();
  assert.ok(h.find(node => node.type === "source-viewer"));
  assert.deepEqual(h.context.calls.map(([name]) => name), ["probeAdminAccess"]);
});

test("the dataset catalog opens while labeling items are pending", async t => {
  const pending = deferred();
  const h = await market(t, { getAdminLabelingListings: () => pending.promise });
  tab(h, "데이터셋 마켓");
  assert.ok(row(h, listing.title));
  pending.resolve({ listings: [labeling] });
  await h.flush();
  tab(h, "라벨링 스튜디오");
  assert.ok(row(h, labeling.title));
});

test("one failed import read leaves the other job's latest progress visible", async t => {
  const running = { ...source.last_import, state: "running", phase: "copying", report: null };
  const h = await market(t, {
    getAdminMarketSources: path => ({ sources: path ? [] : [
      { ...source, last_import: running },
      { ...source, path: "second", name: "second", last_import: { ...running, id: 15 } },
    ] }),
    getAdminMarketImport: id => {
      if (id === 15) throw new Error("작업 상태 조회 오류");
      return { ...running, progress: { processed: 6, total: 11 } };
    },
  });
  selectSource(h);
  assert.match(h.text(), /작업 상태 조회 오류/);
  assert.match(h.text(), /6 \/ 11/);
});

const priced = { ...labeling, price_object: 10, price_empty: 2, remaining: 812, classes: [{ class_id: 0, name: 'fire' }, { class_id: 1, name: 'smoke' }] };
const classForm = h => h.find(n => n.type === 'form' && n.props.className === 'amk-class-add');

test('labeling items edit the two unit prices and send only the ones that changed', async t => {
  const calls = [];
  const h = await market(t, { getAdminLabelingListings: () => ({ listings: [priced] }),
    updateAdminLabelingListing: (id, body) => { calls.push(body); return { ...priced, ...body }; } });
  open(h, 'labeling'); await h.flush();
  assert.equal(h.find(n => n.props?.id === 'amk-price-object').props.value, '10');
  assert.equal(h.find(n => n.props?.id === 'amk-price-empty').props.value, '2');
  assert.match(textOf(sheet(h)), /객체 1개 10크레딧 · 더 그릴 것 없음 2크레딧/);
  input(h, 'amk-price-object', '15');
  h.button('저장').props.onClick(); await h.flush();
  assert.deepEqual(calls, [{ title: labeling.title, description: labeling.description, status: 'draft', price_object: 15 }]);
  for (const value of ['', '-1', '1.5', '열']) {
    input(h, 'amk-price-empty', value);
    h.button('저장').props.onClick(); await h.flush();
    assert.match(h.text(), /단가는 0 이상의 정수로 입력해 주세요/, value);
  }
  assert.equal(calls.length, 1);
});

test('a labeling item without classes cannot be published until a class is added', async t => {
  const h = await market(t, { getAdminLabelingListings: () => ({ listings: [{ ...priced, classes: [] }] }),
    addAdminLabelingClass: (id, name, c) => { if (name === 'fire') throw new c.ApiError(409, '이미 있는 이름'); return { classes: [{ class_id: 0, name }] }; } });
  open(h, 'labeling'); await h.flush();
  const publish = () => h.button('저장하고 공개');
  assert.equal(publish().props.disabled, true);
  assert.equal(publish().props['aria-describedby'], 'amk-class-reason');
  assert.match(textOf(sheet(h)), /클래스가 하나도 없어 공개할 수 없습니다/);
  assert.equal(h.button('클래스 더하기').props.disabled, true);
  input(h, 'amk-class-name', 'fire');
  classForm(h).props.onSubmit({ preventDefault() {} }); await h.flush();
  assert.match(h.text(), /같은 이름의 클래스가 이미 있습니다/);
  input(h, 'amk-class-name', ' helmet ');
  classForm(h).props.onSubmit({ preventDefault() {} }); await h.flush();
  assert.deepEqual(h.context.calls.filter(c => c[0] === 'addAdminLabelingClass').map(c => c.slice(1)), [[1, 'fire'], [1, 'helmet']]);
  assert.equal(publish().props.disabled, false);
  assert.doesNotMatch(textOf(sheet(h)), /공개할 수 없습니다/);
  assert.match(textOf(sheet(h)), /참여자가 고를 클래스 1개/);
  assert.equal(h.find(n => n.props?.id === 'amk-class-name').props.value, '');
});

test('market management opens the labeling review screen next to it', async t => {
  const h = await market(t);
  assert.equal(h.find(n => n.type === 'a' && textOf(n) === '라벨링 검수').props.href, '/admin/labeling-review');
});

test("a product with a model opens its training result from the row without opening the editor", async t => {
  const trained = { ...listing, id: 2, title: "학습한 상품", status: "published", has_test_model: true, test_state: "ready" };
  const training = { ...listing, id: 3, title: "처음 학습 중", status: "published", has_test_model: false, test_state: "running" };
  const untrained = { ...listing, has_test_model: false, test_state: "unprepared" };
  const h = await market(t, { getAdminMarketListings: () => ({ fields: [], listings: [trained, training, untrained] }) });
  tab(h, "데이터셋 마켓");
  const result = title => elements(row(h, title)).find(n => n.type === "a");
  assert.equal(result(trained.title).props.href, "/admin/market/training/2");
  assert.equal(result(training.title).props.href, "/admin/market/training/3");
  assert.equal(result(untrained.title), undefined);
  assert.deepEqual(elements(h.find(n => n.type === "thead")).filter(n => n.type === "th").map(textOf).slice(-3), ["출처 폴더", "학습 결과", "수정"]);
  // The row itself opens the editor; the result link must not.
  let stopped = false;
  result(trained.title).props.onClick({ stopPropagation() { stopped = true; }, defaultPrevented: true, button: 1 });
  assert.ok(stopped);
  assert.equal(sheet(h), undefined);
  tab(h, "라벨링 스튜디오");
  assert.ok(!elements(h.find(n => n.type === "thead")).some(n => textOf(n) === "학습 결과"));
});

test("returning from a training result opens the dataset tab", async t => {
  const h = await harness(t, { tab: "dataset" });
  await h.flush();
  assert.equal(h.find(n => n.props?.role === "tab" && n.props["aria-selected"]).props.id, "amk-tab-dataset");
});
