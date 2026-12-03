import assert from "node:assert/strict";
import test from "node:test";
import { authLink, harness, response, settle } from "./helpers/auth-page-harness.mjs";

const invite = "/invites/team-token?ws=22&from=email#accept";
const nextOf = (path) => new URL(path, "https://annodock.test").searchParams.get("next");

test("an invitation survives login, signup completion and the real login submit", async (t) => {
  const h = await harness(t, `/login?next=${encodeURIComponent(invite)}`);
  const signupLink = authLink(h.mount("LoginPage"), "/signup");
  assert.equal(nextOf(signupLink), invite);
  h.visit(signupLink);
  const signup = h.mount("SignupPage");
  assert.equal(nextOf(authLink(signup, "/login")), invite);
  await h.submit(signup, { username: "member", email: "member@example.test", password: "pass1234", confirmation: "pass1234" });
  assert.deepEqual(h.destinations, []);
  const registered = authLink(h.render(), "/login");
  assert.equal(nextOf(registered), invite);
  h.visit(registered);
  await h.submit(h.mount("LoginPage"), { identifier: "member", password: "pass1234" });
  assert.equal(h.destinations.at(-1), invite);
  assert.equal(h.store.getAuthSnapshot().user.id, 5);
  assert.ok(h.requests.every(({ init }) => !new Headers(init.headers).has("X-Workspace-Id")));
});

test("OAuth started from an invitation returns there after a callback with only a code", async (t) => {
  const h = await harness(t, `/login?next=${encodeURIComponent(invite)}`);
  h.oauth(h.mount("LoginPage"));
  assert.equal(h.destinations.at(-1), "/auth/oauth/naver/authorize");
  h.visit("/auth/callback?code=single-use-code");
  h.mount("OAuthCallbackPage");
  await settle();
  assert.equal(h.destinations.at(-1), invite);
  assert.equal(h.session.size, 0, "a successful callback consumes its tab-local return path");
  assert.ok(h.requests.every(({ init }) => !new Headers(init.headers).has("X-Workspace-Id")));
});

test("an explicit callback next takes precedence over an earlier OAuth return path", async (t) => {
  const h = await harness(t, "/login?next=%2Fprojects");
  h.oauth(h.mount("LoginPage"));
  h.visit(`/auth/callback?code=callback-next&next=${encodeURIComponent(invite)}`);
  h.mount("OAuthCallbackPage");
  await settle();
  assert.equal(h.destinations.at(-1), invite);
  assert.equal(h.session.size, 0);
});

test("a failed OAuth exchange preserves the invitation in the login return link", async (t) => {
  const h = await harness(t, `/login?next=${encodeURIComponent(invite)}`,
    (url) => url === "/auth/oauth/exchange" ? response({ detail: "expired code" }, 400) : undefined);
  h.oauth(h.mount("LoginPage"));
  h.visit("/auth/callback?code=expired");
  h.mount("OAuthCallbackPage");
  await settle();
  assert.equal(nextOf(authLink(h.render(), "/login")), invite);
  assert.equal(h.destinations.length, 1, "failed exchange must not navigate");
  assert.equal(h.session.has("annodock:oauth-return"), false, "failed exchange must not retain the invitation token in session storage");
});

test("OAuth callback clears its stored return path before the exchange resolves", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const h = await harness(t, "/auth/callback?code=still-exchanging",
    (url) => url === "/auth/oauth/exchange" ? pending : undefined);
  h.session.set("annodock:oauth-return", invite);
  h.mount("OAuthCallbackPage");
  try {
    assert.equal(h.session.has("annodock:oauth-return"), false);
    assert.deepEqual(h.destinations, []);
  } finally {
    finish(response({ access_token: "access", refresh_token: "refresh" }));
    await settle();
  }
  assert.equal(h.destinations.at(-1), invite, "return path survives in component state after the key is cleared");
});

for (const query of ["", "?error=access_denied"]) {
  test(`OAuth callback without a code clears the return key${query ? " after provider cancellation" : ""}`, async (t) => {
    const h = await harness(t, `/auth/callback${query}`);
    h.session.set("annodock:oauth-return", invite);
    h.mount("OAuthCallbackPage");
    assert.equal(h.session.has("annodock:oauth-return"), false);
    assert.equal(nextOf(authLink(h.render(), "/login")), invite);
    assert.deepEqual(h.requests, [], "missing codes never start an OAuth exchange");
    assert.deepEqual(h.destinations, []);
  });
}

test("re-entering login removes stale OAuth state but a new provider click saves the current next", async (t) => {
  const h = await harness(t, `/login?next=${encodeURIComponent(invite)}`);
  h.oauth(h.mount("LoginPage"));
  assert.equal(h.session.get("annodock:oauth-return"), invite);
  h.visit("/login?next=%2Fmembers");
  const login = h.mount("LoginPage", { strictMode: true });
  assert.equal(h.session.has("annodock:oauth-return"), false);
  assert.equal(nextOf(authLink(login, "/signup")), "/members");
  h.oauth(login);
  assert.equal(h.session.get("annodock:oauth-return"), "/members");
});

test("StrictMode callback render and effect replay preserve the invitation and exchange only once", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const h = await harness(t, "/auth/callback?code=strict-mode-return",
    (url) => url === "/auth/oauth/exchange" ? pending : undefined);
  h.session.set("annodock:oauth-return", invite);
  h.mount("OAuthCallbackPage", { strictMode: true });
  try {
    assert.deepEqual(h.storageReads.filter(({ key }) => key === "annodock:oauth-return").map(({ value }) => value), [invite, invite]);
    assert.equal(h.session.has("annodock:oauth-return"), false);
  } finally {
    finish(response({ access_token: "access", refresh_token: "refresh" }));
    await settle();
  }
  assert.equal(h.requests.filter(({ url }) => url === "/auth/oauth/exchange").length, 1);
  assert.deepEqual(h.destinations, [invite], "only the active replay may navigate");
});

for (const unsafe of ["https://outside.test/steal", "//outside.test/steal", "/\\outside.test/steal"]) {
  test(`login, signup and OAuth reject an external return path: ${unsafe}`, async (t) => {
    const h = await harness(t, `/login?next=${encodeURIComponent(unsafe)}`);
    const login = h.mount("LoginPage");
    const signupLink = authLink(login, "/signup");
    assert.equal(nextOf(signupLink), "/projects");
    await h.submit(login, { identifier: "member", password: "pass1234" });
    assert.equal(h.destinations.at(-1), "/projects");
    h.visit(`/auth/callback?code=untrusted-next&next=${encodeURIComponent(unsafe)}`);
    h.mount("OAuthCallbackPage");
    await settle();
    assert.equal(h.destinations.at(-1), "/projects");
  });
}

test("OAuth remains usable when session storage is unavailable", async (t) => {
  const h = await harness(t, `/login?next=${encodeURIComponent(invite)}`);
  Object.defineProperty(window, "sessionStorage", { get() { throw new Error("storage disabled"); } });
  assert.doesNotThrow(() => h.oauth(h.mount("LoginPage")));
  assert.equal(h.destinations.at(-1), "/auth/oauth/naver/authorize");
  h.visit("/auth/callback?code=storage-disabled");
  h.mount("OAuthCallbackPage");
  await settle();
  assert.equal(h.destinations.at(-1), "/projects");
});

test("an OAuth response arriving after unmount cannot navigate", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const h = await harness(t, `/auth/callback?code=late&next=${encodeURIComponent(invite)}`,
    (url) => url === "/auth/oauth/exchange" ? pending : undefined);
  h.mount("OAuthCallbackPage");
  h.unmount();
  finish(response({ access_token: "access", refresh_token: "refresh" }));
  await settle();
  assert.deepEqual(h.destinations, []);
});

test("ordinary login and signup links retain their existing default paths", async (t) => {
  const h = await harness(t, "/login");
  assert.equal(authLink(h.mount("LoginPage"), "/signup"), "/signup");
  h.visit("/signup");
  const signup = h.mount("SignupPage");
  assert.equal(authLink(signup, "/login"), "/login");
  await h.submit(signup, { username: "member", email: "member@example.test", password: "pass1234", confirmation: "pass1234" });
  assert.deepEqual(h.destinations, []);
  assert.equal(authLink(h.render(), "/login"), "/login");
});

test("a personal viewer link sends the personal workspace header after visiting a team", async (t) => {
  const h = await harness(t, "/projects?ws=152", url => {
    if (url === "/api/workspaces") return response({ items: [
      { id: 12, kind: "personal", name: "개인", role: "owner" },
      { id: 152, kind: "team", name: "팀", role: "editor" },
    ] });
    if (url === "/api/datasets/440") return response({ id: 440 });
  });
  await h.workspace.initializeWorkspaces(5, "152");
  assert.equal(h.workspace.getActiveWorkspaceId(), 152);
  h.visit("/datasets/440/viewer");
  assert.equal(h.workspace.selectKnownWorkspace(5, new URLSearchParams(window.location.search).get("ws")), true);
  await h.client.getDataset(440);
  assert.equal(new Headers(h.requests.at(-1).init.headers).get("X-Workspace-Id"), "12");
});
