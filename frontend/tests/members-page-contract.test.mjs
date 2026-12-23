import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function compile(path, dependencies) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  return moduleUrl(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText.replace(/from "([^"]+)"/g, (_match, name) => `from "${dependencies[name]}"`));
}

test("workspace helpers bind path IDs and send the documented mutation bodies", async (t) => {
  const key = `__membersApi${Math.random().toString(16).slice(2)}`;
  const calls = [];
  globalThis[key] = calls;
  t.after(() => { delete globalThis[key]; });
  const client = moduleUrl(`
    export class ApiError extends Error {}
    export const requestJson = async (path, init) => { globalThis[${JSON.stringify(key)}].push({path,init}); return {}; };
  `);
  const api = await import(await compile("../src/api/workspaces.ts", { "./client": client }));
  await api.createWorkspace("Vision");
  await api.getInvitePreview("abc/def");
  await api.acceptInvite("abc/def");
  await api.removeWorkspaceMember(71, 5);
  await api.renameWorkspace(71, "Renamed");
  await api.leaveWorkspace(71);
  await api.deleteWorkspace(71);
  await api.enableDefaultInvite(71);
  await api.revokeWorkspaceInvite(71, 9);
  assert.deepEqual(calls.map(({ path, init }) => [path, init?.method ?? "GET", init?.body ? JSON.parse(init.body) : null]), [
    ["/api/workspaces", "POST", { name: "Vision" }],
    ["/api/invites/abc%2Fdef", "GET", null], ["/api/invites/abc%2Fdef/accept", "POST", null],
    ["/api/workspaces/71/members/5", "DELETE", null],
    ["/api/workspaces/71", "PATCH", { name: "Renamed" }],
    ["/api/workspaces/71/members/me", "DELETE", null], ["/api/workspaces/71", "DELETE", null],
    ["/api/workspaces/71/invites/default", "PUT", null],
    ["/api/workspaces/71/invites/9", "DELETE", null],
  ]);
  assert.ok(calls.every(({ init }) => init.workspaceId === undefined), "apiFetch captures the active header; management scope remains the path ID");
});

const storeDependencies = moduleUrl(`
  export const useSyncExternalStore = () => {};
  export const requestJson = async () => ({}), invalidateStorageQuotaCache = () => {};
  export const navigateWithinApp = () => {}, clearAuthenticatedResourceCache = () => {};
  export const readStoredString = () => null, writeStoredString = () => {};
`);
const ROLES = (await import(await compile("../src/store/workspace.ts", {
  react: storeDependencies, "../api/client": storeDependencies, "../navigation": storeDependencies,
  "../utils/authenticatedResourceCache": storeDependencies, "../utils/storage": storeDependencies,
}))).WORKSPACE_ROLE_LABELS;
// Both legacy non-owner roles must behave like current team members.
const MEMBER_ROLES = ["owner", "admin", "editor", "viewer"];
const members = MEMBER_ROLES.map((role, index) => ({
  user_id: index + 1, username: role, email: `${role}@example.test`, role, joined_at: "2026-10-01T00:00:00Z",
}));

function elements(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];
}
function textOf(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  return [node.props?.children].flat(Infinity).map(textOf).join("");
}

async function renderHarness(t, { role = "owner", kind = "team", teams = [], component = "MembersPage", respond } = {}) {
  const key = `__membersUI${Math.random().toString(16).slice(2)}`;
  const personal = { id: 8, name: "개인", kind: "personal", role: "owner" };
  const active = kind === "personal" ? personal : { id: 71, name: "Vision", kind, role };
  const context = {
    requests: [], reloads: 0, switched: [], copied: [],
    workspace: { active, items: [personal, ...(kind === "team" ? [active] : []), ...teams], userId: MEMBER_ROLES.indexOf(role) + 1, viewCache: {} },
    members: structuredClone(members), invites: [{ id: 9, role: "editor", expires_at: "2099-10-20T00:00:00Z",
      max_uses: null, uses: 1, created_by: 2, created_at: "2026-10-01T00:00:00Z" }],
  };
  const originalWindow = globalThis.window;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.window = { location: { origin: "https://annodock.test", pathname: "/members" }, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (value) => context.copied.push(value) } } });
  globalThis[key] = context;
  const slots = [];
  const effects = [];
  const cleanups = new Map();
  let index = 0;
  let mounted = false;
  context.react = {
    useState(initial) {
      const slot = index++;
      if (!mounted) slots[slot] = typeof initial === "function" ? initial() : initial;
      return [slots[slot], (value) => { slots[slot] = typeof value === "function" ? value(slots[slot]) : value; }];
    },
    useRef(current) { const slot = index++; if (!mounted) slots[slot] = { current }; return slots[slot]; },
    useEffect(fn, deps) {
      const slot = index++;
      if (!mounted || deps.some((value, offset) => value !== slots[slot]?.[offset])) effects.push(() => {
        cleanups.get(slot)?.(); cleanups.set(slot, fn()); slots[slot] = deps;
      });
    },
    useId() { return `fixture-${index++}`; },
  };
  context.respond = async (path, init) => {
    context.requests.push({ path, init });
    if (respond) return respond(path, init, context);
    if (path.endsWith("/members") && init.method === "GET") return { items: context.members };
    if (path.endsWith("/invites") && init.method === "GET") return context.invites;
    return {};
  };
  const clientModule = moduleUrl(`
    export class ApiError extends Error { constructor(status, message, detail) { super(message); this.status=status; this.detail=detail; } }
    export const requestJson = (path, init) => globalThis[${JSON.stringify(key)}].respond(path, init);
  `);
  const apiModule = await compile("../src/api/workspaces.ts", { "./client": clientModule });
  const stubModule = moduleUrl(`
    const c = globalThis[${JSON.stringify(key)}];
    export const {useState,useRef,useEffect,useId} = c.react;
    export const useWorkspace = () => c.workspace, getWorkspaceSnapshot = () => c.workspace;
    export const reloadWorkspaces = async () => { c.reloads++; if(c.onReload) c.onReload(); };
    export const navigateWithinApp = (...args) => c.switched.push(args);
    export const WORKSPACE_ROLE_LABELS = ${JSON.stringify(ROLES)};
    export const jsx = (type, props) => ({type,props}), jsxs = jsx, Fragment = "fragment";
    export const AppShell = () => {}, Icon = () => {}, NewWorkspaceDialog = () => {};
  `);
  const dependencies = { react: stubModule, "react/jsx-runtime": stubModule,
    "../api/client": clientModule, "../api/workspaces": apiModule,
    "../navigation": stubModule, "../store/workspace": stubModule, "../components/AppShell": stubModule,
    "../components/Icon": stubModule, "./Icon": stubModule,
    "../components/NewWorkspaceDialog": stubModule };
  dependencies["../components/WorkspaceDialog"] = await compile("../src/components/WorkspaceDialog.tsx", dependencies);
  const loaded = await import(await compile("../src/pages/MembersPage.tsx", dependencies));
  const props = { path: "/invites/transient-secret" };
  let previousTeam;
  const render = () => {
    index = 0;
    let tree = loaded[component](props);
    if (component === "MembersPage") {
      const child = tree.props.children;
      const { team } = child.props;
      const key = [team?.id, team?.role].join(":");
      if (key !== previousTeam) {
        cleanups.forEach(cleanup => cleanup?.());
        cleanups.clear();
        mounted = false;
        previousTeam = key;
      }
      tree = child.type(child.props);
    }
    mounted = true;
    effects.splice(0).forEach((effect) => effect());
    return tree;
  };
  t.after(() => {
    cleanups.forEach((cleanup) => cleanup?.());
    globalThis.window = originalWindow;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
    delete globalThis[key];
  });
  render();
  await settle();
  return { context, render, api: await import(clientModule),
    remount() {
      cleanups.forEach((cleanup) => cleanup?.());
      cleanups.clear();
      mounted = false;
      return render();
    },
    find(predicate) { return elements(render()).find(predicate); },
    button(label) { return elements(render()).find((node) => node.type === "button" && textOf(node) === label); },
    text() { return textOf(render()); },
  };
}

for (const role of MEMBER_ROLES) {
  test(`${role} sees the full directory with static owner/member labels and only allowed actions`, async t => {
    const view = await renderHarness(t, { role });
    const owner = role === "owner";
    const rows = elements(view.render()).filter(node => node.type === "tr" && textOf(node).includes("@example.test"));
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map(row => textOf(elements(row).filter(node => node.type === "td")[1])),
      ["소유자", "팀원", "팀원", "팀원"]);
    assert.doesNotMatch(view.text(), /라벨러|보기 전용|관리자/);
    assert.equal(view.find(node => node.type === "select" || node.props.ariaLabel?.endsWith(" 역할")), undefined);
    assert.equal(Boolean(view.button("팀 설정")), owner);
    assert.equal(Boolean(view.button("탈퇴")), !owner);
    assert.equal(Boolean(view.button("철회")), owner);
    assert.equal(view.button("초대 링크 만들기"), undefined);
    assert.equal(view.button("팀 삭제"), undefined);
    const menus = elements(view.render()).filter(node => node.props["aria-haspopup"] === "menu");
    assert.deepEqual(menus.map(node => node.props["aria-label"]), owner ? ["admin 메뉴", "editor 메뉴", "viewer 메뉴"] : []);
    if (owner) view.button("팀 설정").props.onClick();
    assert.equal(Boolean(view.button("저장")), owner);
    assert.equal(Boolean(view.button("팀 삭제")), owner);
    assert.equal(view.find(node => node.type === "input" && node.props.type === "number"), undefined);
    assert.doesNotMatch(view.text(), /소유권 위임|넘기기/);
    assert.equal(view.context.requests.filter(({path}) => path.endsWith("/invites")).length, owner ? 1 : 0);
    assert.equal(view.context.requests.some(({ init }) => init.method !== "GET"), false);
  });
}

test("no teams shows an empty state and performs no member requests", async (t) => {
  const view = await renderHarness(t, { kind: "personal" });
  assert.equal(textOf(view.find(node => node.type === "h1")), "팀 스페이스");
  assert.match(view.text(), /아직 소속된 팀이 없어요.*새 팀을 만들거나 초대 링크로 참여하세요/);
  const actions = view.find(node => node.props.className === "page-head-actions");
  assert.equal(textOf(actions), "새 팀");
  view.button("새 팀").props.onClick();
  const dialog = view.find(node => node.type?.name === "NewWorkspaceDialog");
  assert.equal(view.context.requests.length, 0);
  view.context.workspace.items.push({ id: 99, kind: "team", name: "새 그룹", role: "owner" });
  dialog.props.onCreated(99);
  view.render(); await settle();
  assert.match(view.text(), /새 그룹/);
  assert.ok(view.button("팀 설정"));
  assert.deepEqual(view.context.switched, []);
});

const otherTeam = { id: 72, name: "다른 팀", kind: "team", role: "editor" };

test("personal view opens a single team directly and uses its role for access", async t => {
  const view = await renderHarness(t, { kind: "personal", teams: [otherTeam] });
  assert.equal(view.button("다른 팀"), undefined);
  assert.match(view.text(), /다른 팀 · 멤버 4명/);
  assert.equal(view.button("팀 설정"), undefined);
  assert.deepEqual(view.context.requests.map(r => r.path), ["/api/workspaces/72/members"]);
  assert.equal(view.context.workspace.active.kind, "personal");
});

test("team buttons isolate roles, addresses and late responses without switching projects", async t => {
  let release;
  const view = await renderHarness(t, { teams: [otherTeam], respond: (path, init, context) => {
    if (path.endsWith("/invites")) return [{ ...context.invites[0], accept_url: "/invites/owner-only" }];
    if (path.includes("/72/")) return new Promise(resolve => { release = resolve; });
    return { items: context.members };
  } });
  const address = () => view.find(node => node.type?.name === "InviteAddress");
  assert.equal(view.button("Vision").props["aria-pressed"], true);
  assert.equal(address().props.path, "/invites/owner-only");
  view.button("다른 팀").props.onClick();
  assert.doesNotMatch(view.text(), /owner@example.test|팀 설정/);
  assert.equal(address(), undefined);
  assert.equal(view.button("다른 팀").props["aria-pressed"], true);
  assert.equal(view.context.requests.some(r => r.path.endsWith("/72/invites")), false);
  view.button("Vision").props.onClick();
  assert.match(view.text(), /owner@example.test/);
  release({ items: [] });
  await settle();
  assert.equal(address().props.path, "/invites/owner-only");
  assert.match(view.text(), /owner@example.test/);
  assert.equal(view.context.workspace.active.id, 71);
  assert.deepEqual(view.context.switched, []);
  assert.doesNotMatch(JSON.stringify(view.context.workspace.viewCache), /owner-only/);
});

test("personal view uses the selected team's ownership and stays put after leaving another team", async t => {
  const teams = [{ ...otherTeam, role: "owner" }, { ...otherTeam, id: 73, name: "검수", role: "admin" }];
  const view = await renderHarness(t, { kind: "personal", role: "admin", teams });
  view.button("팀 설정").props.onClick();
  view.find(node => node.props?.id === "workspace-team-name").props.onChange({ target: { value: "수정 팀" } });
  view.find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(view.context.requests.at(-1).path, "/api/workspaces/72");
  view.button("검수").props.onClick();
  view.render(); await settle();
  assert.equal(view.context.requests.at(-1).path, "/api/workspaces/73/members");
  assert.equal(view.button("팀 설정"), undefined);
  assert.equal(view.context.requests.some(r => r.path === "/api/workspaces/73/invites"), false);
  view.context.onReload = () => { view.context.workspace.items = view.context.workspace.items.filter(item => item.id !== 73); };
  view.button("탈퇴").props.onClick();
  view.button("확인").props.onClick();
  await settle();
  assert.equal(view.context.requests.at(-1).path, "/api/workspaces/73/members/me");
  assert.equal(view.context.workspace.active.kind, "personal");
  assert.deepEqual(view.context.switched, []);
  assert.match(view.text(), /다른 팀 · 멤버/);
});

test("directory 503 is shown where the member table would be with retry", async (t) => {
  const view = await renderHarness(t, { role: "editor", respond: async () => {
    const error = new Error("directory down"); error.status = 503; throw error;
  } });
  assert.match(view.text(), /멤버 정보를 불러오지 못했어요 — 잠시 뒤 다시 시도/);
  assert.ok(view.button("다시 시도"));
});

test("solo teams show the address once and allow the owner to delete the team", async t => {
  const view = await renderHarness(t, { respond(path, init, context) {
    if (path.endsWith("/members")) return { items: [{ ...context.members[0], username: "owner@example.test" }] };
    return [];
  } });
  assert.equal(view.text().split("owner@example.test").length, 2);
  assert.doesNotMatch(view.text(), /먼저 소유권|만든 사람/);
  view.button("팀 설정").props.onClick();
  assert.equal(view.button("넘기기"), undefined);
  assert.ok(view.button("팀 삭제"));
});

test("an invite displays and copies the complete URL and leaves it selectable on clipboard failure", async t => {
  const view = await renderHarness(t, { component: "InviteAddress" });
  const url = "https://annodock.test/invites/transient-secret";
  assert.equal(textOf(view.find(node => node.type === "code")), url);
  navigator.clipboard.writeText = async () => { throw Error("not allowed"); };
  view.button("복사").props.onClick();
  await settle();
  assert.match(view.text(), /직접 복사/);
  navigator.clipboard.writeText = async value => view.context.copied.push(value);
  view.button("복사").props.onClick();
  await settle();
  assert.deepEqual(view.context.copied, [url]);
  assert.match(view.text(), /복사됨/);
  assert.doesNotMatch(view.text(), /직접 복사/);
});

const intercept = (view, predicate, action) => {
  const original = view.context.respond;
  view.context.respond = async (path, init) => {
    if (!predicate(path, init)) return original(path, init);
    view.context.requests.push({ path, init });
    return action(path, init);
  };
};

test("members and invite metadata render immediately on return and refresh in the background", async (t) => {
  const view = await renderHarness(t);
  view.context.members = view.context.members.slice(0, 3);
  view.context.invites = [];
  assert.match(textOf(view.remount()), /viewer@example.test/);
  assert.doesNotMatch(view.text(), /멤버를 불러오는 중|초대 링크 꺼짐/);
  assert.ok(view.button("철회"));
  await settle();
  assert.doesNotMatch(view.text(), /viewer@example.test/);
  assert.match(view.text(), /초대 링크 꺼짐/);
  assert.equal(view.context.requests.length, 4);
});

test("no empty invite state before resolution and no cached links after access is denied", async (t) => {
  const view = await renderHarness(t);
  intercept(view, (path) => path.endsWith("/invites"), () => { throw new view.api.ApiError(403, "denied"); });
  view.remount();
  await settle();
  assert.equal(view.button("철회"), undefined);
  assert.equal(view.context.workspace.viewCache.teamViews[71].invites, undefined);
  view.context.workspace.viewCache = {};
  const firstPaint = textOf(view.remount());
  assert.doesNotMatch(firstPaint, /초대 링크 꺼짐|owner@example.test|철회/);
  await settle();
  assert.doesNotMatch(view.text(), /초대 링크 꺼짐/);
});

test("a pending refresh cannot restore a revoked invite", async (t) => {
  const view = await renderHarness(t);
  let resolve;
  intercept(view, (path) => path.endsWith("/invites"), () => new Promise((done) => { resolve = done; }));
  view.remount();
  view.button("철회").props.onClick(); view.button("확인").props.onClick();
  await settle();
  resolve(view.context.invites);
  await settle();
  assert.deepEqual(view.context.workspace.viewCache.teamViews[71].invites, []);
  assert.match(view.text(), /초대 링크 꺼짐/);
});

for (const action of ["revoke first", "refresh first"]) {
  test(`remaining invite URLs survive a write during cached refresh (${action})`, async t => {
    const view = await renderHarness(t, { respond: (path, init, context) => {
      if (path.endsWith("/members")) return { items: context.members };
      return [9, 10].map(id => ({ ...context.invites[0], id, accept_url: `/invites/link-${id}` }));
    } });
    const links = () => elements(view.render()).filter(node => node.type?.name === "InviteAddress").map(node => node.props.path);
    let refresh, revoke;
    intercept(view, (path, init) => init.method === "GET" && path.endsWith("/invites"), () =>
      new Promise(done => { refresh = () => done([9, 10].map(id => ({ ...view.context.invites[0], id, accept_url: `/invites/link-${id}` }))); }));
    intercept(view, (path, init) => init.method === "DELETE", () => new Promise(done => { revoke = done; }));
    view.remount();
    assert.deepEqual(links(), []);
    view.button("철회").props.onClick(); view.button("확인").props.onClick();
    if (action === "refresh first") { refresh(); await settle(); revoke(); }
    else { revoke(); await settle(); refresh(); }
    await settle();
    assert.deepEqual(links(), ["/invites/link-10"]);
    assert.doesNotMatch(JSON.stringify(view.context.workspace.viewCache), /accept_url|\/invites\//);
  });
}

test("default and manual links are visible together, and only metadata survives in the cache", async (t) => {
  const view = await renderHarness(t);
  const original = { ...view.context.invites[0], expires_at: null };
  const invite = { ...original, id: 10, expires_at: "2099-10-20T00:00:00Z" };
  view.context.invites = [{ ...invite, accept_url: "/invites/transient-secret" }, { ...original, accept_url: "/invites/automatic" }];
  const links = () => elements(view.render()).filter(node => node.type?.name === "InviteAddress").map(node => node.props.path);
  view.remount();
  await settle();
  assert.match(view.text(), /팀원 · 만료 없음/);
  assert.doesNotMatch(view.text(), /1970|한 번만|초대 링크 만들기|제한 없음|만든 사람/);
  assert.deepEqual(links(), ["/invites/transient-secret", "/invites/automatic"]);
  assert.deepEqual(view.context.workspace.viewCache.teamViews[71].invites, [invite, original]);
  view.button("철회").props.onClick(); view.button("확인").props.onClick();
  await settle();
  assert.deepEqual(links(), ["/invites/automatic"]);
  assert.deepEqual(view.context.workspace.viewCache.teamViews[71].invites, [original]);
  view.context.invites.shift();
  view.remount();
  assert.deepEqual(links(), []);
  await settle();
  assert.deepEqual(links(), ["/invites/automatic"]);
  view.context.workspace.active.role = "editor";
  assert.deepEqual(links(), []);
  await settle();
  assert.equal(view.context.workspace.viewCache.teamViews[71].invites, undefined);
});

test("missing legacy addresses still support revocation without presenting a broken URL", async t => {
  const view = await renderHarness(t, { respond: (path, init, context) => {
    if (path.endsWith("/members")) return { items: context.members };
    return [{ ...context.invites[0], accept_url: null }];
  } });
  assert.ok(view.button("철회"));
  assert.equal(view.find(node => node.type?.name === "InviteAddress"), undefined);
});

test("membership loss discards both lists even if invite metadata arrives later", async (t) => {
  const view = await renderHarness(t);
  intercept(view, (path) => path.endsWith("/members"), () => { throw new view.api.ApiError(404, "missing"); });
  view.remount();
  await settle();
  assert.match(view.text(), /페이지를 찾을 수 없습니다/);
  assert.deepEqual(view.context.workspace.viewCache.teamViews[71], { role: "owner" });
});

function openMemberRemoval(view, name = "viewer") {
  view.find((node) => node.type === "button" && node.props["aria-label"] === `${name} 메뉴`).props.onClick();
  view.button("내보내기").props.onClick();
}

test("removing a member requires confirmation and explains image unassignment", async (t) => {
  const view = await renderHarness(t);
  openMemberRemoval(view);
  assert.match(view.text(), /viewer 님을 내보낼까요\? 작업 중이던 이미지는 다시 미배정이 돼요/);
  assert.equal(view.context.requests.filter(({init}) => init.method === "DELETE").length, 0);
  view.button("취소").props.onClick();
  assert.equal(view.context.requests.filter(({init}) => init.method === "DELETE").length, 0);
  openMemberRemoval(view);
  view.button("확인").props.onClick();
  await settle();
  assert.ok(view.context.requests.some(({path, init}) => path === "/api/workspaces/71/members/4" && init.method === "DELETE"));
  assert.doesNotMatch(view.text(), /viewer@example.test/);
  assert.equal(view.context.workspace.viewCache.teamViews[71].members.some((member) => member.user_id === 4), false);
  assert.deepEqual(view.context.switched, []);
});

test("removing a member replaces the displayed invite address with the reissued one", async (t) => {
  const view = await renderHarness(t);
  const link = { ...view.context.invites[0], expires_at: null, accept_url: "/invites/first" };
  view.context.invites = [link];
  view.remount(); await settle();
  openMemberRemoval(view);
  assert.match(view.text(), /지금 초대 링크로는 더 이상 들어올 수 없어요/);
  view.context.members = view.context.members.filter(member => member.user_id !== 4);
  view.context.invites = [{ ...link, id: 22, accept_url: "/invites/second" }];
  view.button("확인").props.onClick();
  await settle(); view.render(); await settle();
  assert.equal(view.find(node => node.type?.name === "InviteAddress").props.path, "/invites/second");
  assert.doesNotMatch(view.text(), /viewer@example.test/);
});

test("nonowner leave and owner deletion reload then return to the personal workspace", async (t) => {
  for (const [role, label, path] of [["editor", "탈퇴", "/api/workspaces/71/members/me"], ["owner", "팀 삭제", "/api/workspaces/71"]]) {
    await t.test(label, async (t) => {
      const view = await renderHarness(t, { role });
      if (role === "owner") view.button("팀 설정").props.onClick();
      view.button(label).props.onClick();
      view.button("확인").props.onClick();
      await settle();
      assert.ok(view.context.requests.some((request) => request.path === path && request.init.method === "DELETE"));
      assert.equal(view.context.reloads, 1);
      assert.deepEqual(view.context.switched, [["/members", true]]);
    });
  }
});

test("team settings keep name, invite and delete actions without an ownership picker", async (t) => {
  const view = await renderHarness(t);
  view.button("팀 설정").props.onClick();
  const dialog = view.find(node => node.props.title === "팀 설정");
  assert.match(textOf(dialog), /팀 이름.*저장.*기본 초대 링크.*팀 삭제.*닫기/);
  assert.equal(elements(dialog).some(node => node.type === "select"), false);
  assert.doesNotMatch(textOf(dialog), /소유권|넘기기/);
  assert.equal(view.context.requests.some(({ init }) => init.method !== "GET"), false);
});

test("losing ownership clears invite and management controls even for legacy admin payloads", async t => {
  const view = await renderHarness(t);
  view.button("팀 설정").props.onClick();
  assert.ok(view.button("팀 삭제"));
  view.context.workspace.active.role = "admin";
  view.render(); await settle();
  assert.equal(view.button("팀 설정"), undefined);
  assert.equal(view.button("팀 삭제"), undefined);
  assert.equal(view.button("철회"), undefined);
  assert.equal(view.context.workspace.viewCache.teamViews[71].invites, undefined);
  assert.equal(view.context.requests.filter(request => request.path.endsWith("/invites")).length, 1);
});

test("nonempty team deletion stays in the confirmation and displays blocking project names", async (t) => {
  const view = await renderHarness(t);
  intercept(view, (path, init) => path === "/api/workspaces/71" && init.method === "DELETE", () => {
    throw new view.api.ApiError(409, "not empty", { code: "workspace_not_empty", projects: [{ id: 4, name: "Road signs" }, { id: 5, name: "Factory" }] });
  });
  view.button("팀 설정").props.onClick(); view.button("팀 삭제").props.onClick(); view.button("확인").props.onClick();
  await settle();
  assert.match(view.text(), /프로젝트나 학습 기록이 남아 있어 삭제할 수 없어요/);
  assert.match(view.text(), /Road signs/);
  assert.match(view.text(), /Factory/);
  assert.ok(view.button("확인"));
  assert.deepEqual(view.context.switched, []);
  assert.equal(view.context.reloads, 0);
});

for (const [label, projects, runs, expectedItems] of [
  ["retained training runs only", [], [{ id: 42, dataset_name: "Archived road signs" }], ["학습 #42 · Archived road signs"]],
  ["both projects and retained training runs", [{ id: 4, name: "Factory" }], [{ id: 42, dataset_name: "Archived road signs" }], ["Factory", "학습 #42 · Archived road signs"]],
  ["a retained training run without a stored name", [], [{ id: 43, dataset_name: null }], null],
]) {
  test(`nonempty team deletion displays ${label} and keeps the confirmation open`, async (t) => {
    const view = await renderHarness(t);
    intercept(view, (path, init) => path === "/api/workspaces/71" && init.method === "DELETE", () => {
      throw new view.api.ApiError(409, "not empty", { code: "workspace_not_empty", projects, runs });
    });
    view.button("팀 설정").props.onClick(); view.button("팀 삭제").props.onClick();
    view.button("확인").props.onClick();
    await settle();
    assert.equal(textOf(view.find((node) => node.props?.role === "alert")), "프로젝트나 학습 기록이 남아 있어 삭제할 수 없어요");
    const items = elements(view.render()).filter((node) => node.type === "li").map(textOf);
    if (expectedItems) assert.deepEqual(items, expectedItems);
    else {
      assert.equal(items.length, 1);
      assert.match(items[0], /^학습 #43 · \S+/u, "missing dataset names still show a readable fallback after the run ID");
      assert.doesNotMatch(items[0], /\b(?:null|undefined)\b/u);
    }
    assert.ok(view.button("확인"));
    assert.equal(view.button("확인").props.disabled, false);
    assert.equal(view.context.requests.filter(({ init }) => init.method === "DELETE").length, 1);
    assert.deepEqual(view.context.switched, []);
    assert.equal(view.context.reloads, 0);
  });
}

test("missing membership on a mutation falls back to the existing 404 page", async (t) => {
  const view = await renderHarness(t);
  intercept(view, (path, init) => path.endsWith("/members/4") && init.method === "DELETE", () => {
    throw new view.api.ApiError(404, "missing");
  });
  openMemberRemoval(view); view.button("확인").props.onClick();
  await settle();
  assert.match(view.text(), /페이지를 찾을 수 없습니다/);
  assert.doesNotMatch(view.text(), /owner@example.test/);
});

test("revoking an already missing invite removes its row without navigating to 404", async (t) => {
  const view = await renderHarness(t);
  intercept(view, (path, init) => path.endsWith("/invites/9") && init.method === "DELETE", () => {
    throw new view.api.ApiError(404, "missing");
  });
  view.button("철회").props.onClick(); view.button("확인").props.onClick(); await settle();
  assert.equal(view.button("철회"), undefined);
  assert.match(view.text(), /초대 링크 꺼짐/);
  assert.doesNotMatch(view.text(), /페이지를 찾을 수 없습니다/);
});

test("renaming trims the name, blocks whitespace, and refreshes the workspace", async (t) => {
  const view = await renderHarness(t);
  view.button("팀 설정").props.onClick();
  const input = () => view.find((node) => node.type === "input" && node.props.id === "workspace-team-name");
  input().props.onChange({ target: { value: "   " } });
  assert.equal(view.button("저장").props.disabled, true);
  input().props.onChange({ target: { value: "  New team  " } });
  view.find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  const mutation = view.context.requests.find(({init}) => init.method === "PATCH");
  assert.deepEqual(JSON.parse(mutation.init.body), { name: "New team" });
  assert.equal(view.context.reloads, 1);
});

test("settings require confirmation before disabling the default link and refresh after enabling", async t => {
  const view = await renderHarness(t);
  const link = { ...view.context.invites[0], expires_at: null, accept_url: "/invites/first" };
  view.context.invites = [link];
  view.remount(); await settle();
  assert.equal(view.button("철회"), undefined);
  view.button("팀 설정").props.onClick();
  view.button("끄기").props.onClick();
  assert.match(view.text(), /더 이상 팀에 참여할 수 없어요/);
  assert.equal(view.context.requests.some(r => r.init.method !== "GET"), false);
  view.button("확인").props.onClick();
  await settle();
  assert.match(view.text(), /초대 링크 꺼짐/);
  view.button("팀 설정").props.onClick();
  view.context.invites = [{ ...link, id: 22, accept_url: "/invites/second" }];
  view.button("켜기").props.onClick();
  await settle(); view.render(); await settle();
  assert.equal(view.find(node => node.type?.name === "InviteAddress").props.path, "/invites/second");
  assert.deepEqual(view.context.requests.filter(r => r.init.method !== "GET").map(r => [r.init.method, r.path]), [
    ["DELETE", "/api/workspaces/71/invites/9"], ["PUT", "/api/workspaces/71/invites/default"],
  ]);
  assert.doesNotMatch(JSON.stringify(view.context.workspace.viewCache), /accept_url|\/invites\//);
});

test("invite expiry uses calendar days for today, tomorrow, and seven days remaining", async (t) => {
  const NativeDate = Date;
  const now = new NativeDate(2026, 9, 13, 9, 0, 0);
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
    static now() { return now.getTime(); }
  };
  t.after(() => { globalThis.Date = NativeDate; });
  const view = await renderHarness(t, { respond: (path, init, context) => {
    if (path.endsWith("/members")) return { items: context.members };
    return [0, 1, 7].map((days, index) => ({ ...context.invites[0], id: index + 1,
      expires_at: new NativeDate(2026, 9, 13 + days, 23, 0, 0).toISOString() }));
  } });
  assert.match(view.text(), /\(오늘\)/);
  assert.match(view.text(), /\(내일\)/);
  assert.match(view.text(), /\(7일 남음\)/);
});
