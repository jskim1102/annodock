import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/navigation.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const nav = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

function at(t, url, marketHost) {
  const location = new URL(url);
  const calls = [];
  const previous = [globalThis.window, globalThis.__MARKET_HOST__];
  globalThis.window = {
    location: { origin: location.origin, hostname: location.hostname, protocol: location.protocol, pathname: location.pathname,
      search: location.search, hash: location.hash, assign: href => calls.push(["assign", href]), replace: href => calls.push(["replace", href]) },
    history: { pushState: (_s, _t, href) => calls.push(["push", href]), replaceState: (_s, _t, href) => calls.push(["replaceState", href]) },
    dispatchEvent: () => true, scrollTo() {},
  };
  if (marketHost === undefined) delete globalThis.__MARKET_HOST__; else globalThis.__MARKET_HOST__ = marketHost;
  t.after(() => { [globalThis.window, globalThis.__MARKET_HOST__] = previous; if (previous[1] === undefined) delete globalThis.__MARKET_HOST__; });
  return calls;
}

test("no market host: market paths stay inside this address", t => {
  for (const host of [undefined, ""]) {
    const calls = at(t, "http://localhost:5188/projects?ws=3", host);
    assert.equal(nav.onMarketSite(), false);
    assert.equal(nav.marketSiteUrl("/market"), null);
    assert.equal(nav.navigateWithinApp("/market?ws=3"), true);
    assert.deepEqual(calls, [["push", "/market?ws=3"]]);
  }
});

test("app address: only the two market paths leave for the market address", t => {
  const calls = at(t, "https://app.example.com/projects?ws=3", "market.example.com");
  assert.equal(nav.onMarketSite(), false);
  assert.equal(nav.marketSiteUrl("/market?ws=3"), "https://market.example.com/market");
  assert.equal(nav.marketSiteUrl("/labeling-market/"), "https://market.example.com/labeling-market");
  for (const path of ["/", "/admin/market", "/projects", "/marketx", "/market/1", "/market/test/17", "/login?next=%2Fmarket"]) assert.equal(nav.marketSiteUrl(path), null, path);
  assert.equal(nav.navigateWithinApp("/labeling-market?ws=3"), true);
  assert.equal(nav.navigateWithinApp("/admin/market?ws=3"), true);
  assert.deepEqual(calls, [["assign", "https://market.example.com/labeling-market"], ["push", "/admin/market?ws=3"]]);
});

test("market address: it is the market site and never redirects to itself", t => {
  const calls = at(t, "https://market.example.com/", "market.example.com");
  assert.equal(nav.onMarketSite(), true);
  assert.equal(nav.marketSiteUrl("/market"), null);
  assert.equal(nav.navigateWithinApp("/market", true), true);
  assert.deepEqual(calls, [["replaceState", "/market"]]);
});

for (const host of ["market.example.com", ""]) {
  test(`login return URL uses the configured market origin (host=${host})`, t => {
    at(t, "https://app.example.com/login", host);
    const market = "https://market.example.com/market?x=1";
    assert.equal(nav.marketReturnUrl(market), host ? market : null);
    for (const candidate of [
      "https://market.example.com.evil.com/", "https://evil.com/?https://market.example.com/",
      "http://market.example.com/", "//market.example.com/", "/projects", null,
    ]) assert.equal(nav.marketReturnUrl(candidate), null, candidate);
  });
}

for (const action of ["import", "test"]) {
  const path = `/market/${action}/17`;
  for (const [from, expected] of [
    ["https://market.example.com/market", ["assign", `https://app.example.com${path}`]],
    ["https://app.example.com/projects?ws=3", ["push", `${path}?ws=3`]],
  ]) test(`openAppPage from ${new URL(from).hostname} opens the listing's ${action} page in the app`, t => {
    globalThis.__APP_URL__ = "https://app.example.com";
    t.after(() => { delete globalThis.__APP_URL__; });
    const calls = at(t, from, "market.example.com");
    nav.openAppPage(path);
    assert.deepEqual(calls, [expected]);
  });
}

// --- market address screens: rendered with stubbed dependencies, as in market-page.test.mjs ---
const moduleUrl = text => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
const jsxOptions = { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } };
async function loadWithStubs(path, stubs) {
  const text = await readFile(new URL(path, import.meta.url), "utf8");
  return await import(moduleUrl(ts.transpileModule(text, jsxOptions).outputText.replace(/from "[^"]+"/g, `from "${moduleUrl(stubs)}"`)));
}
function elements(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap(child => elements(child, predicate));
  if (!tree || typeof tree !== "object") return [];
  return [...(predicate(tree) ? [tree] : []), ...elements(tree.props?.children, predicate)];
}

test("market address: two public screens share the account header, other paths (open datasets too) become /market", async t => {
  const key = `__marketSite${Math.random().toString(16).slice(2)}`;
  const state = globalThis[key] = { href: "/", moves: [], user: null, logouts: 0 };
  const previousWindow = globalThis.window;
  globalThis.window = { location: { origin: "https://market.example.com", href: "https://market.example.com/market" } };
  t.after(() => { globalThis.window = previousWindow; delete globalThis[key]; });
  const site = await loadWithStubs("../src/pages/MarketSite.tsx", `
    const s = globalThis[${JSON.stringify(key)}];
    export const jsx = (type, props) => ({ type, props }), jsxs = jsx, Fragment = "fragment";
    export const useEffect = effect => effect(), useSyncExternalStore = (_subscribe, read) => read();
    export const getLocationSnapshot = () => s.href, subscribeNavigation = () => () => {}, followAppLink = () => {}, appSiteUrl = () => "https://app.example.com/";
    export const navigateWithinApp = (href, replace) => { s.moves.push([href, replace]); return true; };
    export const getMarketUser = () => s.user, subscribeMarketUser = () => () => {}, logoutMarketUser = () => s.logouts++, getMarketStoreCatalog = async () => null, getMarketLabelingCatalog = async () => null;
    export const ShellLayout = "ShellLayout", SiteFooter = "SiteFooter", AccountMenu = "AccountMenu", Icon = "Icon", ThemeProvider = "ThemeProvider";
    export const MarketPage = "MarketPage", LabelingMarketPage = "LabelingMarketPage";
  `);
  const screenAt = href => { state.href = href; state.moves.length = 0; return site.MarketSite().props.children; };

  for (const href of ["/", "/login?next=%2Fmarket", "/projects?ws=3", "/admin/market", "/signup", "/open-datasets"]) {
    assert.equal(screenAt(href), null, href);
    assert.deepEqual(state.moves, [["/market", true]], href);
  }
  for (const [href, page] of [["/market", "MarketPage"], ["/market/?ws=3", "MarketPage"], ["/labeling-market", "LabelingMarketPage"]]) {
    const screen = screenAt(href);
    assert.equal(screen.type, page);
    assert.deepEqual(state.moves, [], href);
    const active = page === "MarketPage" ? "market" : "labeling-market";
    const frame = screen.props.Shell({ active, mainClassName: "workspace-list market-page", children: "body" });
    assert.equal(frame.type, "ShellLayout");
    assert.equal(frame.props.footer.type, "SiteFooter");
    assert.equal(frame.props.homeHref, "/market");
    assert.equal(frame.props.mainClassName, "workspace-list market-page");
    assert.equal(frame.props.children, "body");
    const links = elements(frame.props.sidebar, node => node.type === "a");
    assert.deepEqual(links.map(node => node.props.href), ["/market", "/labeling-market"]);
    assert.equal(frame.props.headerAction.props.href, "https://app.example.com/");
    assert.equal(elements(frame.props.sidebar, node => node.props.className === "ws-switcher").length, 0);
    assert.deepEqual(links.filter(node => node.props["aria-current"] === "page").map(node => node.props.href), ["/" + active]);
    assert.equal(frame.props.account.props.children, "로그인");
    assert.equal(frame.props.account.props.href, "https://app.example.com/login?next=" + encodeURIComponent(window.location.href));
  }

  const { Shell } = screenAt("/market").props;
  state.user = undefined;
  assert.ok(!Shell({}).props.account);
  state.user = { username: "마켓 사용자" };
  const { account, sidebar, headerAction } = Shell({}).props;
  assert.equal(headerAction.props.href, "https://app.example.com/");
  const workspace = elements(sidebar, node => node.props.className === "ws-switcher")[0];
  assert.equal(workspace.type, "div");
  assert.deepEqual(elements(workspace, node => ["ws-name", "ws-role"].includes(node.props.className))
    .map(node => node.props.children), ["개인", "소유자"]);
  assert.equal(account.type, "AccountMenu");
  assert.equal(account.props.user, state.user);
  account.props.onLogout();
  assert.equal(state.logouts, 1);

  const source = await readFile(new URL("../src/pages/MarketSite.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /store\/auth|useAuthSession|useWorkspace|from "\.\.\/App"/);
});

test("both market pages draw inside the frame they are given, AppShell by default", async () => {
  for (const [file, name] of [["MarketPage", "MarketPage"], ["LabelingMarketPage", "LabelingMarketPage"]]) {
    const page = await loadWithStubs(`../src/pages/${file}.tsx`, `
      export const jsx = (type, props) => ({ type, props }), jsxs = jsx, Fragment = "fragment";
      export const useState = initial => [typeof initial === "function" ? initial() : initial, () => {}], useEffect = () => {};
      export const useRef = current => ({ current });
      export const AppShell = "AppShell", Icon = "Icon", MarketPreviewDialog = "MarketPreviewDialog";
      export const useMemo = factory => factory();
      export const useMarketCatalog = () => ({catalog:[],fields:[],previews:{},phase:"loading",error:""});
      export const getStoreCatalog = 0, getMarketListings = 0, getMarketPreview = 0, getMarketCover = 0, getLabelingStudioCatalog = 0, getLabelingMarketListings = 0, getLabelingMarketPreview = 0;
      export const appHref = path => path, appSiteUrl = () => "", followAppLink = () => {};
    `);
    assert.equal(page[name]().type, "AppShell");
    assert.equal(page[name]({ Shell: "MarketShell" }).type, "MarketShell");
  }
});

test("entry: an app-address market path leaves before anything renders; the market address never mounts App", async () => {
  const main = await readFile(new URL("../src/main.tsx", import.meta.url), "utf8");
  assert.ok(main.indexOf("window.location.replace(away)") < main.indexOf("createRoot(root).render"));
  assert.match(main, /onMarketSite\(\) \? <MarketSite \/> : <App \/>/);
});
