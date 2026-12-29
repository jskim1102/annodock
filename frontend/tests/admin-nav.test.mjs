import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const anonymous = { accessToken: null, user: null };
const account = (id) => ({
  accessToken: `access-${id}`,
  user: { id, email: null, username: `user-${id}`, identities: [] },
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Exercise the production TSX and effects, including dependency cleanup and
// rerenders, without adding a DOM or React testing dependency to the project.
async function harness(t, options = {}) {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousFormData = globalThis.FormData;
  const location = new URL(options.path ?? "/", "https://annodock.example");
  const destinations = [];
  const historyCalls = [];
  const scrolls = [];
  function visit(method, path) {
    historyCalls.push([method, path]);
    const url = new URL(path, location.origin);
    Object.assign(window.location, {pathname: url.pathname, search: url.search, hash: url.hash});
  }
  globalThis.window = {
    location: {
      origin: location.origin,
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
      replace: (path) => destinations.push(path),
      assign: (path) => destinations.push(path),
    },
    history: { pushState: (_, __, path) => visit("push", path), replaceState: (_, __, path) => visit("replace", path) },
    scrollTo: (...args) => scrolls.push(args), dispatchEvent: () => true,
    addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout,
  };
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  globalThis.FormData = class {
    constructor(values) { this.values = values; }
    get(name) { return this.values[name] ?? null; }
  };

  const instances = new Map();
  let current;
  let effects = [];
  let dirty = false;
  let disposed = false;
  let updatesAfterUnmount = 0;
  let tree, firstPaint;
  const equalDeps = (left, right) => left !== undefined && right !== undefined
    && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const slot = (initialize) => {
    const index = current.cursor++;
    if (!(index in current.slots)) current.slots[index] = initialize();
    return current.slots[index];
  };
  const hooks = {
    useState(initial) {
      const instance = current;
      const state = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      return [state.value, (update) => {
        if (instance.unmounted) { updatesAfterUnmount += 1; return; }
        const value = typeof update === "function" ? update(state.value) : update;
        if (!Object.is(value, state.value)) { state.value = value; dirty = true; }
      }];
    },
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useRef: (value) => slot(() => ({ current: value })),
    useMemo(callback, dependencies) {
      const state = slot(() => ({}));
      if (!equalDeps(state.dependencies, dependencies)) {
        state.value = callback();
        state.dependencies = dependencies;
      }
      return state.value;
    },
    useCallback: (callback, dependencies) => hooks.useMemo(() => callback, dependencies),
    useEffect(callback, dependencies) {
      const state = slot(() => ({}));
      if (equalDeps(state.dependencies, dependencies)) return;
      state.dependencies = dependencies;
      effects.push(() => { state.cleanup?.(); state.cleanup = callback(); });
    },
  };
  const cleanup = (instance) => {
    instance.unmounted = true;
    instance.slots.forEach((state) => state.cleanup?.());
  };
  function expand(element, path, seen) {
    if (Array.isArray(element)) return element.map((child, index) => expand(child, `${path}.${index}`, seen));
    if (!element || typeof element !== "object") return element;
    if (typeof element.type === "function") {
      let instance = instances.get(path);
      if (instance?.type !== element.type || instance?.key !== element.key) {
        if (instance) cleanup(instance);
        instance = { type: element.type, key: element.key, slots: [], cursor: 0, unmounted: false };
        instances.set(path, instance);
      }
      seen.add(path);
      instance.cursor = 0;
      const previous = current;
      current = instance;
      const result = element.type(element.props);
      current = previous;
      return expand(result, `${path}.${element.type.name}.${element.key ?? ""}.rendered`, seen);
    }
    return { ...element, props: { ...element.props, children: expand(element.props?.children, `${path}.children`, seen) } };
  }

  const key = `__adminNavigation${Math.random().toString(16).slice(2)}`;
  const state = {
    hooks,
    session: options.session ?? account(1),
    authCalls: [], workspaceCalls: [], seenPages: [], quotas: new Map(), meCalls: 0, storageCalls: [],
    profile: options.profile, loadWorkspaces: options.loadWorkspaces, loadQuota: options.loadQuota,
    flushCalls: 0,
    exchange: options.exchange ?? (() => undefined),
    probeCalls: [],
    probe: options.probe ?? (() => {
      if (options.failure === "network") throw new TypeError("network unavailable");
      if (typeof options.failure === "number") throw new state.ApiError(options.failure, "probe failed");
      return options.granted ?? false;
    }),
  };
  state.annotation = {
    boxes: [], saveState: "saved", saveError: null, undoDepth: 0,
    reset() {}, applyChange() {}, undo() {}, retry() {}, resolveConflict() {}, setCatalogVersion() {},
    flush: () => { state.flushCalls += 1; return Promise.resolve(options.flush?.() ?? true); },
  };
  globalThis[key] = state;
  const dependency = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const { useState, useRef, useMemo, useCallback, useEffect, useSyncExternalStore } = h.hooks;
    export const jsx = (type, props, key) => ({ type, props, key }), jsxs = jsx;
    export const Fragment = ({children}) => children, useLayoutEffect = useEffect;
    export const useAuthSession = () => h.session;
    export const getAuthSnapshot = () => h.session;
    export const setAuthSession = (tokens, user) => {
      h.session = { accessToken: tokens.access_token, user };
    };
    export const getCurrentUser = async () => { h.meCalls++; return h.profile ? h.profile() : {id: 1}; };
    export const refreshAuthSession = async () => h.session;
    export const requestJson = async path => {
      h.workspaceCalls.push(path);
      if (h.loadWorkspaces) return h.loadWorkspaces();
      return {items: [{id: 1, kind: "personal", role: "owner", name: "개인"}, {id: 2, kind: "team", role: "editor", name: "팀"}]};
    };
    export const readStoredString = () => null, writeStoredString = () => {};
    export const clearAuthenticatedResourceCache = () => {}, invalidateStorageQuotaCache = () => {
      h.quotas.clear();
      window.dispatchEvent(new Event(STORAGE_QUOTA_INVALIDATED_EVENT));
    };
    export const useTheme = () => ({ theme: "light" });
    export class RecoveryAccountMismatch extends Error {}
    export class AuthApiError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    export const authErrorCode = () => undefined;
    export const login = async (identifier, password) => {
      h.authCalls.push(["login", identifier, password]);
      return { access_token: "login-access" };
    };
    export const establishAuthSession = async (tokens) => {
      h.authCalls.push(["establish", tokens]);
      h.session = { ...h.session, accessToken: tokens.access_token };
    };
    export const exchangeOAuthCodeOnce = async (code) => {
      h.authCalls.push(["exchange", code]);
      await h.exchange();
    };
    export const oauthAuthorizeUrl = () => "/oauth", requestPasswordReset = async () => {},
      resetPassword = async () => {}, signup = async () => {}, resendVerification = async () => {}, verifyEmail = async () => {};
    export class ApiError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    h.ApiError = ApiError;
    export const getAdminAccess = async () => {
      const session = h.session;
      h.probeCalls.push(session);
      return { admin: await h.probe(session) };
    };
    export const getCachedStorageQuota = (_, ws) => h.quotas.get(ws) ?? null;
    export const getRuns = async (...args) => h.getRuns?.(...args) ?? { total: 0 };
    export const getStorageQuota = async (_, ws) => {
      h.storageCalls.push(ws);
      const quota = h.loadQuota ? await h.loadQuota(ws)
        : { used_bytes: ws * 10, limit_bytes: ws * 1024 };
      h.quotas.set(ws, quota);
      return quota;
    };
    export const resetStorageQuotaCache = () => {};
    export const STORAGE_QUOTA_INVALIDATED_EVENT = "storage-quota-invalidated";
    export const logoutCurrentSession = async () => {};
    export const getAccountPresentation = () => ({ label: "test user", initials: "TU" });
    export const formatBytes = (value) => String(value);
    export const Icon = props => jsx("icon", props), ThemeToggle = () => jsx("button", { "aria-label": "테마" }), NewWorkspaceDialog = () => null;
    export const useBboxShortcuts = () => undefined;
    export const useAnnotationEdit = () => h.annotation;
    export const useAuthenticatedObjectUrl = () => ({ url: null });
    export const prepareAuthenticatedImage = async (src) => ({ image: { src }, release() {} });
    export const getDataset = async () => ({ id: 1, name: "empty", image_count: 0, splits: [], project_id: 1, workspace_id: 1, my_role: "owner" });
    export const getWorkspaceMembers = async () => ({ items: [] });
    export const assignImage = async () => {}, claimDatasetImage = async () => {},
      completeImage = async () => {}, uncompleteImage = async () => {}, getImage = async () => {};
    export const EditProjectClassesDialog = () => null, WorkspaceDialog = () => null;
    export const getDatasetClasses = async () => ({ classes: [] });
    export const getProject = async () => ({ name: "project", classes: [] });
    export const getDatasetImages = async () => ({ items: [], total: 0 });
    export const getImageAnnotations = async () => ({ boxes: [] });
    export const imageResourceUrl = () => "", renameDatasetClass = async () => {},
      updateProjectClass = async () => {}, saveImageAnnotations = async () => {},
      prefetchAuthenticatedResource = async () => {}, CLASS_COLOR_PRESETS = [];
    export const BboxCanvas = () => null, ThumbStrip = () => null;
    export const SessionGuard = () => null;
    export const AuthCard = props => jsx("main", { className: "auth-card-screen", children: props.children });
    export const ThemeProvider = ({ children }) => children;
    const page = (name) => () => {
      const workspaceId = h.workspace.getActiveWorkspaceId();
      h.seenPages.push([name, workspaceId]);
      const body = jsx("page", {name, workspaceId});
      return h.shellPages ? jsx(h.AppShell, {active: name === "RunsPage" ? "runs" : "projects",
        trainingActive: name === "RunsPage" ? null : undefined, children: body}, name) : body;
    };
    export const LoginPage = page("LoginPage"), OAuthCallbackPage = page("OAuthCallbackPage"),
      PasswordResetPage = page("PasswordResetPage"), SignupPage = page("SignupPage"), VerifyEmailPage = page("VerifyEmailPage"),
      ProjectsPage = page("ProjectsPage"), RunDetailPage = page("RunDetailPage"), MarketRunPage = page("MarketRunPage"),
      AutoLabelPage = page("AutoLabelPage"), AutoLabelReview = page("AutoLabelReview"),
      RunsPage = page("RunsPage"), TrainPage = page("TrainPage"), UploadPage = page("UploadPage"),
      ViewerPage = page("ViewerPage"), AdminPage = page("AdminPage"), AdminMarketPage = page("AdminMarketPage"),
      InviteAcceptPage = page("InviteAcceptPage"), MembersPage = page("MembersPage"), MarketPage = page("MarketPage"), LabelingMarketPage = page("LabelingMarketPage"), MarketImportPage = page("MarketImportPage"), MarketTestPage = page("MarketTestPage"),
      LabelingWorkPage = page("LabelingWorkPage"), MyWorkPage = page("MyWorkPage"), LabelingReviewPage = page("LabelingReviewPage");
  `);
  let navModule, workspaceModule, switcherModule;
  const compile = async (path, adminModule = dependency, appShellModule = dependency) => {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    return moduleUrl(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText.replace(/from "([^"]+)"/g, (_match, name) => (
      `from "${name.endsWith("/adminAccess") ? adminModule
        : name.endsWith("/AppShell") ? appShellModule : name.endsWith("/navigation") ? navModule
        : name.endsWith("/store/workspace") ? workspaceModule
        : name.endsWith("/WorkspaceSwitcher") ? switcherModule : dependency}"`
    )));
  };
  navModule = (await compile("../src/navigation.ts")) + "#" + key;
  workspaceModule = await compile("../src/store/workspace.ts");
  state.workspace = await import(workspaceModule);
  switcherModule = await compile("../src/components/WorkspaceSwitcher.tsx");
  const adminModule = await compile("../src/utils/adminAccess.ts");
  const appShellModule = await compile("../src/components/AppShell.tsx", adminModule);
  const { AppShell } = await import(appShellModule);
  state.AppShell = AppShell;
  state.shellPages = options.shellPages;
  const { App } = await import(await compile("../src/App.tsx", adminModule, appShellModule));
  let component = options.shell ? AppShell : App;
  let props = options.shell ? { active: options.active ?? "projects", children: "content" } : {};
  if (options.screen === "login" || options.screen === "oauth") {
    const auth = await import(await compile("../src/pages/AuthPages.tsx", adminModule, appShellModule));
    component = options.screen === "login" ? auth.LoginPage : auth.OAuthCallbackPage;
  } else if (options.screen === "viewer") {
    component = (await import(await compile("../src/pages/Viewer.tsx", adminModule, appShellModule))).ViewerPage;
    props = { datasetId: 1 };
  }
  const render = () => {
    if (disposed) return tree;
    let passes = 0;
    do {
      assert.ok(passes++ < 20, "component effects must settle");
      dirty = false;
      effects = [];
      const seen = new Set();
      tree = expand({ type: component, props }, "root", seen);
      if (passes === 1) firstPaint = tree;
      for (const [path, instance] of instances) {
        if (!seen.has(path)) { cleanup(instance); instances.delete(path); }
      }
      effects.forEach((effect) => effect());
    } while (dirty);
    return tree;
  };
  const unmount = () => {
    if (disposed) return;
    disposed = true;
    instances.forEach(cleanup);
  };
  t.after(() => {
    unmount();
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
    globalThis.FormData = previousFormData;
    delete globalThis[key];
  });
  render();
  return {
    historyCalls, scrolls, state, workspace: state.workspace, navigation: await import(navModule),
    destinations, probeCalls: state.probeCalls, authCalls: state.authCalls, render, unmount,
    get flushCalls() { return state.flushCalls; },
    get tree() { return tree; },
    get firstPaint() { return firstPaint; },
    get updatesAfterUnmount() { return updatesAfterUnmount; },
    setSession(session) { state.session = session; render(); },
    async settle() { await new Promise((resolve) => setImmediate(resolve)); render(); },
  };
}

function elements(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap((child) => elements(child, predicate));
  if (!tree || typeof tree !== "object") return [];
  return [...(predicate(tree) ? [tree] : []), ...elements(tree.props?.children, predicate)];
}
const sidebarLinks = (h) => elements(h.tree, (node) => node.props?.className === "sidebar-link").map((node) => node.props.href);
const brandHref = (h) => elements(h.tree, (node) => node.props?.className === "sidebar-brand")[0]?.props.href;
const pageName = (h) => elements(h.tree, (node) => node.type === "page")[0]?.props.name;
const byClass = (h, name) => elements(h.tree, node => node.props?.className === name)[0];
const bodyStatus = h => elements(byClass(h, "shell-main"), node => node.type === "p" && node.props.role === "status")
  .map(node => node.props.children);

test("account and workspace loading retain the sidebar and wait for a scope before loading storage", async t => {
  const profile = deferred(), memberships = deferred();
  const h = await harness(t, {path: "/runs", session: {...account(1), user: null},
    profile: () => profile.promise, loadWorkspaces: () => memberships.promise, shellPages: true});
  assert.deepEqual(bodyStatus(h), ["계정 정보를 불러오는 중…"]);
  assert.ok(byClass(h, "sidebar"));
  assert.equal(byClass(h, "breadcrumbs").props.children, "");
  assert.equal(byClass(h, "ws-switcher").props.disabled, true);
  assert.equal(byClass(h, "ws-role").props.children, "불러오는 중");
  assert.equal(byClass(h, "user-chip").props.disabled, true);
  assert.equal(byClass(h, "user-chip").props["aria-label"], "계정 메뉴");
  assert.equal(byClass(h, "avatar").props.children, "—");
  assert.deepEqual(h.state.workspaceCalls, []);
  assert.deepEqual(h.state.storageCalls, []);

  profile.resolve(account(1).user);
  await h.settle();
  assert.deepEqual(bodyStatus(h), ["워크스페이스를 불러오는 중…"]);
  assert.equal(byClass(h, "ws-switcher").props.disabled, true);
  assert.equal(byClass(h, "user-chip").props.disabled, false);
  assert.equal(byClass(h, "storage-meter").props["aria-label"], "저장공간 정보 없음");
  assert.deepEqual(h.state.storageCalls, []);
  memberships.resolve({items: [{id: 5, kind: "personal", role: "owner", name: "개인"}]});
  await h.settle();
  assert.equal(pageName(h), "RunsPage");
  assert.equal(byClass(h, "ws-name").props.children, "개인");
  assert.deepEqual(h.state.storageCalls, [5]);
});

test("a profile error exposes logout and retry inside the shell", async t => {
  const h = await harness(t, {path: "/runs", session: {...account(1), user: null},
    profile: async () => { throw new Error("계정 오류"); }});
  await h.settle();
  assert.equal(elements(byClass(h, "shell-main"), node => node.props.role === "alert")[0].props.children, "계정 오류");
  assert.equal(byClass(h, "ws-role").props.children, "—");
  assert.equal(byClass(h, "ws-switcher").props.disabled, true);
  const chip = byClass(h, "user-chip");
  assert.equal(chip.props.disabled, false);
  assert.equal(chip.props["aria-label"], "계정 메뉴");
  assert.equal(chip.props.children[1].props.children, "—");
  chip.props.onClick();
  h.render();
  assert.equal(elements(h.tree, node => node.props.role === "menuitem")[0].props.children, "로그아웃");
  h.state.profile = async () => account(1).user;
  elements(byClass(h, "shell-main"), node => node.type === "button" && node.props.type === "button")[0].props.onClick();
  h.render();
  assert.deepEqual(bodyStatus(h), ["계정 정보를 불러오는 중…"]);
  assert.deepEqual(h.state.storageCalls, []);
  await h.settle();
  await h.settle();
  assert.equal(pageName(h), "RunsPage");
});

test("a mounted shell clears the previous workspace's quota on the first render after a switch", async t => {
  const h = await harness(t, {shell: true});
  await h.workspace.initializeWorkspaces(1);
  h.render();
  await h.settle();
  assert.equal(byClass(h, "storage-meter").props["aria-label"], "개인 사용량 10 / 1024");
  h.workspace.switchWorkspace(2);
  h.render();
  assert.equal(byClass({tree: h.firstPaint}, "storage-meter").props["aria-label"], "팀 사용량 정보 없음");
  await h.settle();
  assert.equal(byClass(h, "storage-meter").props["aria-label"], "팀 사용량 20 / 2048");
  assert.ok(byClass(h, "bar"));
});

test("team usage and the team limit stay visible across ownership changes", async t => {
  let role = "owner";
  const pending = deferred();
  const h = await harness(t, {
    shell: true,
    loadWorkspaces: () => ({ items: [{ id: 2, kind: "team", role, name: "팀" }] }),
    loadQuota: () => role === "owner" ? { used_bytes: 20, limit_bytes: 100 } : pending.promise,
  });
  const events = new EventTarget();
  window.addEventListener = events.addEventListener.bind(events);
  window.removeEventListener = events.removeEventListener.bind(events);
  window.dispatchEvent = events.dispatchEvent.bind(events);
  await h.workspace.initializeWorkspaces(1, "2");
  h.render();
  await h.settle();
  assert.equal(byClass(h, "storage-meter").props["aria-label"], "팀 사용량 20 / 100");
  assert.equal(byClass(h, "bar").props.children.props.style.width, "20%");
  assert.equal(byClass(h, "sidebar-storage").props.children.length, 2, "one label and one meter");
  role = "admin";
  await h.workspace.reloadWorkspaces();
  h.render();
  assert.deepEqual(h.state.storageCalls, [2, 2]);
  assert.equal(byClass({tree: h.firstPaint}, "storage-meter").props["aria-label"], "팀 사용량 정보 없음");
  pending.resolve({ used_bytes: 22, limit_bytes: 100 });
  await h.settle();
  assert.equal(byClass(h, "storage-meter").props["aria-label"], "팀 사용량 22 / 100");
  assert.equal(byClass(h, "bar").props.children.props.style.width, "22%");
});

test("a catalog without a quota shows local usage without a percentage or synthetic limit", async t => {
  const h = await harness(t, { shell: true, loadQuota: () => ({ used_bytes: 97, limit_bytes: null }) });
  await h.workspace.initializeWorkspaces(1, "2");
  h.render();
  await h.settle();
  assert.equal(byClass(h, "storage-meter").props["aria-label"], "팀 사용량 97");
  assert.doesNotMatch(JSON.stringify(byClass(h, "sidebar-storage")), /%|NaN/);
  assert.equal(byClass(h, "bar"), undefined);
});

test("the sidebar follows training activity and discards late results from another workspace", async t => {
  const h = await harness(t, { shell: true, active: "members" });
  const badge = () => byClass(h, "tag sidebar-training-status");
  const late = deferred();
  let refresh, signal, result = { total: 1 };
  window.setTimeout = callback => { refresh = callback; return 1; };
  h.state.getRuns = (group, offset, limit, request) => {
    assert.deepEqual([group, offset, limit], ["running", 0, 1]);
    signal = request;
    return result;
  };
  await h.workspace.initializeWorkspaces(1);
  h.render();
  await h.settle();
  assert.equal(badge().props.children[1], "진행 중");
  result = { total: 0 };
  await refresh();
  h.render();
  assert.equal(badge(), undefined);
  result = late.promise;
  const pending = refresh();
  const previous = signal;
  result = { total: 0 };
  h.workspace.switchWorkspace(2);
  h.render();
  assert.ok(previous.aborted);
  late.resolve({ total: 1 });
  await pending;
  await h.settle();
  assert.equal(badge(), undefined);
  assert.equal(h.updatesAfterUnmount, 0);
});

test("a sidebar switch keeps the last confirmed badge through loading and transient errors", async t => {
  const h = await harness(t, { path: "/members", shellPages: true });
  const badge = tree => byClass({ tree }, "tag sidebar-training-status");
  h.state.getRuns = async () => ({ total: 1 });
  await h.settle();
  await h.settle();
  assert.ok(badge(h.tree));
  h.navigation.navigateWithinApp("/runs");
  h.render();
  assert.ok(badge(h.firstPaint));
  h.state.getRuns = async () => { throw new TypeError("offline"); };
  h.navigation.navigateWithinApp("/projects");
  h.render();
  assert.ok(badge(h.firstPaint));
  await h.settle();
  assert.ok(badge(h.tree));
  h.state.getRuns = async () => ({ total: 0 });
  h.navigation.navigateWithinApp("/members");
  h.render();
  assert.ok(badge(h.firstPaint));
  await h.settle();
  assert.equal(badge(h.tree), undefined);
});

test("known workspace navigation mounts only the new scope and an unknown link waits for membership", async t => {
  const h = await harness(t, {path: "/runs?ws=1", shellPages: true});
  await h.settle();
  assert.equal(pageName(h), "RunsPage");
  h.state.seenPages.length = 0;
  h.workspace.switchWorkspace(2);
  h.render();
  assert.equal(byClass(h, "ws-name").props.children, "팀");
  assert.equal(pageName(h), "ProjectsPage");
  assert.ok(h.state.seenPages.every(([name, ws]) => name === "ProjectsPage" && ws === 2));
  assert.deepEqual(h.state.workspaceCalls, ["/api/workspaces"]);
  h.state.seenPages.length = 0;
  h.navigation.navigateWithinApp("/members?ws=1");
  h.render();
  assert.equal(pageName(h), "MembersPage");
  assert.ok(h.state.seenPages.every(([name, ws]) => name === "MembersPage" && ws === 1));
  assert.equal(byClass(h, "toast workspace-toast").props.children[0], "개인 워크스페이스로 전환됨");
  assert.deepEqual(h.state.workspaceCalls, ["/api/workspaces"]);

  const lookup = deferred();
  h.state.loadWorkspaces = () => lookup.promise;
  h.navigation.navigateWithinApp("/runs?ws=99");
  h.render();
  assert.equal(pageName(h), undefined);
  assert.deepEqual(bodyStatus(h), ["워크스페이스를 불러오는 중…"]);
  assert.deepEqual(h.state.workspaceCalls, ["/api/workspaces", "/api/workspaces"]);
  lookup.resolve({items: []});
  await h.settle();
  assert.ok(byClass(h, "not-found"));
  assert.equal(byClass(h, "sidebar"), undefined);
});

test("denied administration routes and missing routes render identical loading and 404 screens", async t => {
  let reference;
  for (const path of ["/missing", "/admin", "/admin/market"]) {
    await t.test(path, async t => {
      const verdict = deferred(), memberships = deferred();
      const h = await harness(t, {path, probe: () => verdict.promise, loadWorkspaces: () => memberships.promise});
      const frames = [JSON.stringify(h.tree)];
      assert.deepEqual(bodyStatus(h), ["계정 정보를 불러오는 중…"]);
      memberships.resolve({items: [{id: 1, kind: "personal", role: "owner", name: "개인"}]});
      await h.settle();
      assert.deepEqual(sidebarLinks(h), []);
      frames.push(JSON.stringify(h.tree));
      verdict.resolve(false);
      await h.settle();
      assert.ok(byClass(h, "not-found"));
      assert.equal(byClass(h, "sidebar"), undefined);
      frames.push(JSON.stringify(h.tree));
      if (reference) assert.deepEqual(frames, reference);
      else reference = frames;
    });
  }
});

for (const [active, granted, expected] of [["admin", true, ["/market"]], ["admin-market", true, ["/market"]], ["runs", true, []], ["admin", false, []]]) {
  test(`the market link is only in the header of admin pages: ${active}, admin ${granted}`, async t => {
    const h = await harness(t, { shell: true, active, granted });
    await h.settle();
    const links = elements(byClass(h, "header-actions"), node => node.type === "a");
    assert.deepEqual(links.map(link => link.props.href), expected);
    if (links.length) assert.match(links[0].props.children[0], /마켓 열기/);
  });
}

for (const [active, path] of [["admin", "/admin"], ["admin-market", "/admin/market"], ["labeling-market", "/labeling-market"]]) {
  test(`admin menus keep their order, labels, icons and current location at ${path}`, async t => {
    const h = await harness(t, { shell: true, active, granted: true });
    await h.settle();
    const links = elements(h.tree, node => node.props?.className === "sidebar-link");
    assert.deepEqual(links.map(node => node.props.href), ["/projects", "/runs", "/members", "/labeling-work", "/admin", "/admin/market"]);
    assert.deepEqual(links.map(node => node.props.children.filter(child => typeof child === "string").join("")), ["프로젝트", "AI 학습", "팀 스페이스", "내 작업", "계정 관리", "마켓 관리"]);
    assert.deepEqual(links.map(node => elements(node, child => child.type === "icon")[0].props.name), ["folder", "cpu", "users", "polygon", "user", "store"]);
    assert.deepEqual(links.filter(node => node.props["aria-current"] === "page").map(node => node.props.href), active === "labeling-market" ? [] : [path]);
  });
}

for (const [path, expected] of [["/labeling-market", "LabelingMarketPage"], ["/labeling-market/?ws=1", "LabelingMarketPage"], ["/admin", "AdminPage"], ["/admin/market", "AdminMarketPage"], ["/admin/market/?ws=1", "AdminMarketPage"]]) {
  test(`direct navigation keeps ${path} on its own admin page`, async t => {
    const h = await harness(t, { path, granted: true });
    await h.settle();
    assert.equal(pageName(h), expected);
    assert.deepEqual(h.destinations, []);
  });
}

// A product's training result is an admin screen of its own.
for (const [path, granted, expected] of [
  ["/admin/market/training/15", true, "MarketRunPage"],
  ["/admin/market/training/x", true, undefined],
  ["/admin/market/training/15", false, undefined],
]) {
  test(`${path} ${expected ? "opens" : "does not open"} a product's training result${granted ? "" : " without the admin grant"}`, async t => {
    const h = await harness(t, { path, granted });
    await h.settle();
    assert.equal(pageName(h), expected);
  });
}

// One harness per test: a bought listing's import page is an app route of its own.
for (const [path, expected] of [["/market/import/17", true], ["/market/import", false], ["/market/import/x", false], ["/market/import/17/more", false]]) {
  test(`${path} ${expected ? "opens" : "is not"} the market import page`, async t => {
    const h = await harness(t, { path, granted: false });
    await h.settle();
    assert.equal(pageName(h) === "MarketImportPage", expected);
  });
}

test("the market import page keeps its listing id through login", async t => {
  const h = await harness(t, { path: "/market/import/17", session: anonymous });
  await h.settle();
  assert.deepEqual(h.destinations, ["/login?next=%2Fmarket%2Fimport%2F17"]);
});

test("unauthenticated market management navigation preserves its login destination", async t => {
  const h = await harness(t, { path: "/admin/market", session: anonymous });
  await h.settle();
  assert.deepEqual(h.destinations, ["/login?next=%2Fadmin%2Fmarket"]);
});

test("the sidebar waits without links, then adds the admin links while the brand stays on projects", async (t) => {
  const verdict = deferred();
  const h = await harness(t, { shell: true, probe: () => verdict.promise });
  assert.deepEqual(sidebarLinks(h), []);
  assert.equal(elements(h.tree, node => node.type === "nav")[0].props["aria-busy"], true);
  assert.equal(brandHref(h), "/projects");
  verdict.resolve(true);
  await h.settle();
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work", "/admin", "/admin/market"]);
  assert.equal(brandHref(h), "/projects");
});

test("an authenticated admin root redirects only after the server verdict, without mounting projects", async (t) => {
  const verdict = deferred();
  const h = await harness(t, { probe: () => verdict.promise });
  await h.settle(); // Workspace bootstrap completes independently of the pending admin probe.
  assert.equal(pageName(h), undefined);
  assert.ok(elements(h.tree, node => node.props?.children === "계정 정보를 불러오는 중…").length);
  assert.deepEqual(h.destinations, []);
  verdict.resolve(true);
  await h.settle();
  assert.deepEqual(h.destinations, []);
  assert.deepEqual(h.historyCalls, [["replace", "/admin"]]);
  assert.ok(h.state.seenPages.every(([name]) => name !== "ProjectsPage"));
});

for (const [name, options] of [
  ["a non-admin false verdict", { granted: false }],
  ["a network failure", { failure: "network" }],
  ["a server 503", { failure: 503 }],
]) {
  test(`${name} preserves the normal sidebar and brand`, async (t) => {
    const h = await harness(t, { shell: true, ...options });
    await h.settle();
    assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work"]);
    assert.equal(brandHref(h), "/projects");
  });
  test(`${name} keeps the authenticated root on projects`, async (t) => {
    const h = await harness(t, options);
    await h.settle();
    assert.equal(pageName(h), "ProjectsPage");
    assert.deepEqual(h.destinations, []);
  });
}

test("the unauthenticated root stays on login without an admin probe", async (t) => {
  const h = await harness(t, { session: anonymous, granted: true });
  await h.settle();
  assert.equal(pageName(h), "LoginPage");
  assert.deepEqual(h.destinations, []);
  assert.equal(h.probeCalls.length, 0);
});

test("an unauthenticated shell never adopts an admin menu", async (t) => {
  const h = await harness(t, { shell: true, session: anonymous, granted: true });
  await h.settle();
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work"]);
  assert.equal(brandHref(h), "/projects");
});

for (const [path, expectedPage] of [["/projects", "ProjectsPage"], ["/runs", "RunsPage"]]) {
  test(`a direct admin visit to ${path} stays on its requested route`, async (t) => {
    const h = await harness(t, { path, granted: true });
    await h.settle(); // Wait for the workspace bootstrap before checking its scoped route.
    assert.equal(pageName(h), expectedPage);
    await h.settle();
    assert.equal(pageName(h), expectedPage);
    assert.deepEqual(h.destinations, []);
  });
}

test("a late admin root response cannot redirect after unmount", async (t) => {
  const verdict = deferred();
  const h = await harness(t, { probe: () => verdict.promise });
  await h.settle();
  h.unmount();
  verdict.resolve(true);
  await h.settle();
  assert.deepEqual(h.destinations, []);
  assert.equal(h.updatesAfterUnmount, 0);
});

test("a late admin shell response cannot update an unmounted page", async (t) => {
  const verdict = deferred();
  const h = await harness(t, { shell: true, probe: () => verdict.promise });
  await h.settle();
  h.unmount();
  verdict.resolve(true);
  await h.settle();
  assert.equal(h.updatesAfterUnmount, 0);
});

test("a previous account's pending admin verdict cannot redirect the new account", async (t) => {
  const previous = deferred();
  const h = await harness(t, {
    probe: (session) => session.user.id === 1 ? previous.promise : false,
  });
  await h.settle();
  h.setSession(account(2));
  await h.settle();
  previous.resolve(true);
  await h.settle();
  assert.equal(pageName(h), "ProjectsPage");
  assert.deepEqual(h.destinations, []);
});

test("switching accounts clears the admin sidebar while the new verdict is pending", async (t) => {
  const next = deferred();
  const h = await harness(t, {
    shell: true,
    probe: (session) => session.user.id === 1 ? true : next.promise,
  });
  await h.settle();
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work", "/admin", "/admin/market"]);
  h.setSession(account(2));
  assert.deepEqual(sidebarLinks(h), []);
  assert.equal(brandHref(h), "/projects");
  next.resolve(false);
  await h.settle();
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work"]);
});

test("valid tokens can confirm admin navigation without profile metadata", async (t) => {
  const h = await harness(t, {
    shell: true, session: { ...account(1), user: null }, granted: true,
  });
  await h.settle();
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work", "/admin", "/admin/market"]);
  assert.equal(brandHref(h), "/projects");
});

test("a locked session keeps the current admin page mounted until reauthentication", async t => {
  const h = await harness(t, { path: "/admin/market", granted: true });
  await h.settle();
  assert.equal(pageName(h), "AdminMarketPage");
  h.setSession({ user: account(1).user, accessToken: null, needsLogin: true });
  await h.settle();
  assert.equal(pageName(h), "AdminMarketPage");
  assert.equal(h.probeCalls.length, 1);
});

test("a rotating token keeps the same user’s menu until the new server verdict arrives", async (t) => {
  const refreshed = deferred();
  const h = await harness(t, {
    path: "/runs", shellPages: true,
    probe: (session) => session.accessToken === "refreshed-access" ? refreshed.promise : true,
  });
  await h.settle();
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work", "/admin", "/admin/market"]);
  h.setSession({ ...account(1), accessToken: "refreshed-access" });
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work", "/admin", "/admin/market"]);
  h.navigation.navigateWithinApp("/projects");
  await h.settle();
  assert.equal(pageName(h), "ProjectsPage");
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work", "/admin", "/admin/market"]);
  refreshed.resolve(false);
  await h.settle();
  assert.deepEqual(sidebarLinks(h), ["/projects", "/runs", "/members", "/labeling-work"]);
  assert.equal(h.probeCalls.length, 2);
});

function submitLogin(h) {
  const form = elements(h.tree, (node) => node.type === "form")[0];
  assert.ok(form, "render the real login form");
  form.props.onSubmit({
    preventDefault() {},
    currentTarget: { identifier: " alice ", password: "test-password" },
  });
}

async function authHarness(t, screen, options = {}) {
  const path = screen === "login" ? "/login" : "/auth/callback?code=one-time-code";
  const h = await harness(t, { screen, path, ...options });
  if (screen === "login") submitLogin(h);
  return h;
}

for (const screen of ["login", "oauth"]) {
  for (const [verdict, options, destination] of [
    ["admin", { granted: true }, "/admin"],
    ["ordinary", { granted: false }, "/projects"],
    ["unexpected endpoint 404", { failure: 404 }, "/projects"],
    ["network error", { failure: "network" }, "/projects"],
    ["503", { failure: 503 }, "/projects"],
  ]) {
    test(`${screen} success lands on ${destination} after the ${verdict} probe`, async (t) => {
      const h = await authHarness(t, screen, options);
      await h.settle();
      assert.deepEqual(h.destinations, [destination]);
      assert.equal(h.probeCalls.length, 1, "perform one server check before landing");
      if (screen === "login") {
        assert.deepEqual(h.authCalls[0], ["login", "alice", "test-password"]);
        assert.equal(h.authCalls[1][0], "establish");
        assert.equal(h.probeCalls[0].accessToken, "login-access", "probe the newly established session");
      } else {
        assert.deepEqual(h.authCalls, [["exchange", "one-time-code"]]);
      }
    });
  }

  for (const next of ["/projects", "/datasets/42?split=train#image-2"]) {
    test(`${screen} preserves the admin's explicit next=${next}`, async (t) => {
      const path = `${screen === "login" ? "/login?" : "/auth/callback?code=one-time-code&"}next=${encodeURIComponent(next)}`;
      const h = await authHarness(t, screen, { path, granted: true });
      await h.settle();
      assert.deepEqual(h.destinations, [next]);
    });
  }

  test(`${screen} preserves an ordinary user's explicit local destination`, async (t) => {
    const path = `${screen === "login" ? "/login?" : "/auth/callback?code=one-time-code&"}next=%2Fruns%2F42`;
    const h = await authHarness(t, screen, { path, granted: false });
    await h.settle();
    assert.deepEqual(h.destinations, ["/runs/42"]);
  });

  for (const next of ["https://other.example/projects", "//other.example/projects", "/\\other.example/projects"]) {
    test(`${screen} rejects unsafe next=${next} and uses the admin landing`, async (t) => {
      const path = `${screen === "login" ? "/login?" : "/auth/callback?code=one-time-code&"}next=${encodeURIComponent(next)}`;
      const h = await authHarness(t, screen, { path, granted: true });
      await h.settle();
      assert.deepEqual(h.destinations, ["/admin"]);
    });
  }

  test(`${screen} waits for the admin verdict before navigating`, async (t) => {
    const verdict = deferred();
    const h = await authHarness(t, screen, { probe: () => verdict.promise });
    await h.settle();
    assert.deepEqual(h.destinations, []);
    assert.equal(h.probeCalls.length, 1);
    verdict.resolve(true);
    await h.settle();
    assert.deepEqual(h.destinations, ["/admin"]);
  });
}

test("an OAuth exchange completing after unmount cannot probe or navigate", async (t) => {
  const exchange = deferred();
  const h = await authHarness(t, "oauth", { exchange: () => exchange.promise, granted: true });
  h.unmount();
  exchange.resolve();
  await h.settle();
  assert.deepEqual(h.destinations, []);
  assert.equal(h.probeCalls.length, 0);
  assert.equal(h.updatesAfterUnmount, 0);
});

test("an OAuth admin verdict completing after unmount cannot navigate", async (t) => {
  const verdict = deferred();
  const h = await authHarness(t, "oauth", { probe: () => verdict.promise });
  await h.settle();
  assert.equal(h.probeCalls.length, 1);
  h.unmount();
  verdict.resolve(true);
  await h.settle();
  assert.deepEqual(h.destinations, []);
  assert.equal(h.updatesAfterUnmount, 0);
});

const viewerBrand = (h) => elements(h.tree, (node) => node.props?.className === "viewer-brand")[0];
function clickViewerBrand(h, overrides = {}) {
  const logo = viewerBrand(h);
  assert.ok(logo, "render the real viewer logo");
  const event = {
    button: 0, prevented: false, currentTarget: {hasAttribute: () => false},
    preventDefault() { this.prevented = true; },
    ...overrides,
  };
  logo.props.onClick(event);
  return event;
}

for (const [verdict, options, destination] of [
  ["admin", { granted: true }, "/admin"],
  ["ordinary", { granted: false }, "/projects"],
  ["unexpected endpoint 404", { failure: 404 }, "/projects"],
  ["network error", { failure: "network" }, "/projects"],
  ["503", { failure: 503 }, "/projects"],
]) {
  test(`the viewer logo uses ${destination} for a ${verdict} verdict and flushes before leaving`, async (t) => {
    const h = await harness(t, { screen: "viewer", ...options });
    assert.equal(viewerBrand(h).props.href, "/projects", "preserve the existing target before confirmation");
    await h.settle();
    assert.equal(viewerBrand(h).props.href, destination);
    assert.equal(clickViewerBrand(h).prevented, true);
    await h.settle();
    assert.equal(h.flushCalls, 1);
    assert.deepEqual(h.destinations, []);
    assert.deepEqual(h.historyCalls, [["push", destination]]);
  });
}

test("the admin viewer logo stays on the editor if flushing fails", async (t) => {
  const h = await harness(t, { screen: "viewer", granted: true, flush: () => false });
  await h.settle();
  clickViewerBrand(h);
  await h.settle();
  assert.equal(h.flushCalls, 1);
  assert.deepEqual(h.historyCalls, []);
  assert.deepEqual(h.destinations, []);
});

test("the admin viewer logo waits for a pending flush before navigating to admin", async (t) => {
  const save = deferred();
  const h = await harness(t, { screen: "viewer", granted: true, flush: () => save.promise });
  await h.settle();
  clickViewerBrand(h);
  await h.settle();
  assert.equal(h.flushCalls, 1);
  assert.deepEqual(h.historyCalls, []);
  assert.deepEqual(h.destinations, []);
  save.resolve(true);
  await h.settle();
  assert.deepEqual(h.historyCalls, [["push", "/admin"]]);
});

test("modified clicks on the admin viewer logo retain native navigation without flushing", async (t) => {
  const h = await harness(t, { screen: "viewer", granted: true });
  await h.settle();
  assert.equal(viewerBrand(h).props.href, "/admin");
  for (const event of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    assert.equal(clickViewerBrand(h, event).prevented, false);
  }
  await h.settle();
  assert.equal(h.flushCalls, 0);
  assert.deepEqual(h.destinations, []);
});

test("a late viewer admin verdict cannot update an unmounted editor", async (t) => {
  const verdict = deferred();
  const h = await harness(t, { screen: "viewer", probe: () => verdict.promise });
  await h.settle();
  h.unmount();
  verdict.resolve(true);
  await h.settle();
  assert.equal(h.updatesAfterUnmount, 0);
  assert.deepEqual(h.destinations, []);
});

function clickLink(link, overrides = {}, attributes = {}) {
  const attrs = { href: link.props.href, ...attributes };
  const event = {
    button: 0, defaultPrevented: false,
    currentTarget: { hasAttribute: key => key in attrs, getAttribute: key => attrs[key] },
    preventDefault() { this.defaultPrevented = true; },
    ...overrides,
  };
  link.props.onClick(event);
  return event;
}

for (const admin of [false, true]) {
  test(`sidebar navigation keeps the account, workspace and first-paint sidebar (admin=${admin})`, async t => {
    const h = await harness(t, {session: { ...account(1), user: null }, path: "/projects?ws=1",
      shellPages: true, granted: admin});
    for (let i = 0; i < 3; i++) await h.settle();
    const path = admin ? "/admin/market?ws=1" : "/runs?ws=1";
    const link = elements(h.tree, node => node.type === "a" && node.props.href === path)[0];
    for (const key of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
      assert.equal(clickLink(link, {[key]: true}).defaultPrevented, false);
    }
    assert.equal(clickLink(link, {button: 1}).defaultPrevented, false);
    for (const attr of [{target: "_blank"}, {target: ""}, {download: ""}]) {
      assert.equal(clickLink(link, {}, attr).defaultPrevented, false);
    }
    clickLink(link, {defaultPrevented: true, preventDefault() { assert.fail("already handled"); }});
    assert.deepEqual(h.historyCalls, []);
    assert.equal(clickLink(link).defaultPrevented, true);
    h.render();
    assert.equal(pageName(h), admin ? "AdminMarketPage" : "RunsPage");
    assert.equal(elements(h.firstPaint, node => node.props?.className === "sidebar-brand")[0].props.href, "/projects?ws=1");
    assert.equal(sidebarLinks({tree: h.firstPaint}).length, admin ? 6 : 4);
    assert.ok(elements(h.firstPaint, node => node.props?.children === "10 / 1024").length);
    await h.settle();
    assert.deepEqual(h.historyCalls, [["push", path]]);
    assert.deepEqual(h.destinations, []);
    assert.deepEqual(h.scrolls, [[0, 0]]);
    assert.equal(h.probeCalls.length, 1);
    assert.deepEqual(h.state.workspaceCalls, ["/api/workspaces"]);
    assert.equal(h.state.meCalls, 1);
  });
}

test("OAuth and login-page anchors retain browser navigation", async t => {
  const h = await harness(t, {screen: "login", path: "/login"});
  const authLinks = elements(h.tree, node => node.type === "a");
  // v3: the reset link sits beside the password label, the signup line closes the card.
  assert.deepEqual(authLinks.map(node => node.props.href), ["/password-reset", "/signup"]);
  assert.ok(authLinks.every(node => node.props.onClick === undefined));
  elements(h.tree, node => node.props?.className?.includes("oauth-button") && !node.props.disabled)[0].props.onClick();
  assert.deepEqual(h.destinations, ["/oauth"]);
  assert.deepEqual(h.historyCalls, []);
});

test("logout still replaces the document", async t => {
  const h = await harness(t, {shell: true});
  elements(h.tree, node => node.props?.["aria-controls"] === "account-menu-popover")[0].props.onClick();
  h.render();
  elements(h.tree, node => node.props?.role === "menuitem")[0].props.onClick();
  await h.settle();
  assert.deepEqual(h.destinations, ["/login"]);
  assert.deepEqual(h.historyCalls, []);
});

for (const [path, expected] of [
  ["/auto-labeling", "AutoLabelPage"],
  ["/auto-labeling/new?dataset_ids=7,3", "AutoLabelPage"],
  ["/auto-labeling/26", "AutoLabelReview"],
  ["/auto-labeling/0", undefined],
]) {
  test(`auto-label route ${path} requires a resolved workspace`, async t => {
    const h = await harness(t, { path, granted: false });
    assert.equal(pageName(h), undefined);
    await h.settle();
    assert.equal(pageName(h), expected);
  });
}

test("login preserves the selected workspace and auto-label review route", async t => {
  const h = await harness(t, { path: "/auto-labeling/26?ws=21", session: anonymous });
  await h.settle();
  assert.deepEqual(h.destinations, ["/login?next=%2Fauto-labeling%2F26%3Fws%3D21"]);
});

// 라벨링 참여 (annodock-11): 내 작업 · 라벨링 화면은 로그인한 누구나, 라벨링 검수는 관리자만
for (const [path, granted, expected] of [
  ["/labeling-work", false, "MyWorkPage"], ["/labeling-work/5", false, "LabelingWorkPage"],
  ["/labeling-work/5?task=9", false, "LabelingWorkPage"], ["/labeling-work/0", false, undefined],
  ["/labeling-work/x", false, undefined], ["/labeling-work/5/more", false, undefined],
  ["/admin/labeling-review", true, "LabelingReviewPage"], ["/admin/labeling-review", false, undefined],
]) {
  test(`${path} for ${granted ? "an admin" : "a participant"} opens ${expected ?? "nothing"}`, async t => {
    const h = await harness(t, { path, granted });
    await h.settle();
    assert.equal(pageName(h), expected);
  });
}

test("the labeling screen keeps its listing and task through login", async t => {
  const h = await harness(t, { path: "/labeling-work/5?task=9", session: anonymous });
  await h.settle();
  assert.deepEqual(h.destinations, ["/login?next=%2Flabeling-work%2F5%3Ftask%3D9"]);
});

test("a published listing's test button leads to its own app page", async t => {
  const h = await harness(t, { path: "/market/test/17", granted: false });
  await h.settle();
  assert.equal(pageName(h), "MarketTestPage");
});
