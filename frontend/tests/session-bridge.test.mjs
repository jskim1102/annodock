import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/sessionBridge.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
} }).outputText;

test("only the market parent can request the user, receive updates, or log out", async () => {
  const market = "https://market.example.com";
  const user = { id: 1, username: "kim", email: null, identities: [] };
  const snapshot = { accessToken: "private-access", refreshToken: "private-refresh", user };
  const messages = [];
  const parent = { postMessage: (data, target) => messages.push([data, target]) };
  let receive, notify;
  let logouts = 0;
  const window = { parent, addEventListener(type, handler) {
    assert.equal(type, "message");
    receive = handler;
  } };
  const stubs = {
    "./store/auth": {
      getAuthSnapshot: () => snapshot,
      subscribeAuth: listener => { notify = listener; },
    },
    "./api/auth": { async logoutCurrentSession() {
      logouts++;
      snapshot.user = null;
      notify();
      throw new Error("logout request failed after local session was cleared");
    } },
  };
  const exports = {};
  new Function("require", "exports", "window", code)(name => stubs[name], exports, window);
  exports.startSessionBridge(market);
  notify();
  assert.deepEqual(messages, []);

  for (const type of ["annodock:whoami", "annodock:logout"]) {
    receive({ origin: "https://other.example.com", source: parent, data: { type } });
    receive({ origin: market, source: {}, data: { type } });
  }
  notify();
  assert.deepEqual(messages, []);
  assert.equal(logouts, 0);

  const send = type => receive({ origin: market, source: parent, data: { type } });
  send("annodock:whoami");
  assert.deepEqual(messages, [[{ type: "annodock:session", user }, market]]);
  for (const token of [snapshot.accessToken, snapshot.refreshToken]) {
    assert.equal(JSON.stringify(messages).includes(token), false);
  }
  await send("annodock:logout");
  assert.equal(logouts, 1);
  assert.deepEqual(messages[1], [{ type: "annodock:session", user: null }, market]);
});

test("the bridge reads locally and OAuth accepts a market return only from storage", async () => {
  assert.doesNotMatch(source, /refresh|getCurrentUser|clearAuthSession/);
  const pages = await readFile(new URL("../src/pages/AuthPages.tsx", import.meta.url), "utf8");
  const callback = pages.slice(pages.indexOf("export function OAuthCallbackPage()"));
  const initializer = callback.slice(callback.indexOf("const [returnPath]"), callback.indexOf("useEffect("));
  assert.match(initializer, /const stored = storedOAuthReturnPath\(\);/);
  assert.deepEqual([...initializer.matchAll(/marketReturnUrl\(([^)]*)\)/g)].map(match => match[1]), ["stored"]);
});

test("the store catalog travels only to the market parent for the same signed-in account", async () => {
  const origin = "https://market.example.com";
  let user = { id: 1 }, receive, finish, reads = 0, studioReads = 0;
  const parent = {};
  const window = { parent, addEventListener: (_, callback) => { receive = callback; } };
  const deps = {
    "./store/auth": { getAuthSnapshot: () => ({ user }), subscribeAuth() {} },
    "./api/client": {
      getStoreCatalog: () => { reads++; return new Promise(resolve => { finish = resolve; }); },
      getLabelingStudioCatalog: async () => { studioReads++; return { listings: ["labeling"] }; },
    },
  };
  const exports = {};
  new Function("require", "exports", "window", code)(name => deps[name], exports, window);
  exports.startSessionBridge(origin);
  const replies = [];
  const port = { postMessage: message => replies.push(message), close() {} };
  const message = { origin, source: parent, ports: [port], data: { type: "annodock:store-catalog", userId: 1 } };
  for (const override of [{ origin: "https://other.test" }, { source: {} }, { ports: [] }]) receive({ ...message, ...override });
  assert.equal(reads, 0);
  assert.deepEqual(replies, []);
  receive(message);
  finish({ listings: ["private"] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies.pop(), { catalog: { listings: ["private"] } });
  receive(message);
  user = { id: 2 };
  finish({ listings: ["previous user"] });
  await new Promise(resolve => setImmediate(resolve));
  receive(message);
  assert.deepEqual(replies, [{ catalog: null }, { catalog: null }]);
  assert.equal(reads, 2);
  const studio = { ...message, data: {type: "annodock:labeling-catalog", userId: 2} };
  receive({...studio, origin:"https://other.test"});
  assert.equal(studioReads, 0);
  receive(studio);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies.at(-1), {catalog:{listings:["labeling"]}});
  assert.equal(studioReads, 1);
  assert.equal(reads, 2);
});
