import assert from "node:assert/strict";
import test from "node:test";
import { find, harness, member, response, settle, tokens } from "./helpers/auth-page-harness.mjs";
import { textOf } from "./helpers/page-harness.mjs";

const user = { ...member, identities: ["local"] };
const key = "annodock:auth:session";
const newTokens = { access_token: "new-access" };
const invalid = () => response({ detail: "invalid refresh token" }, 401);
const jwt = (sub, seconds) => {
  const exp = Math.floor(Date.now() / 1000) + seconds;
  return "jwt." + Buffer.from(JSON.stringify({ sub, iat: exp - 900, exp })).toString("base64url") + ".sig";
};

async function workspace(t, handle) {
  const h = await harness(t, "/projects", handle);
  h.store.setAuthSession(tokens, user);
  h.release = h.store.mountSessionRecovery();
  t.after(h.release);
  return h;
}

for (const status of [200, 400, 401, 403, 422]) {
  test("an HTML " + status + " from a proxy leaves the session available for retry", async t => {
    const h = await workspace(t, url => {
      if (url === "/api/projects") return response({}, 401);
      if (url === "/auth/token/refresh") return new Response("<h1>proxy</h1>", { status });
    });
    await assert.rejects(h.client.apiFetch("/api/projects"), { status: 0 });
    assert.equal(h.store.getAuthSnapshot().accessToken, tokens.access_token);
    assert.equal(h.requests.length, 2);
  });
}

test("a restored session refreshes before ordinary API traffic, even in a background tab", async t => {
  const h = await workspace(t, url => {
    if (url === "/auth/token/refresh") return response(newTokens);
    if (url === "/api/projects") return response({ items: [] });
  });
  h.store.setAuthSession({ ...tokens, access_token: jwt(String(user.id), 60) }, user);
  await h.client.apiFetch("/api/projects");
  assert.deepEqual(h.requests.map(r => r.url), ["/auth/token/refresh", "/api/projects"]);
  assert.equal(h.requests[1].init.headers.get("Authorization"), "Bearer new-access");
});

test("pending annotations keep their body, versions and workspace across same-account sign-in", async t => {
  const h = await workspace(t, (url, init) => {
    if (url === "/auth/token/refresh") return invalid();
    if (url === "/api/images/7/annotations") {
      return init.headers.get("Authorization") === "Bearer new-access" ? response({ version: 13 }) : response({}, 401);
    }
  });
  const boxes = [{ x: 20, y: 40, width: 100, height: 70, class_id: 6 }];
  const saving = h.client.saveImageAnnotations(7, boxes, 28, 12, 3);
  await settle();
  assert.equal(h.store.getAuthSnapshot().needsLogin, true);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(key)), { reauthenticateUserId: user.id });
  const controller = new AbortController();
  const later = h.client.apiFetch("/api/projects", { signal: controller.signal });
  controller.abort();
  await assert.rejects(later, { name: "AbortError" });
  assert.equal(h.requests.length, 2);
  window.localStorage.setItem(key, JSON.stringify({ user, accessToken: "new-access" }));
  h.store.syncAuthSessionFromStorage();
  assert.deepEqual(await saving, { version: 13 });
  assert.equal(h.requests.length, 3);
  for (const { init } of [h.requests[0], h.requests[2]]) {
    assert.equal(init.method, "PUT");
    assert.equal(init.headers.get("X-Workspace-Id"), "28");
    assert.deepEqual(JSON.parse(init.body), { boxes, expected_version: 12, expected_catalog_version: 3 });
  }
});

for (const end of ["logout", "switch", "unmount"]) {
  test("a pending request cannot resume after " + end, async t => {
    const h = await workspace(t);
    h.store.requireSignIn();
    const pending = h.client.apiFetch("/api/projects", { method: "POST" });
    if (end === "logout") h.store.clearAuthSession();
    if (end === "switch") h.store.setAuthSession(newTokens, { ...user, id: 512 });
    if (end === "unmount") h.release();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(h.requests.length, 0);
  });
}

test("a refresh cookie belonging to another account never authorizes the pending request", async t => {
  const h = await workspace(t, url => {
    if (url === "/api/projects") return response({}, 401);
    if (url === "/auth/token/refresh") return response({ ...newTokens, access_token: jwt("777", 900) });
  });
  const pending = h.client.apiFetch("/api/projects");
  await settle();
  assert.equal(h.store.getAuthSnapshot().needsLogin, true);
  h.store.clearAuthSession();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(h.requests.length, 2);
});

for (const method of ["password", "OAuth"]) {
  test(method + " reauthentication refuses to overwrite work from another account", async t => {
    const h = await workspace(t, url => {
      if (url === "/auth/me") return response({ ...user, id: 383 });
    });
    h.store.requireSignIn();
    h.visit("/login?next=/login/resume/" + user.id);
    const page = h.mount("LoginPage");
    if (method === "password") await h.submit(page, { identifier: "test", password: "password" });
    else {
      h.oauth(page);
      h.visit("/auth/callback?code=demo");
      h.mount("OAuthCallbackPage", { strictMode: true });
      await settle();
    }
    assert.match(textOf(find(h.render(), node => node.props.role === "alert")), /작업하던 계정과 다릅니다/);
    assert.equal(h.store.getAuthSnapshot().needsLogin, true);
    assert.deepEqual(JSON.parse(window.localStorage.getItem(key)), { reauthenticateUserId: user.id });
    assert.equal(h.requests.length, 2);
    const pending = h.client.apiFetch("/api/projects", { method: "POST" });
    const aborted = assert.rejects(pending, { name: "AbortError" });
    const switchButton = find(h.render(), node => node.type === "button" && textOf(node).includes("계정으로 전환"));
    assert.ok(switchButton);
    window.confirm = () => false;
    await switchButton.props.onClick();
    assert.equal(h.store.getAuthSnapshot().needsLogin, true);
    window.confirm = message => message.includes("저장하지 않은");
    await switchButton.props.onClick();
    await aborted;
    assert.equal(h.store.getAuthSnapshot().user.id, 383);
    assert.equal(h.destinations.at(-1), "/projects");
    assert.equal(h.requests.some(r => r.url === "/api/projects"), false);
  });
}

test("a stale account switch cannot overwrite a newer session", async t => {
  const h = await workspace(t, url => {
    if (url === "/auth/me") return response({ ...user, id: 383 });
  });
  h.store.requireSignIn();
  h.visit("/login?next=/login/resume/" + user.id);
  await h.submit(h.mount("LoginPage"), { identifier: "test", password: "password" });
  h.store.setAuthSession(newTokens, { ...user, id: 512 });
  window.confirm = () => true;
  await find(h.render(), node => node.type === "button" && textOf(node).includes("계정으로 전환")).props.onClick();
  assert.equal(h.store.getAuthSnapshot().user.id, 512);
  assert.match(textOf(h.render()), /로그인 상태가 바뀌었습니다/);
});

test("a client clock ahead of the server does not keep rotating freshly issued tokens", async t => {
  const h = await workspace(t, url => {
    if (url === "/auth/token/refresh") return response({ ...newTokens, access_token: jwt(String(user.id), -60) });
    if (url === "/api/projects") return response({ items: [] });
  });
  h.store.setAuthSession({ ...tokens, access_token: jwt(String(user.id), -900) }, user);
  await h.client.apiFetch("/api/projects");
  await h.client.apiFetch("/api/projects");
  assert.deepEqual(h.requests.map(r => r.url), ["/auth/token/refresh", "/api/projects", "/api/projects"]);
});

test("a late login callback cannot restore a session after explicit logout", async t => {
  const h = await workspace(t);
  h.store.requireSignIn();
  h.store.clearAuthSession();
  assert.throws(() => h.store.setAuthSession(newTokens, user, user.id), /로그인 상태가 바뀌었습니다/);
  assert.equal(h.store.getAuthSnapshot().user, null);
  assert.equal(window.localStorage.getItem(key), null);
});

test("retrying OAuth with the original account resumes the existing tab", async t => {
  let wrongAccount = true;
  const h = await workspace(t, url => {
    if (url === "/auth/me") return response(wrongAccount ? { ...user, id: 383 } : user);
  });
  h.store.requireSignIn();
  const pending = h.store.waitForSignIn(user.id);
  h.visit("/login?next=/login/resume/" + user.id);
  h.oauth(h.mount("LoginPage"));
  h.visit("/auth/callback?code=first");
  h.mount("OAuthCallbackPage", { strictMode: true });
  await settle();
  const retry = find(h.render(), node => node.type === "a" && textOf(node).includes("원래 계정"));
  wrongAccount = false;
  h.visit(retry.props.href);
  h.oauth(h.mount("LoginPage"));
  h.visit("/auth/callback?code=second");
  h.mount("OAuthCallbackPage", { strictMode: true });
  await settle();
  window.close = () => {};
  assert.match(textOf(h.render()), /원래 작업 탭/);
  assert.equal(await pending, tokens.access_token);
  assert.equal(h.store.getAuthSnapshot().user.id, user.id);
  assert.equal(h.requests.filter(r => r.url === "/auth/oauth/exchange").length, 2);
});
