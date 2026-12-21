import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

export const settle = () => new Promise((resolve) => setImmediate(resolve));
export const response = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});
export const member = { id: 5, email: "member@example.test", username: "member" };
export const tokens = { access_token: "access" };

export function find(element, predicate) {
  if (!element || typeof element !== "object") return null;
  if (predicate(element)) return element;
  return [element.props?.children].flat(Infinity)
    .map((child) => find(child, predicate)).find(Boolean) ?? null;
}
export const authLink = (tree, pathname) => find(tree, (element) => element.type === "a"
  && new URL(element.props.href, "https://annodock.test").pathname === pathname)?.props.href;

// Cache transpilation while giving each browser its own instances of the real app modules.
const factories = new Map();
function loadAuthPages(boundaries) {
  const modules = new Map();
  function load(file) {
    if (modules.has(file.href)) return modules.get(file.href);
    const exports = {};
    modules.set(file.href, exports);
    if (!factories.has(file.href)) {
      const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      factories.set(file.href, new Function("require", "exports", outputText));
    }
    factories.get(file.href)((name) => boundaries[name] ?? load(new URL(name + ".ts", file)), exports);
    return exports;
  }
  const source = new URL("../../src/", import.meta.url);
  return {
    pages: load(new URL("pages/AuthPages.tsx", source)),
    store: load(new URL("store/auth.ts", source)),
    navigation: load(new URL("navigation.ts", source)),
    workspace: load(new URL("store/workspace.ts", source)),
    client: load(new URL("api/client.ts", source)),
    auth: load(new URL("api/auth.ts", source)),
  };
}

export async function harness(t, path, handle) {
  const originals = Object.fromEntries(["window", "fetch", "FormData"].map((key) => [key, globalThis[key]]));
  const local = new Map();
  const h = { destinations: [], requests: [], session: new Map(), local, storageReads: [] };
  h.visit = (destination) => {
    const url = new URL(destination, "https://annodock.test");
    window.location = {
      origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash,
      assign: (next) => h.destinations.push(next),
    };
  };
  globalThis.window = {
    sessionStorage: {
      getItem: (key) => {
        const value = h.session.get(key) ?? null;
        h.storageReads.push({ key, value });
        return value;
      },
      setItem: (key, value) => h.session.set(key, String(value)),
      removeItem: (key) => h.session.delete(key),
    },
    localStorage: {
      getItem: (key) => local.get(key) ?? null,
      setItem: (key, value) => local.set(key, String(value)),
      removeItem: (key) => local.delete(key),
    },
    setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id),
    addEventListener() {}, dispatchEvent() { return true; },
  };
  h.visit(path);
  globalThis.FormData = class {
    constructor(values) { this.values = values; }
    get(name) { return this.values[name] ?? null; }
  };
  const unexpected = [];
  globalThis.fetch = async (url, init) => {
    h.requests.push({ url, init });
    const handled = handle?.(url, init);
    if (handled !== undefined) return handled;
    if (url === "/auth/signup") return response(member, 201);
    if (url === "/auth/me") return response({ ...member, identities: ["local"] });
    if (url === "/auth/login" || url === "/auth/oauth/exchange") return response(tokens);
    if (url === "/api/admin/access") return response({ admin: false });
    unexpected.push(url);
    throw new Error("unexpected request " + url);
  };

  const frames = new Map();
  let current, cursor, effects, page;
  const hooks = {
    useRef(initial) { return current[cursor++] ??= { current: initial }; },
    useState(initial) {
      const slots = current, index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (next) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
    },
    useEffect(effect, deps) {
      const slots = current, index = cursor++, previous = slots[index];
      if (!previous || deps.some((value, n) => !Object.is(value, previous.deps[n]))) {
        effects.push(() => {
          slots[index]?.cleanup?.();
          slots[index] = { deps, cleanup: effect() };
        });
      }
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const { pages, store, navigation, workspace, client, auth } = loadAuthPages({
    react: hooks, "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "../theme": { useTheme: () => ({ theme: "light" }) }, "../components/AppShell": { Brand: () => null },
    "../components/Icon": { Icon: () => null }, "../components/ThemeToggle": { ThemeToggle: () => null },
  });
  Object.assign(h, { store, navigation, workspace, client, auth });
  h.unmount = () => {
    for (const slots of frames.values()) slots.forEach((slot) => slot?.cleanup?.());
    frames.clear();
  };
  t.after(() => {
    h.unmount();
    Object.assign(globalThis, originals);
    assert.deepEqual(unexpected, []);
    for (const { url, init } of h.requests) {
      if (url.startsWith("/auth/")) assert.equal(new Headers(init.headers).has("X-Workspace-Id"), false);
    }
  });
  function expand(node, path, seen) {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, path + "/" + i, seen));
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") {
      const id = path + ":" + node.type.name + ":" + (node.key ?? "");
      if (!frames.has(id)) frames.set(id, []);
      seen.add(id);
      current = frames.get(id); cursor = 0;
      return expand(node.type(node.props), id, seen);
    }
    const element = { ...node, props: { ...node.props, children: expand(node.props.children, path + "/" + node.type, seen) } };
    if (node.props.ref) node.props.ref.current = { focus() { h.focusedElement = element; } };
    return element;
  }
  function renderTree() {
    const seen = new Set();
    effects = [];
    const tree = expand(jsx(page, {}), "root", seen);
    for (const [id, slots] of frames) {
      if (!seen.has(id)) { slots.forEach((slot) => slot?.cleanup?.()); frames.delete(id); }
    }
    return tree;
  }
  h.render = () => {
    const tree = renderTree();
    effects.forEach((effect) => effect());
    return tree;
  };
  h.mount = (name, { strictMode = false } = {}) => {
    h.unmount(); page = pages[name];
    if (strictMode) { renderTree(); h.unmount(); }
    const tree = h.render();
    if (strictMode) effects.forEach((effect) => effect());
    return tree;
  };
  h.submit = async (tree, values) => {
    await find(tree, (element) => element.type === "form").props.onSubmit({
      preventDefault() {}, currentTarget: values,
    });
    await settle();
  };
  h.oauth = (tree) => find(tree, (element) => element.type === "button"
    && element.props.className?.includes("oauth-button") && !element.props.disabled).props.onClick();
  return h;
}
