import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

import { harness as pageHarness, member, response } from "./helpers/auth-page-harness.mjs";

function moduleUrl(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

function installBrowserGlobals(t, { fetchImpl, locks, setTimeoutImpl } = {}) {
  const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: fetchImpl,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: locks ? { locks } : {},
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      location: { origin: "https://app.annodock.com" },
      setTimeout: setTimeoutImpl ?? setTimeout,
      clearTimeout,
    },
  });
  t.after(() => {
    if (fetchDescriptor) Object.defineProperty(globalThis, "fetch", fetchDescriptor);
    else delete globalThis.fetch;
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else delete globalThis.navigator;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else delete globalThis.window;
  });
}

async function loadAuthApi(harness) {
  const source = await readFile(
    new URL("../src/api/auth.ts", import.meta.url),
    "utf8",
  );
  const harnessKey = `__annodockAuthHarness${Math.random().toString(16).slice(2)}`;
  globalThis[harnessKey] = harness;
  const storeModule = moduleUrl(`
    const harness = globalThis[${JSON.stringify(harnessKey)}];
    export const requireSignIn = () => {
      harness.snapshot = { user: harness.snapshot.user, accessToken: null, needsLogin: true };
    };
    export const waitForSignIn = (...args) => harness.waitForSignIn(...args);
    export const clearAuthSession = () => {
      harness.clearCalls += 1;
      harness.snapshot = { accessToken: null, user: null };
    };
    export const getAuthSnapshot = () => harness.snapshot;
    export const switchRecoveryAccount = () => { throw new Error("unexpected account switch"); };
    export const setAuthSession = (tokens, user) => {
      harness.snapshot = {
        accessToken: tokens.access_token,
        user,
      };
    };
    export const setAuthTokens = (tokens) => {
      harness.snapshot = {
        ...harness.snapshot,
        accessToken: tokens.access_token,
      };
      if (harness.persistTokens) {
        harness.storedSnapshot = { ...harness.snapshot };
      }
      harness.setTokenCalls += 1;
    };
    export const syncAuthSessionFromStorage = () => {
      if (harness.storedSnapshot) harness.snapshot = { ...harness.storedSnapshot };
      return harness.snapshot;
    };
  `);
  const javascript = transpile(source)
    .replace('from "../store/auth"', `from "${storeModule}"`);
  return import(`${moduleUrl(javascript)}#${Math.random()}`);
}

async function loadApiClient(harness) {
  const source = await readFile(
    new URL("../src/api/client.ts", import.meta.url),
    "utf8",
  );
  const harnessKey = `__annodockClientHarness${Math.random().toString(16).slice(2)}`;
  globalThis[harnessKey] = harness;
  const { accessRefreshDelay } = await loadAuthApi(harness);
  harness.accessRefreshDelay = accessRefreshDelay;
  const authModule = moduleUrl(`
    const harness = globalThis[${JSON.stringify(harnessKey)}];
    export const accessRefreshDelay = token => harness.accessRefreshDelay(token);
    export const refreshAuthSession = (...args) => harness.refreshAuthSession(...args);
  `);
  const storeModule = moduleUrl(`
    const harness = globalThis[${JSON.stringify(harnessKey)}];
    export const clearAuthSession = () => { harness.clearCalls += 1; };
    export const getAuthSnapshot = () => harness.snapshot;
  `);
  const javascript = transpile(source)
    .replace('from "./auth"', `from "${authModule}"`)
    .replace('from "../store/workspace"', `from "${moduleUrl("export const getActiveWorkspaceId = () => null;")}"`)
    .replace('from "../store/auth"', `from "${storeModule}"`);
  return import(`${moduleUrl(javascript)}#${Math.random()}`);
}

async function loadAuthStore(harness) {
  const source = await readFile(
    new URL("../src/store/auth.ts", import.meta.url),
    "utf8",
  );
  const harnessKey = `__annodockStoreHarness${Math.random().toString(16).slice(2)}`;
  globalThis[harnessKey] = harness;
  const reactModule = moduleUrl(`
    export const useSyncExternalStore = () => {
      throw new Error("hook is not used by this test");
    };
  `);
  const storageModule = moduleUrl(`
    const harness = globalThis[${JSON.stringify(harnessKey)}];
    export const readStoredJson = () => structuredClone(harness.stored);
    export const writeStoredJson = (_key, value) => {
      harness.stored = structuredClone(value);
      return true;
    };
    export const removeStoredValue = () => { harness.stored = null; };
  `);
  const cacheModule = moduleUrl(`
    const harness = globalThis[${JSON.stringify(harnessKey)}];
    export const clearAuthenticatedResourceCache = () => {
      harness.cacheClearCalls += 1;
    };
  `);
  const javascript = transpile(source)
    .replace('from "react"', `from "${reactModule}"`)
    .replace('from "../utils/storage"', `from "${storageModule}"`)
    .replace(
      'from "../utils/authenticatedResourceCache"',
      `from "${cacheModule}"`,
    );
  return import(`${moduleUrl(javascript)}#${Math.random()}`);
}

function tokenResponse(accessToken = "access-new") {
  return new Response(JSON.stringify({
    access_token: accessToken,
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("refresh uses the shared httpOnly cookie and coalesces concurrent callers", async (t) => {
  const requests = [];
  installBrowserGlobals(t, {
    fetchImpl: async (path, init) => {
      requests.push({ path, init });
      await Promise.resolve();
      return tokenResponse();
    },
    locks: {
      request: async (_name, _options, callback) => callback(),
    },
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    storedSnapshot: null,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const auth = await loadAuthApi(harness);

  const [first, second] = await Promise.all([
    auth.refreshAuthSession("access-old"),
    auth.refreshAuthSession("access-old"),
  ]);

  assert.equal(first, "access-new");
  assert.equal(second, "access-new");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/auth/token/refresh");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.body, undefined);
  assert.equal(harness.setTokenCalls, 1);
  assert.equal(harness.clearCalls, 0);
});

test("the browser refresh lock prevents two tabs from replaying one rotating cookie", async (t) => {
  let lockTail = Promise.resolve();
  let refreshRequests = 0;
  const locks = {
    request: (_name, _options, callback) => {
      const run = lockTail.then(callback);
      lockTail = run.catch(() => {});
      return run;
    },
  };
  installBrowserGlobals(t, {
    fetchImpl: async () => {
      refreshRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return tokenResponse();
    },
    locks,
  });
  const oldSnapshot = {
    accessToken: "access-old",
    user: { id: 129, email: null, username: null, identities: [] },
  };
  const harness = {
    snapshot: { ...oldSnapshot },
    storedSnapshot: { ...oldSnapshot },
    persistTokens: true,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const [firstTab, secondTab] = await Promise.all([
    loadAuthApi(harness),
    loadAuthApi(harness),
  ]);

  const [first, second] = await Promise.all([
    firstTab.refreshAuthSession("access-old"),
    secondTab.refreshAuthSession("access-old"),
  ]);

  assert.deepEqual([first, second], ["access-new", "access-new"]);
  assert.equal(refreshRequests, 1);
  assert.equal(harness.setTokenCalls, 1);
  assert.equal(harness.clearCalls, 0);
});

test("a refresh lock that is never granted fails within a bounded deadline", async (t) => {
  let refreshRequests = 0;
  installBrowserGlobals(t, {
    fetchImpl: async () => {
      refreshRequests += 1;
      return tokenResponse();
    },
    locks: {
      request: () => new Promise(() => {}),
    },
    setTimeoutImpl: (callback) => setTimeout(callback, 0),
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    storedSnapshot: null,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const auth = await loadAuthApi(harness);

  const outcome = await Promise.race([
    auth.refreshAuthSession("access-old").then(
      () => ({ state: "resolved" }),
      (error) => ({ state: "rejected", error }),
    ),
    new Promise((resolve) => setTimeout(
      () => resolve({ state: "still-pending" }),
      25,
    )),
  ]);

  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /인증 갱신.*시간/);
  assert.equal(refreshRequests, 0);
  assert.equal(harness.clearCalls, 0);
});

test("a refresh fetch that never answers is aborted and surfaces a resumable error", async (t) => {
  let refreshSignal;
  installBrowserGlobals(t, {
    fetchImpl: async (_path, init) => {
      refreshSignal = init.signal;
      return new Promise(() => {});
    },
    locks: {
      request: async (_name, optionsOrCallback, callback) => (
        callback ?? optionsOrCallback
      )(),
    },
    setTimeoutImpl: (callback) => setTimeout(callback, 0),
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    storedSnapshot: null,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const auth = await loadAuthApi(harness);

  const outcome = await Promise.race([
    auth.refreshAuthSession("access-old").then(
      () => ({ state: "resolved" }),
      (error) => ({ state: "rejected", error }),
    ),
    new Promise((resolve) => setTimeout(
      () => resolve({ state: "still-pending" }),
      25,
    )),
  ]);

  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /인증 갱신.*시간/);
  assert.equal(refreshSignal.aborted, true);
  assert.equal(outcome.error.status, 0, "an upload can resume after a refresh timeout");
  assert.equal(harness.clearCalls, 0);
  assert.equal(harness.snapshot.accessToken, "access-old");
});

test("a timed-out refresh flight is cleared so the next attempt can recover", async (t) => {
  let lockCalls = 0;
  let refreshRequests = 0;
  installBrowserGlobals(t, {
    fetchImpl: async () => {
      refreshRequests += 1;
      return tokenResponse();
    },
    locks: {
      request: (_name, _options, callback) => {
        lockCalls += 1;
        if (lockCalls === 1) return new Promise(() => {});
        return callback();
      },
    },
    setTimeoutImpl: (callback) => setTimeout(callback, 0),
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    storedSnapshot: null,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const auth = await loadAuthApi(harness);

  await assert.rejects(
    auth.refreshAuthSession("access-old"),
    (error) => error?.name === "AuthRefreshTimeoutError",
  );
  const recovered = await auth.refreshAuthSession("access-old");

  assert.equal(recovered, "access-new");
  assert.equal(lockCalls, 2);
  assert.equal(refreshRequests, 1);
  assert.equal(harness.clearCalls, 0);
});

test("four consecutive token expiries each refresh and release the flight", async (t) => {
  let refreshRequests = 0;
  installBrowserGlobals(t, {
    fetchImpl: async () => {
      refreshRequests += 1;
      return tokenResponse(`access-${refreshRequests}`);
    },
    locks: {
      request: async (_name, _options, callback) => callback(),
    },
  });
  const harness = {
    snapshot: { accessToken: "access-0", user: null },
    storedSnapshot: { accessToken: "access-0", user: null },
    persistTokens: true,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const auth = await loadAuthApi(harness);

  for (let cycle = 1; cycle <= 4; cycle += 1) {
    const staleAccessToken = harness.snapshot.accessToken;
    assert.equal(
      await auth.refreshAuthSession(staleAccessToken),
      `access-${cycle}`,
    );
  }

  assert.equal(refreshRequests, 4);
  assert.equal(harness.setTokenCalls, 4);
  assert.equal(harness.clearCalls, 0);
});

test("a transient refresh failure preserves the resumable session and surfaces the error", async (t) => {
  installBrowserGlobals(t, {
    fetchImpl: async () => new Response("temporary outage", { status: 503 }),
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    storedSnapshot: null,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const auth = await loadAuthApi(harness);

  await assert.rejects(
    auth.refreshAuthSession("access-old"),
    (error) => error?.status === 503,
  );
  assert.equal(harness.clearCalls, 0);
  assert.equal(harness.snapshot.accessToken, "access-old");
});

test("an invalid refresh cookie clears the expired session", async (t) => {
  installBrowserGlobals(t, {
    fetchImpl: async () => new Response(
      JSON.stringify({ detail: "invalid refresh token" }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    ),
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    storedSnapshot: null,
    clearCalls: 0,
    setTokenCalls: 0,
  };
  const auth = await loadAuthApi(harness);

  await assert.rejects(auth.refreshAuthSession("access-old"));
  assert.equal(harness.clearCalls, 1);
  assert.equal(harness.snapshot.accessToken, null);
});

for (const status of [200, 401]) {
  test(`late refresh (${status}) cannot replace or clear a different account`, async (t) => {
    const harness = {
      snapshot: { accessToken: "first", user: { id: 1 } },
      clearCalls: 0, setTokenCalls: 0,
    };
    const replacement = { accessToken: "second", user: { id: 2 } };
    installBrowserGlobals(t, { fetchImpl: async () => {
      harness.snapshot = replacement;
      return status === 200 ? tokenResponse() : new Response(null, { status });
    } });
    const auth = await loadAuthApi(harness);
    await assert.rejects(auth.refreshAuthSession("first"), { name: "AbortError" });
    assert.equal(harness.snapshot, replacement);
    assert.equal(harness.clearCalls, 0);
    assert.equal(harness.setTokenCalls, 0);
  });
}

test("an account lookup finishing with the original token keeps the in-flight request valid", async t => {
  const harness = { snapshot: { accessToken: "first", user: null } };
  installBrowserGlobals(t, { fetchImpl: async () => {
    harness.snapshot = { accessToken: "first", user: { id: 1 } };
    return new Response(null, { status: 204 });
  } });
  const client = await loadApiClient(harness);
  assert.equal((await client.apiFetch("/api/admin/access")).status, 204);
});

for (const phase of ["request", "refresh"]) {
  test(`account change during ${phase} stops a pending API write before retry`, async (t) => {
    const replacement = { accessToken: "second", user: { id: 2 } };
    const harness = {
      snapshot: { accessToken: "first", user: { id: 1 } },
      refreshAuthSession: async () => {
        assert.equal(phase, "refresh");
        harness.snapshot = replacement;
        return replacement.accessToken;
      },
    };
    let calls = 0;
    installBrowserGlobals(t, { fetchImpl: async () => {
      calls += 1;
      if (phase === "request") harness.snapshot = replacement;
      return new Response(null, { status: 401 });
    } });
    const client = await loadApiClient(harness);
    await assert.rejects(client.apiFetch("/api/projects", { method: "POST" }), { name: "AbortError" });
    assert.equal(calls, 1);
  });
}

test("apiFetch refreshes from the cookie and retries the request once", async (t) => {
  const authorization = [];
  const responses = [new Response(null, { status: 401 }), new Response(null, { status: 204 })];
  installBrowserGlobals(t, {
    fetchImpl: async (_path, init) => {
      authorization.push(new Headers(init.headers).get("Authorization"));
      return responses.shift();
    },
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    clearCalls: 0,
    refreshCalls: 0,
    refreshAuthSession: async (staleAccessToken) => {
      harness.refreshCalls += 1;
      assert.equal(staleAccessToken, "access-old");
      harness.snapshot = { accessToken: "access-new", user: null };
      return "access-new";
    },
  };
  const client = await loadApiClient(harness);

  const response = await client.apiFetch("/api/datasets/299/uploads/chunks/batch", {
    method: "POST",
    body: new FormData(),
  });

  assert.equal(response.status, 204);
  assert.equal(harness.refreshCalls, 1);
  assert.deepEqual(authorization, ["Bearer access-old", "Bearer access-new"]);
  assert.equal(harness.clearCalls, 0);
});

test("apiFetch does not hide a refresh failure behind the original 401", async (t) => {
  installBrowserGlobals(t, {
    fetchImpl: async () => new Response(null, { status: 401 }),
  });
  const refreshFailure = Object.assign(new Error("인증 서버 연결 실패"), { status: 503 });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    clearCalls: 0,
    refreshAuthSession: async () => {
      throw refreshFailure;
    },
  };
  const client = await loadApiClient(harness);

  await assert.rejects(
    client.apiFetch("/api/datasets/299/uploads/chunks/batch", { method: "POST" }),
    (error) => error === refreshFailure,
  );
  assert.equal(harness.clearCalls, 0);
});

test("apiFetch aborts an API request that never answers", async (t) => {
  let requestSignal;
  installBrowserGlobals(t, {
    fetchImpl: async (_path, init) => {
      requestSignal = init.signal;
      return new Promise(() => {});
    },
    setTimeoutImpl: (callback) => setTimeout(callback, 0),
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    clearCalls: 0,
    refreshCalls: 0,
    refreshAuthSession: async () => {
      harness.refreshCalls += 1;
      return "access-new";
    },
  };
  const client = await loadApiClient(harness);

  const outcome = await Promise.race([
    client.apiFetch("/api/datasets/299/uploads/chunks/batch", { method: "POST" }).then(
      () => ({ state: "resolved" }),
      (error) => ({ state: "rejected", error }),
    ),
    new Promise((resolve) => setTimeout(
      () => resolve({ state: "still-pending" }),
      25,
    )),
  ]);

  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /서버 응답.*시간/);
  assert.doesNotMatch(outcome.error.message, /업로드/);
  assert.equal(requestSignal.aborted, true);
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.clearCalls, 0);
});

test("a multi-bundle upload follows its durable merge job instead of extending one HTTP request", async (t) => {
  const requestedDeadlines = [];
  const requests = [];
  installBrowserGlobals(t, {
    fetchImpl: async (path, init) => {
      requests.push([path, init?.body ?? null]);
      const body = path === "/api/datasets/upload-commit"
        ? {
            datasets: [{
              id: 391,
              project_id: 113,
              name: "forklift_training",
              image_count: 0,
              annotation_count: 0,
              class_count: 0,
              created_at: "2026-09-04T06:17:41Z",
              status: "pending",
              is_merged: true,
              merge_purpose: "merge",
            }],
            job_id: 77,
          }
        : {
            job_id: 77,
            state: "done",
            phase: "done",
            total: 104_822,
            processed: 104_822,
            failed: 0,
            image_total: 104_822,
            image_processed: 104_822,
            datasets: [],
          };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    setTimeoutImpl: (callback, delay) => {
      requestedDeadlines.push(delay);
      return setTimeout(callback, delay);
    },
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    clearCalls: 0,
    refreshCalls: 0,
    refreshAuthSession: async () => {
      harness.refreshCalls += 1;
      return "access-new";
    },
  };
  const client = await loadApiClient(harness);

  const reserved = await client.commitUploadDatasets([301, 302], null, "forklift_training");
  await client.waitForUploadMerge(reserved, null);

  assert.equal(reserved.job_id, 77);
  assert.deepEqual(requests, [
    ["/api/datasets/upload-commit", JSON.stringify({ dataset_ids: [301, 302], name: "forklift_training" })],
    ["/api/jobs/77", null],
  ]);
  assert.deepEqual(requestedDeadlines, [120_000, 120_000]);
  assert.equal(harness.refreshCalls, 0);
  await client.commitUploadDatasets([303], null, undefined, true);
  assert.deepEqual(requests.at(-1), [
    "/api/datasets/upload-commit", JSON.stringify({ dataset_ids: [303], confirm_labeling: true }),
  ]);
});

test("apiFetch preserves an explicit caller cancellation", async (t) => {
  let requestSignal;
  installBrowserGlobals(t, {
    fetchImpl: async (_path, init) => {
      requestSignal = init.signal;
      return new Promise(() => {});
    },
  });
  const harness = {
    snapshot: { accessToken: "access-old", user: null },
    clearCalls: 0,
    refreshCalls: 0,
    refreshAuthSession: async () => {
      harness.refreshCalls += 1;
      return "access-new";
    },
  };
  const client = await loadApiClient(harness);
  const controller = new AbortController();
  const cancellation = new DOMException("사용자가 요청을 취소했습니다.", "AbortError");

  const request = client.apiFetch("/api/datasets/299/uploads/chunks/batch", {
    method: "POST",
    signal: controller.signal,
  });
  controller.abort(cancellation);

  await assert.rejects(request, (error) => error === cancellation);
  assert.equal(requestSignal.aborted, true);
  assert.equal(requestSignal.reason, cancellation);
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.clearCalls, 0);
});

test("a storage event adopts the access token renewed by another tab", async (t) => {
  const storageListeners = [];
  installBrowserGlobals(t, { fetchImpl: async () => new Response(null, { status: 500 }) });
  globalThis.window.addEventListener = (type, listener) => {
    if (type === "storage") storageListeners.push(listener);
  };
  const harness = {
    stored: {
      accessToken: "access-old",
      user: { id: 129, email: null, username: null, identities: [] },
    },
    cacheClearCalls: 0,
  };
  const store = await loadAuthStore(harness);
  assert.equal(store.getAuthSnapshot().accessToken, "access-old");

  harness.stored = {
    ...harness.stored,
    accessToken: "access-new",
  };
  assert.equal(storageListeners.length, 1);
  storageListeners[0](new Event("storage"));

  assert.equal(store.getAuthSnapshot().accessToken, "access-new");
});

// auth-service v1.3.0 still returns refresh_token in the body; later versions only set the cookie.
for (const [server, body] of [
  ["cookie only", { access_token: "access-1" }],
  ["cookie and body", { access_token: "access-1", refresh_token: "private-refresh" }],
]) {
  test("login, refresh and logout never keep a refresh token in JavaScript: " + server, async (t) => {
    const h = await pageHarness(t, "/login?next=%2Fmembers", (url) => {
      if (url === "/auth/login") return response(body);
      if (url === "/auth/token/refresh") return response({ ...body, access_token: "access-2" });
      if (url === "/auth/logout") return response(null, 204);
    });
    await h.submit(h.mount("LoginPage"), { identifier: "member", password: "pass1234" });
    assert.deepEqual(h.destinations, ["/members"]);
    assert.deepEqual(h.store.getAuthSnapshot(), {
      accessToken: "access-1", user: { ...member, identities: ["local"] },
    });

    assert.equal(await h.auth.refreshAuthSession("access-1"), "access-2");
    const stored = [...h.local.values()].join();
    assert.match(stored, /access-2/);
    assert.doesNotMatch(stored, /refresh/i);

    await h.auth.logoutCurrentSession();
    const logout = h.requests.at(-1);
    assert.equal(logout.url, "/auth/logout");
    assert.equal(logout.init.method, "POST");
    assert.equal(logout.init.body, undefined);
    assert.equal(h.store.getAuthSnapshot().accessToken, null);
  });

  test("OAuth login completes without a refresh token in JavaScript: " + server, async (t) => {
    const h = await pageHarness(t, "/auth/callback?code=one-time", (url) => (
      url === "/auth/oauth/exchange" ? response(body) : undefined));
    await h.auth.exchangeOAuthCodeOnce("one-time");
    assert.equal(h.store.getAuthSnapshot().accessToken, "access-1");
    assert.doesNotMatch([...h.local.values()].join(), /refresh/i);
  });
}

test("a session saved by the previous release stays signed in and drops its refresh token", async (t) => {
  installBrowserGlobals(t, { fetchImpl: async () => new Response(null, { status: 500 }) });
  globalThis.window.addEventListener = () => {};
  const user = { id: 129, email: null, username: null, identities: [] };
  const harness = {
    stored: { accessToken: "access-old", refreshToken: "refresh-old", user },
    cacheClearCalls: 0,
  };
  const store = await loadAuthStore(harness);

  assert.deepEqual(store.getAuthSnapshot(), { accessToken: "access-old", user });
  assert.deepEqual(harness.stored, { accessToken: "access-old", user });
  assert.equal(harness.cacheClearCalls, 0);
});

test("an interrupted upload is labeled as paused instead of keeping an active ETA", async () => {
  const source = await readFile(
    new URL("../src/pages/UploadPage.tsx", import.meta.url),
    "utf8",
  );
  const startUpload = source.indexOf("const startUpload = async");
  const catchStart = source.indexOf("const resumable = isResumableUploadError(reason)", startUpload);
  const finallyStart = source.indexOf("} finally {", catchStart);
  assert.ok(startUpload >= 0 && catchStart > startUpload && finallyStart > catchStart);
  const failurePath = source.slice(catchStart, finallyStart);

  assert.match(
    failurePath,
    /setLiveProgress\(\(current\) => \(\{[\s\S]*stage: "idle",[\s\S]*etaSeconds: null/,
  );
  assert.match(failurePath, /current: "업로드 일시 중지 · 이어 올리기 가능"/);
  assert.ok(
    failurePath.indexOf("setLiveProgress") < failurePath.indexOf("setError"),
    "the active progress state must stop before the failure is surfaced",
  );
});

test("upload refreshes a soon-expiring JWT before sending the request body", async t => {
  const now = Math.floor(Date.now() / 1000);
  const jwt = "jwt." + Buffer.from(JSON.stringify({ iat: now - 810, exp: now + 90 })).toString("base64url") + ".sig";
  const calls = [];
  installBrowserGlobals(t, { fetchImpl: async (_path, init) => {
    calls.push(new Headers(init.headers).get("Authorization"));
    return new Response(null, { status: 204 });
  } });
  const harness = {
    snapshot: { accessToken: jwt, user: { id: 18 } },
    refreshAuthSession: async token => {
      assert.equal(token, jwt);
      harness.snapshot.accessToken = "rotated";
      return "rotated";
    },
  };
  const client = await loadApiClient(harness);
  await client.apiFetch("/api/datasets/5/uploads/chunks/batch", { method: "POST", body: new FormData() });
  assert.deepEqual(calls, ["Bearer rotated"]);
});

// No JavaScript copy of the refresh token exists, so a missing cookie also needs a new sign-in.
for (const absent of [true, false]) {
  test("a rejected or missing refresh cookie waits for sign-in without replaying a token, absent=" + absent, async t => {
    const requests = [];
    installBrowserGlobals(t, {
      fetchImpl: async (_, init) => {
        requests.push(init);
        return Response.json({
          detail: absent ? "no refresh token" : "invalid refresh token",
        }, { status: 401 });
      },
      locks: { request: async (_name, _opts, run) => run() },
    });
    const harness = {
      snapshot: { accessToken: "access-old", user: { id: 18 } },
      storedSnapshot: null, clearCalls: 0, setTokenCalls: 0,
    };
    const auth = await loadAuthApi(harness);
    let resume;
    const ready = new Promise(resolve => {
      harness.waitForSignIn = id => new Promise(done => {
        assert.equal(id, 18);
        resume = done;
        resolve();
      });
    });
    const pending = auth.refreshAuthSession();
    await ready;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body, undefined);
    assert.equal(harness.clearCalls, 0);
    assert.equal(harness.snapshot.needsLogin, true);
    resume("access-recovered");
    assert.equal(await pending, "access-recovered");
  });
}

function installUploadTransport(t) {
  const requests = [], timers = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  installBrowserGlobals(t, {
    fetchImpl: () => assert.fail("upload bypassed the progress transport"),
    setTimeoutImpl: (fn, ms) => {
      const id = Symbol();
      timers.set(id, {fn, ms});
      return id;
    },
  });
  window.clearTimeout = id => timers.delete(id);
  globalThis.XMLHttpRequest = class {
    upload = {};
    headers = new Headers();
    open(method, path) { this.method = method; this.path = path; }
    setRequestHeader(key, value) { this.headers.set(key, value); }
    getResponseHeader(key) { return this.responseHeaders?.get(key); }
    send(body) { this.body = body; requests.push(this); }
    abort() { this.aborted = true; this.onabort(); this.onloadend(); }
    complete(status, text = "", headers = {}) {
      this.status = status;
      this.responseHeaders = new Headers(headers);
      this.responseText = text;
      this.onload();
      this.onloadend();
    }
  };
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else delete globalThis.XMLHttpRequest;
  });
  return { requests, timers };
}

const uploadPath = "/api/datasets/415/uploads/chunks/batch";

test("an upload retains its body, owner, progress hook and workspace across a 401", async t => {
  const { requests, timers } = installUploadTransport(t);
  const harness = {
    snapshot: { accessToken: "old", user: { id: 14 } },
    refreshAuthSession: async () => {
      harness.snapshot.accessToken = "new";
      return "new";
    },
  };
  const client = await loadApiClient(harness);
  const progress = [], body = new FormData();
  const uploading = client.apiFetch(uploadPath, {
    method: "POST", workspaceId: 42, body, onUploadProgress: ratio => progress.push(ratio),
  });
  requests[0].complete(401);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].headers.get("authorization"), "Bearer old");
  assert.equal(requests[1].headers.get("authorization"), "Bearer new");
  assert(requests.every(r => r.headers.get("x-workspace-id") === "42" && r.body === body));
  requests[1].upload.onprogress({ loaded: 2, total: 4, lengthComputable: true });
  requests[1].upload.onload();
  requests[1].complete(204);
  assert.equal((await uploading).status, 204);
  assert.deepEqual(progress, [0.5, 1]);
  assert.equal(timers.size, 0);
});

test("a stalled upload times out after 30 seconds of no new bytes, genuine progress resets the timer", async t => {
  const { requests, timers } = installUploadTransport(t);
  const client = await loadApiClient({ snapshot: { accessToken: "old", user: null } });
  const uploading = client.apiFetch(uploadPath, { method: "POST", body: new FormData(), onUploadProgress() {} });
  const original = [...timers.keys()][0];
  requests[0].upload.onprogress({loaded: 2, total: 100, lengthComputable: true});
  assert(!timers.has(original));
  const [active] = timers.keys();
  requests[0].upload.onprogress({loaded: 2, total: 100, lengthComputable: true});
  assert.equal(timers.size, 1);
  assert.equal(timers.get(active).ms, 30000);
  timers.get(active).fn();
  await assert.rejects(uploading, { name: "ApiRequestTimeoutError", status: 0 });
  assert(requests[0].aborted);
  assert.equal(timers.size, 0);
});

test("the upload transport handles a caller cancellation and rate limits", async t => {
  const { requests, timers } = installUploadTransport(t);
  const client = await loadApiClient({ snapshot: { accessToken: "old", user: null } });
  const controller = new AbortController();
  const init = {method: "POST", body: new FormData(), onUploadProgress() {}};
  const cancelled = client.apiFetch(uploadPath, { ...init, signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert(requests[0].aborted);
  const limited = client.apiFetch(uploadPath, init);
  requests[1].complete(429, "busy", { "Retry-After": "12" });
  await assert.rejects(client.responseOrThrow(await limited), { status: 429, retryAfterMs: 12000 });
  await assert.rejects(client.responseOrThrow(new Response("busy", {
    status: 503, headers: { "Retry-After": new Date(Date.now() + 10000).toUTCString() },
  })), error => error.retryAfterMs > 8000 && error.retryAfterMs <= 10000);
  assert.equal(timers.size, 0);
});
