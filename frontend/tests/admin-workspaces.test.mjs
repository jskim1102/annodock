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
    if (name === "updateAdminUserQuota" || name === "updateAdminWorkspaceQuota") {
      const [id, limit] = args;
      const personal = name === "updateAdminUserQuota";
      if (personal) context.users.find(user => user.id === id).limit_bytes = limit;
      for (const row of [...context.workspaces, ...context.users.flatMap(user => user.workspaces)]) {
        if (personal ? row.kind === "personal" && row.owner_user_id === id : row.id === id) {
          row.limit_bytes = limit;
          row.quota_override = true;
        }
      }
      return personal ? { user_id: id, limit_bytes: limit } : { workspace_id: id, limit_bytes: limit };
    }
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
    export const WORKSPACE_ROLE_LABELS={owner:"소유자",admin:"팀원",editor:"팀원",viewer:"팀원"};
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
  const { AdminPage } = await import(await compile(new URL("../src/pages/AdminPage.tsx", import.meta.url)));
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
    const tree = evaluate(AdminPage, {}, "root");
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
      const button = elements(within).find(node => node.type === "button" && textOf(node).trim() === label);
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

test("pending and denied admin probes keep workspace management hidden", async t => {
  const pending = deferred();
  const h = await harness(t, { api: { probeAdminAccess: () => pending.promise } });
  assert.equal(h.render(), null);
  assert.deepEqual(h.context.calls.map(([name]) => name), ["probeAdminAccess"]);
  pending.resolve(false); await h.flush();
  assert.match(h.text(), /페이지를 찾을 수 없습니다/);
  assert.equal(h.find(node => node.type === "app-shell"), undefined);
  assert.equal(h.context.calls.some(([name]) => name === "getAdminWorkspaces"), false);
});

test("a server 404 keeps admin user and workspace tables hidden", async t => {
  const h = await harness(t, { api: { getAdminUsers: (_signal, c) => { throw new c.ApiError(404, "Not Found"); } } });
  await h.flush();
  assert.match(h.text(), /페이지를 찾을 수 없습니다/);
  assert.equal(h.find(node => node.type === "table"), undefined);
  assert.equal(h.find(node => node.type === "app-shell"), undefined);
});

test("directory 503 shows its error without invented usage values", async t => {
  const h = await harness(t, { api: { getAdminUsers: (_signal, c) => { throw new c.ApiError(503, "인증 디렉터리를 불러올 수 없습니다."); } } });
  await h.flush();
  assert.match(h.text(), /인증 디렉터리를 불러올 수 없습니다/);
  assert.equal(h.find(node => node.type === "table"), undefined);
  assert.equal(h.find(node => node.type === "h1")?.props.children, "계정 관리");
});

test("unknown load failures use the approved account-management wording", async t => {
  const h = await harness(t, { api: { getAdminUsers: () => { throw { unavailable: true }; } } });
  await h.flush();
  assert.match(h.text(), /계정 관리 정보를 불러오지 못했습니다\./);
  assert.equal(h.find(node => node.type === "h1")?.props.children, "계정 관리");
});

test("account search restricts select-all and clears hidden deletion targets", async t => {
  const h = await harness(t);
  await h.flush();
  const control = label => h.find(node => node.props?.["aria-label"] === label);
  const filter = value => {
    h.find(node => node.props?.type === "search").props.onChange({ target: { value } });
    h.render();
  };
  selectUser(h, "alice@example.test");
  filter("BOB@");
  assert.equal(control("alice@example.test 선택"), undefined);
  assert.equal(control("선택한 사용자 삭제").props.disabled, true);
  control("전체 사용자 선택").props.onClick();
  h.render();
  assert.equal(control("bob@example.test 선택").props["aria-checked"], true);
  filter("");
  assert.equal(control("선택한 사용자 삭제").props.disabled, true);
  await showWorkspaces(h);
  filter("bob@");
  assert.match(h.text(), /검수 팀/);
  assert.doesNotMatch(h.text(), /Alice 개인/);
});

test("user usage excludes all teams and each membership lists its own usage", async t => {
  const h = await harness(t); await h.flush();
  assert.equal(h.find(node => node.type === "h1")?.props.children, "계정 관리");
  const seg = h.find(node => String(node.props?.className).split(" ").includes("seg"));
  assert.ok(seg, "approved segmented view control exists");
  h.button("사용자", seg); h.button("워크스페이스", seg);
  assert.equal(elements(seg).filter(node => node.type === "button").length, 2);
  assert.doesNotMatch(h.text(), /마켓 데이터/);
  assert.equal(h.context.calls.some(([name]) => name.startsWith("getAdminMarket")), false);
  const row = rowContaining(h, "alice@example.test");
  assert.match(h.text(), /개인 사용량.*개인 할당 용량/);
  assert.match(textOf(rowContaining(h, "bob@example.test")), /0 B.*2\.0 GB/);
  assert.match(textOf(row), /1\.0 GB/);
  assert.doesNotMatch(textOf(row), /4\.0 GB/, "membership totals must not replace personal usage");
  const toggle = elements(row).find(node => node.type === "button" && node.props["aria-expanded"] !== undefined);
  assert.ok(toggle, "user exposes an accessible membership expander");
  assert.equal(toggle.props["aria-expanded"], false);
  toggle.props.onClick(); h.render();
  const subrows = elements(h.render()).filter(node => String(node.props?.className).split(" ").includes("subrow"));
  assert.ok(subrows.length > 0);
  assert.match(textOf(subrows), /Alice 개인.*개인.*소유자.*1\.0 GB.*2\.0 GB/);
  assert.match(textOf(subrows), /검수 팀.*팀.*팀원.*3\.0 GB.*5\.0 GB/);
  const opened = elements(rowContaining(h, "alice@example.test")).find(node => node.type === "button" && node.props["aria-expanded"] === true);
  assert.ok(opened); opened.props.onClick(); h.render();
  assert.equal(h.find(node => String(node.props?.className).split(" ").includes("subrow")), undefined);
});

test("workspace mode lists owners by email, physical usage, member count, and override marker", async t => {
  const h = await harness(t); await h.flush(); await showWorkspaces(h);
  const team = rowContaining(h, "검수 팀"), personal = rowContaining(h, "Alice 개인");
  assert.match(textOf(team), /검수 팀.*팀.*bob@example\.test.*3.*3\.0 GB.*5\.0 GB\s*\*/);
  assert.match(textOf(personal), /Alice 개인.*개인.*alice@example\.test.*1.*1\.0 GB.*2\.0 GB/);
  assert.doesNotMatch(textOf(personal), /\*/);
  const rows = elements(h.render()).filter(node => node.type === "tr" && /검수 팀|Alice 개인/.test(textOf(node)));
  assert.deepEqual(rows.map(row => textOf(row).includes("검수 팀") ? 82 : 71), [82, 71]);
  assert.ok(h.context.calls.some(([name]) => name === "getAdminWorkspaces"));
});

test("missing workspace owner and capacity values render em dashes", async t => {
  const h = await harness(t, { workspaces: [{ id: 95, kind: "team", name: "정보 없는 팀",
    owner_user_id: 999, member_count: null, bytes_used: null, limit_bytes: null, quota_override: false }] });
  await h.flush(); await showWorkspaces(h);
  const row = rowContaining(h, "정보 없는 팀");
  const cells = elements(row).filter(node => node.type === "td").map(textOf);
  assert.ok(cells.filter(value => value === "—").length >= 3, "unknown owner/usage/limit remain unknown");
  assert.doesNotMatch(textOf(row), /NaN|undefined|null|0 B/);
});

test("a personal quota change leaves owned teams, memberships and the market untouched", async t => {
  const personal = { ...workspaceRows[1], id: 90, name: "Bob 개인", owner_user_id: 2 };
  const users = structuredClone(userRows);
  users[1].bytes_used += GiB;
  users[1].workspaces.push({ ...personal, role: "owner" });
  const market = { ...personal, id: 91, kind: "team", name: "마켓 원본", limit_bytes: null };
  const h = await harness(t, { users, workspaces: [...workspaceRows, personal, market] });
  await h.flush();
  h.button("변경", rowContaining(h, "bob@example.test")).props.onClick(); h.render();
  const dialog = h.find(node => node.props?.role === "dialog");
  assert.match(textOf(dialog), /개인 할당 용량 변경.*bob.*개인 저장 용량/);
  assert.match(textOf(dialog), /현재 사용량.*1\.0 GB/);
  submitQuota(h, "7.5"); await h.flush();
  assert.deepEqual(h.context.calls.filter(([name]) => name === "updateAdminUserQuota"), [["updateAdminUserQuota", 2, 7.5 * GiB]]);
  assert.equal(h.find(node => node.props?.role === "dialog"), undefined);
  assert.match(textOf(rowContaining(h, "alice@example.test")), /2\.0 GB/);
  assert.match(textOf(rowContaining(h, "bob@example.test")), /7\.5 GB/);
  await showWorkspaces(h);
  assert.doesNotMatch(h.text(), /소유자 계정 한도/);
  assert.match(textOf(rowContaining(h, "검수 팀")), /5\.0 GB\s*\*/);
  assert.match(textOf(rowContaining(h, "Bob 개인")), /7\.5 GB\s*\*/);
  assert.doesNotMatch(textOf(rowContaining(h, "마켓 원본")), /7\.5 GB|변경/);
  assert.match(textOf(rowContaining(h, "Alice 개인")), /2\.0 GB/);
  assert.ok(h.context.calls.some(([name]) => name === "invalidateStorageQuotaCache"));
  for (const api of ["getAdminUsers", "getAdminOverview", "getAdminWorkspaces"]) {
    assert.equal(h.context.calls.filter(([name]) => name === api).length, 1);
  }
  h.button("사용자").props.onClick(); h.render();
  const toggle = h.find(node => node.props?.["aria-expanded"] === false);
  toggle.props.onClick(); h.render();
  assert.match(textOf(rowContaining(h, "검수 팀")), /5\.0 GB/);
});

test("a team quota change targets only the chosen workspace across all memberships", async t => {
  const secondTeam = { ...workspaceRows[0], id: 99, name: "분석 팀", quota_override: false };
  const users = structuredClone(userRows);
  users[1].workspaces.push({ ...secondTeam, role: "owner" });
  const h = await harness(t, { users, workspaces: [...workspaceRows, secondTeam] });
  await h.flush(); await showWorkspaces(h);
  h.button("변경", rowContaining(h, "분석 팀")).props.onClick(); h.render();
  const dialog = h.find(node => node.props?.role === "dialog");
  assert.match(textOf(dialog), /팀 할당 용량 변경.*분석 팀.*현재 사용량.*3\.0 GB.*현재 할당량.*5\.0 GB/);
  submitQuota(h, "2.9"); await h.flush();
  assert.match(h.text(), /현재 팀 사용량보다 낮은 한도/);
  assert.equal(h.button("변경 저장").props.disabled, true);
  assert.equal(h.context.calls.some(([name]) => name.startsWith("updateAdmin")), false);
  submitQuota(h, "3"); await h.flush();
  assert.deepEqual(h.context.calls.filter(([name]) => name.startsWith("updateAdmin")), [
    ["updateAdminWorkspaceQuota", 99, 3 * GiB],
  ]);
  assert.match(textOf(rowContaining(h, "분석 팀")), /3\.0 GB.*3\.0 GB\s*\*/);
  assert.match(textOf(rowContaining(h, "검수 팀")), /3\.0 GB.*5\.0 GB/);
  assert.ok(h.context.calls.some(([name]) => name === "invalidateStorageQuotaCache"));

  h.button("사용자").props.onClick(); h.render();
  for (const row of users) {
    h.find(node => node.props?.["aria-label"] === `${row.email} 워크스페이스`).props.onClick(); h.render();
  }
  assert.match(textOf(rowContaining(h, "분석 팀")), /3\.0 GB.*3\.0 GB/);
  h.button("변경", rowContaining(h, "검수 팀")).props.onClick(); h.render();
  submitQuota(h, "8"); await h.flush();
  const memberships = elements(h.render()).filter(node => node.type === "tr" && textOf(node).includes("검수 팀"));
  assert.equal(memberships.length, 2);
  for (const membership of memberships) assert.match(textOf(membership), /3\.0 GB.*8\.0 GB/);
  assert.match(textOf(rowContaining(h, "분석 팀")), /3\.0 GB.*3\.0 GB/);
  assert.match(textOf(rowContaining(h, "bob@example.test")), /0 B.*2\.0 GB/);
  assert.match(textOf(rowContaining(h, "alice@example.test")), /1\.0 GB.*2\.0 GB/);
  await showWorkspaces(h);
  assert.match(textOf(rowContaining(h, "검수 팀")), /3\.0 GB.*8\.0 GB/);
  assert.equal(h.context.calls.filter(([name]) => name === "getAdminWorkspaces").length, 1);
});

test("concurrent team usage growth shows the server rejection and keeps the draft", async t => {
  const h = await harness(t, { api: { updateAdminWorkspaceQuota: (_id, _limit, c) => {
    throw new c.ApiError(409, "Conflict", { code: "team_limit_below_usage" });
  } } });
  await h.flush(); await showWorkspaces(h);
  h.button("변경", rowContaining(h, "검수 팀")).props.onClick(); h.render();
  submitQuota(h, "4"); await h.flush();
  assert.match(h.text(), /현재 팀 사용량보다 낮은 한도/);
  assert.equal(h.find(node => node.type === "input" && node.props.type === "number")?.props.value, "4");
  assert.match(textOf(rowContaining(h, "검수 팀")), /5\.0 GB/);
  assert.equal(h.context.calls.some(([name]) => name === "invalidateStorageQuotaCache"), false);
});

test("account quota failure keeps the draft and allows a retry", async t => {
  let attempts = 0;
  const h = await harness(t, { api: { updateAdminUserQuota: (id, limit, c) => {
    if (++attempts === 1) throw new c.ApiError(503, "한도 변경을 처리하지 못했습니다.");
    c.users.find(row => row.id === id).limit_bytes = limit;
    return { user_id: id, limit_bytes: limit };
  } } });
  await h.flush();
  h.button("변경", rowContaining(h, "alice@example.test")).props.onClick(); h.render();
  submitQuota(h, "8"); await h.flush();
  assert.match(h.text(), /한도 변경을 처리하지 못했습니다/);
  assert.equal(h.find(node => node.type === "input" && node.props.type === "number")?.props.value, "8");
  submitQuota(h, "8"); await h.flush();
  assert.equal(attempts, 2);
  assert.equal(h.find(node => node.props?.role === "dialog"), undefined);
});

test("leaving the account page stops subsequent confirmed deletions", async t => {
  const pending = deferred();
  const h = await harness(t, { api: { deleteAdminUser: (_id, confirmed, context) => {
    if (!context) throw new confirmed.ApiError(409, "confirmation", deletionConfirmation());
    return pending.promise;
  } } });
  await h.flush();
  selectUser(h, "alice@example.test");
  selectUser(h, "bob@example.test");
  h.find(node => node.props?.["aria-label"] === "선택한 사용자 삭제").props.onClick();
  await h.flush();
  h.button("2명 삭제").props.onClick();
  await h.flush();
  h.unmount();
  pending.resolve();
  await h.flush();
  assert.equal(h.context.calls.filter(([name, , confirmed]) => name === "deleteAdminUser" && confirmed).length, 1);
  assert.equal(h.context.updatesAfterUnmount, 0);
});

for (const confirmed of [false, true]) {
  test(`team owner deletion refusal lists owned teams ${confirmed ? "after confirmation" : "during preflight"}`, async t => {
    const h = await harness(t, { api: { deleteAdminUser: (_id, confirmation, c) => {
      const context = c ?? confirmation;
      const isConfirmed = c ? confirmation : false;
      if (confirmed && !isConfirmed) throw new context.ApiError(409, "confirmation", deletionConfirmation());
      throw new context.ApiError(409, "team owner", { code: "admin-user-team-owner", workspaces: ownedTeams });
    } } });
    await h.flush(); selectUser(h, "alice@example.test");
    h.find(node => node.props?.["aria-label"] === "선택한 사용자 삭제").props.onClick(); await h.flush();
    if (confirmed) { h.button("1명 삭제").props.onClick(); await h.flush(); }
    const dialog = h.find(node => node.props?.role === "dialog" && /삭제할 수 없어요/.test(textOf(node)));
    assert.ok(dialog, "team ownership refusal is an accessible dialog");
    assert.match(textOf(dialog), /alice@example\.test.*아래 팀의 소유자인 동안에는 계정을 삭제할 수 없어요/);
    assert.match(textOf(dialog), /검수 팀/); assert.match(textOf(dialog), /분석 팀/);
    assert.equal(h.context.calls.filter(([name]) => name === "deleteAdminUser").length, confirmed ? 2 : 1);
    h.button("확인", dialog).props.onClick(); await h.flush();
    assert.equal(h.find(node => node.props?.role === "dialog" && /삭제할 수 없어요/.test(textOf(node))), undefined);
    assert.equal(h.find(node => node.props?.["aria-label"] === "alice@example.test 선택")?.props["aria-checked"], true);
  });
}

test("late admin data cannot expose content after the page unmounts", async t => {
  const pending = deferred();
  const h = await harness(t, { api: { getAdminUsers: () => pending.promise } });
  await h.flush(); h.unmount(); pending.resolve({ users: userRows }); await h.flush();
  assert.equal(h.render(), null);
  assert.equal(h.context.updatesAfterUnmount, 0, "the page must discard late data before updating state");
});

test("admin workspace client uses global authenticated endpoints and preserves refusal details", async t => {
  const oldWindow = globalThis.window, oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.window = { location: { origin: "https://annodock.test" }, activeWorkspaceId: 999, setTimeout, clearTimeout };
  globalThis.fetch = async (path, init) => {
    calls.push({ path, init });
    if (init.method === "DELETE") return Response.json({ detail: {
      code: "admin-user-team-owner", workspaces: ownedTeams,
    } }, { status: 409 });
    if (path === "/api/admin/users/2/quota") return Response.json({ user_id: 2, limit_bytes: 6 * GiB });
    if (path === "/api/admin/workspaces/82/quota") return Response.json({ workspace_id: 82, limit_bytes: 7 * GiB });
    return Response.json({ workspaces: workspaceRows });
  };
  t.after(() => { globalThis.window = oldWindow; globalThis.fetch = oldFetch; });
  const bridge = moduleUrl(`
    export const getAuthSnapshot=()=>({accessToken:"admin-token"});
    export const getActiveWorkspaceId=()=>window.activeWorkspaceId;
    export const accessRefreshDelay = () => null; export const refreshAuthSession=async()=>{throw new Error("unexpected refresh");};
  `);
  const source = await readFile(new URL("../src/api/client.ts", import.meta.url), "utf8");
  const javascript = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
  } }).outputText.replace(/from "[^"]+"/g, `from "${bridge}"`);
  const api = await import(`${moduleUrl(javascript)}#${Math.random()}`);
  assert.equal(typeof api.getAdminWorkspaces, "function");
  assert.deepEqual(await api.getAdminWorkspaces(), { workspaces: workspaceRows });
  window.activeWorkspaceId = 444;
  await assert.rejects(api.deleteAdminUser(2), error => {
    assert.ok(error instanceof api.ApiError); assert.equal(error.status, 409);
    assert.equal(error.detail.code, "admin-user-team-owner");
    assert.deepEqual(error.detail.workspaces, ownedTeams); return true;
  });
  assert.deepEqual(await api.updateAdminUserQuota(2, 6 * GiB), { user_id: 2, limit_bytes: 6 * GiB });
  assert.deepEqual(await api.updateAdminWorkspaceQuota(82, 7 * GiB), { workspace_id: 82, limit_bytes: 7 * GiB });
  assert.deepEqual(calls.map(({ path, init }) => [path, init.method ?? "GET"]), [
    ["/api/admin/workspaces", "GET"], ["/api/admin/users/2", "DELETE"],
    ["/api/admin/users/2/quota", "PATCH"], ["/api/admin/workspaces/82/quota", "PATCH"],
  ]);
  assert.deepEqual(JSON.parse(calls[2].init.body), { limit_bytes: 6 * GiB });
  assert.deepEqual(JSON.parse(calls[3].init.body), { limit_bytes: 7 * GiB });
  // Global administration targets the URL's resource, independent of the
  // workspace currently open in the administrator's other views.
  for (const { init } of calls) {
    assert.equal(init.headers.has("X-Workspace-Id"), false);
    assert.equal(init.headers.get("Authorization"), "Bearer admin-token");
  }
});

test("returning to account management keeps its shell while fresh statistics load", async t => {
  const pending = deferred();
  const h = await harness(t, {cachedAdmin: true, api: {getAdminOverview: () => pending.promise}});
  assert.equal(h.render().type, "app-shell");
  await h.flush();
  assert.deepEqual(h.context.calls.map(([name]) => name),
    ["probeAdminAccess", "getAdminOverview", "getAdminUsers", "getAdminWorkspaces"]);
  assert.equal(textOf(h.find(node => node.type === "p" && node.props.role === "status")), "불러오는 중…");
  assert.equal(h.find(node => node.type === "table"), undefined);
  pending.resolve(overview);
  await h.flush();
  assert.ok(h.find(node => node.type === "table"));
});

test("a successful personal quota change survives a failed directory refresh and retry only reads", async t => {
  let reads = 0;
  const h = await harness(t, { api: {
    getAdminUsers: (_signal, c) => {
      if (++reads === 2) throw new Error("조회 실패");
      return { users: structuredClone(c.users) };
    },
    updateAdminUserQuota: (id, limit, c) => {
      c.users.find(user => user.id === id).limit_bytes = limit;
      return { user_id: id, limit_bytes: limit };
    },
  } });
  await h.flush();
  h.button("변경", rowContaining(h, "bob@example.test")).props.onClick(); h.render();
  submitQuota(h, "6"); await h.flush();
  assert.equal(h.find(node => node.props?.role === "dialog"), undefined);
  assert.match(textOf(rowContaining(h, "bob@example.test")), /6\.0 GB/);
  assert.match(h.text(), /계정 목록과 통계를 새로고침하지 못했습니다/);
  h.button("다시 시도").props.onClick(); await h.flush();
  assert.equal(reads, 3);
  assert.equal(h.context.calls.filter(([name]) => name === "updateAdminUserQuota").length, 1);
  assert.doesNotMatch(h.text(), /계정 목록과 통계를 새로고침하지 못했습니다/);
});
