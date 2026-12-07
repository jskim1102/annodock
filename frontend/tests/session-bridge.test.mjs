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
