import assert from "node:assert/strict";
import test from "node:test";
import { authLink, find, harness, member, response, settle, tokens } from "./helpers/auth-page-harness.mjs";
import { textOf } from "./helpers/page-harness.mjs";

const signup = "/auth/signup", resend = "/auth/email/verify/resend", verify = "/auth/email/verify";
const refresh = "/auth/token/refresh", reset = "/auth/password/reset";
const user = { ...member, identities: ["local"] };
const credentials = { identifier: "member", password: "pass1234" };
const signupFields = { username: "member", email: "member@EXAMPLE.TEST", password: "pass1234", confirmation: "pass1234" };
const offline = "서버에 연결할 수 없습니다.";
const signupValidation = { detail: [{ type: "string_pattern_mismatch", loc: ["body", "username"],
  msg: "String should match pattern '^[^@]+$'", input: "a@b", ctx: { pattern: "^[^@]+$" } }] };
const resetValidation = { detail: [{ type: "string_too_short", loc: ["body", "new_password"],
  msg: "String should have at least 8 characters", input: "short", ctx: { min_length: 8 } }] };
const noContent = () => response(null, 204);
const unauthorized = () => response({ detail: "invalid token" }, 401);
const accepted = () => response({ message: "If this address needs verification, a verification email will be sent." }, 202);
const unverified = () => response({ detail: { code: "email_not_verified", message: "email verification required" } }, 403);
const invalidToken = () => response({ detail: "invalid or expired verification token" }, 400);
const networkFailure = () => { throw new TypeError("Failed to fetch"); };
const serverError = () => new Response("Internal Server Error", { status: 500 });
const byRole = (tree, role) => find(tree, (node) => node.props.role === role);
const button = (tree, label) => find(tree, (node) => node.type === "button" && textOf(node) === label);
const input = (tree, name) => find(tree, (node) => node.type === "input" && node.props.name === name);
const formWith = (tree, label) => find(tree, (node) => node.type === "form" && button(node, label));
const urls = (h) => h.requests.map(({ url }) => url);
const tokenPath = "/verify-email?token=mail-token";
const clickVerify = (h) => button(h.render(), "이메일 인증하기").props.onClick();

function checkPost(request, url, body, access) {
  assert.equal(request.url, url);
  assert.equal(request.init.method, "POST");
  assert.deepEqual(JSON.parse(request.init.body), body);
  const headers = new Headers(request.init.headers);
  assert.equal(headers.get("Authorization"), access ? "Bearer " + access : null);
  assert.equal(headers.get("Content-Type"), "application/json");
}

function assertEmptyStatus(tree) {
  const status = byRole(tree, "status");
  assert.ok(status, "the live region must be present before submission");
  assert.equal(textOf(status), "");
}

test("the signup username points to a persistent hint with the server rules", async (t) => {
  const h = await harness(t, "/signup");
  const tree = h.mount("SignupPage");
  const username = input(tree, "username");
  assert.equal(username.props.placeholder, "kim");
  assert.equal(username.props["aria-describedby"], "signup-username-hint");
  assert.equal(textOf(find(tree, (node) => node.props.id === username.props["aria-describedby"])), "3 ~ 64자, @ 없이");
});

test("signup completes in place and resends to the address returned by auth-service", async (t) => {
  const h = await harness(t, "/signup?next=%2Fmembers", (url) => url === resend ? accepted() : undefined);
  await h.submit(h.mount("SignupPage"), signupFields);
  const tree = h.render();
  const heading = find(tree, (node) => node.type === "h1");
  assert.equal(textOf(heading), "가입 완료");
  assert.equal(heading.props.tabIndex, -1);
  assert.equal(h.focusedElement, heading);
  const notice = byRole(tree, "status");
  assert.equal(textOf(find(notice, (node) => node.type === "strong")), member.email);
  assert.equal(textOf(notice), member.email + "로 보낸 메일의 링크로 인증하세요. 인증을 마치면 로그인할 수 있어요. 7일 안에 인증하지 않으면 가입이 취소돼요.");
  assert.equal(authLink(tree, "/login"), "/login?next=%2Fmembers");
  assert.equal(textOf(find(tree, (node) => node.type === "a")), "로그인하기");
  assert.equal(find(tree, (node) => node.type === "input"), null);
  assert.equal(button(tree, "인증 메일 다시 보내기").props.className, "btn btn-secondary auth-submit");
  assertEmptyStatus(formWith(tree, "인증 메일 다시 보내기"));
  await h.submit(tree, {});
  assert.deepEqual(h.destinations, []);
  checkPost(h.requests[0], signup, { username: "member", email: signupFields.email, password: signupFields.password });
  checkPost(h.requests[1], resend, { email: member.email });
  assert.match(textOf(h.render()), /받을 수 있는 주소면 메일을 보냈어요\./);
});

for (const [name, failure, message] of [
  ["409", () => response({ detail: "email or username already registered" }, 409), "가입 실패 — 아이디/이메일이 이미 사용 중일 수 있습니다."],
  ["422", () => response(signupValidation, 422), "아이디(3 ~ 64자, @ 없이) · 이메일 · 비밀번호(8 ~ 128자)를 확인하세요."],
  ["500", serverError, "가입하지 못했어요. 잠시 후 다시 시도하세요."],
  ["offline", networkFailure, offline],
]) {
  test("signup failure " + name, async (t) => {
    const h = await harness(t, "/signup", (url) => url === signup ? failure() : undefined);
    await h.submit(h.mount("SignupPage"), { ...signupFields, username: name === "422" ? "a@b" : "member" });
    assert.deepEqual(urls(h), [signup]);
    assert.equal(textOf(byRole(h.render(), "alert")), message);
    assert.deepEqual(h.destinations, []);
  });
}

for (const [code, message] of [
  ["password_breached", "유출된 적이 있는 비밀번호예요. 다른 비밀번호를 사용하세요."],
  ["password_contains_identity", "비밀번호에 아이디나 이메일 앞부분을 넣을 수 없어요."],
]) {
  const rejected = () => response({ detail: { code, message: "password rejected" } }, 422);
  test("signup and reset explain why the password was rejected: " + code, async (t) => {
    const h = await harness(t, "/signup", (url) => url === signup || url === reset ? rejected() : undefined);
    await h.submit(h.mount("SignupPage"), signupFields);
    assert.equal(textOf(byRole(h.render(), "alert")), message);

    h.visit("/reset?token=t");
    const form = formWith(h.mount("PasswordResetPage"), "변경");
    await h.submit(form, { token: "t", "new-password": "password1", confirmation: "password1" });
    assert.equal(textOf(byRole(h.render(), "alert")), message);
    assert.deepEqual(h.destinations, []);
  });
}

test("a verification link without a token only offers resend and disables it during delivery", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const h = await harness(t, "/verify-email?ws=12", (url) => url === resend ? pending : undefined);
  const tree = h.mount("VerifyEmailPage");
  assert.equal(h.navigation.appHref("/verify-email?token=t"), "/verify-email?token=t");
  assert.equal(authLink(tree, "/login"), "/login");
  assert.deepEqual(urls(h), []);
  assert.equal(button(tree, "이메일 인증하기"), null);
  assert.equal(button(tree, "인증 메일 다시 받기").props.className, "btn btn-primary auth-submit");
  assertEmptyStatus(tree);
  const email = input(tree, "email");
  assert.equal(email.props.type, "email");
  assert.equal(email.props.placeholder, "you@example.com");
  assert.equal(email.props.required, true);
  assert.equal(textOf(find(tree, (node) => node.type === "label" && node.props.htmlFor === email.props.id)), "가입 이메일");
  const delivery = h.submit(tree, { email: member.email });
  assert.equal(button(h.render(), "전송 중…").props.disabled, true);
  checkPost(h.requests[0], resend, { email: member.email });
  finish(accepted());
  await delivery;
  const status = byRole(h.render(), "status");
  assert.equal(textOf(status), "받을 수 있는 주소면 메일을 보냈어요.");
  assert.equal(status.props.children.props.className, "banner-info auth-banner");
  assert.equal(status.props.children.props.role, undefined);
});

for (const [name, failure, message] of [
  ["429", () => response({ detail: "rate limit exceeded" }, 429), "메일을 요청하지 못했어요. 잠시 후 다시 시도하세요."],
  ["offline", networkFailure, offline],
]) {
  test("resend failure " + name, async (t) => {
    const h = await harness(t, "/verify-email", (url) => url === resend ? failure() : undefined);
    await h.submit(h.mount("VerifyEmailPage"), { email: member.email });
    assert.deepEqual(urls(h), [resend]);
    assert.equal(textOf(byRole(h.render(), "alert")), message);
    assert.equal(button(h.render(), "인증 메일 다시 받기").props.disabled, false);
  });
}

test("a signed-in member verifies with Bearer auth and returns to next after 1.2 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await harness(t, tokenPath + "&next=%2Fmembers", (url) => url === verify ? noContent() : undefined);
  h.store.setAuthSession(tokens, user);
  assertEmptyStatus(h.mount("VerifyEmailPage"));
  const verification = clickVerify(h);
  assert.equal(button(h.render(), "인증 중…").props.disabled, true);
  await verification;
  checkPost(h.requests[0], verify, { token: "mail-token" }, tokens.access_token);
  const status = byRole(h.render(), "status");
  assert.equal(textOf(status), "이메일 인증이 완료됐어요. 잠시 뒤 이동해요.");
  assert.equal(status.props.children.props.className, "banner-info auth-lead");
  assert.equal(status.props.children.props.role, undefined);
  t.mock.timers.tick(1199);
  await settle();
  assert.deepEqual(h.destinations, []);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(h.destinations, ["/members"]);
});

for (const afterTimer of [false, true]) {
  test("leaving the verified page cancels navigation " + (afterTimer ? "during destination lookup" : "before the timer"), async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let finish;
    const lookup = new Promise((resolve) => { finish = resolve; });
    const h = await harness(t, tokenPath, (url) => {
      if (url === verify) return noContent();
      if (url === "/api/admin/access") return lookup;
    });
    h.store.setAuthSession(tokens, user);
    h.mount("VerifyEmailPage");
    await clickVerify(h);
    h.render();
    if (afterTimer) t.mock.timers.tick(1200);
    h.unmount();
    finish(response({ admin: false }));
    t.mock.timers.tick(1200);
    await settle();
    assert.deepEqual(urls(h), afterTimer ? [verify, "/api/admin/access"] : [verify]);
    assert.deepEqual(h.destinations, []);
  });
}

for (const result of ["verified", "refresh rejected", "second 401"]) {
  test("verification 401 with one refresh: " + result, async (t) => {
    const h = await harness(t, tokenPath, (url, init) => {
      if (url === verify) return new Headers(init.headers).get("Authorization") === "Bearer access" || result === "second 401"
        ? unauthorized() : noContent();
      if (url === refresh) return result === "refresh rejected"
        ? response({ detail: "invalid refresh token" }, 401) : response({ access_token: "renewed" });
    });
    h.store.setAuthSession(tokens, user);
    h.mount("VerifyEmailPage");
    await clickVerify(h);
    const retried = result !== "refresh rejected";
    assert.deepEqual(urls(h), retried ? [verify, refresh, verify] : [verify, refresh]);
    checkPost(h.requests[0], verify, { token: "mail-token" }, "access");
    if (retried) checkPost(h.requests[2], verify, { token: "mail-token" }, "renewed");
    assert.equal(textOf(byRole(h.render(), "status")), result === "verified"
      ? "이메일 인증이 완료됐어요. 잠시 뒤 이동해요." : "가입한 계정으로 로그인하면 바로 인증이 끝나요.");
  });
}

test("a visitor can retry login, establish a session and finish verification in place", async (t) => {
  let rejectLogin = true;
  const h = await harness(t, tokenPath, (url) => {
    if (url === "/auth/login" && rejectLogin) return response({ detail: "invalid credentials" }, 401);
    if (url === verify) return noContent();
  });
  h.mount("VerifyEmailPage");
  await clickVerify(h);
  const loginForm = h.render();
  assert.deepEqual(urls(h), []);
  assert.equal(textOf(byRole(loginForm, "status")), "가입한 계정으로 로그인하면 바로 인증이 끝나요.");
  await h.submit(loginForm, credentials);
  assert.equal(textOf(byRole(h.render(), "alert")), "로그인 실패 — 아이디 또는 비밀번호를 확인하세요.");
  assert.deepEqual(urls(h), ["/auth/login"]);
  rejectLogin = false;
  const submitted = h.submit(h.render(), credentials);
  assert.equal(button(h.render(), "인증 중…").props.disabled, true);
  await submitted;
  assert.deepEqual(urls(h), ["/auth/login", "/auth/login", "/auth/me", verify]);
  checkPost(h.requests[1], "/auth/login", credentials);
  assert.equal(new Headers(h.requests[2].init.headers).get("Authorization"), "Bearer access");
  checkPost(h.requests[3], verify, { token: "mail-token" }, "access");
  assert.deepEqual(h.store.getAuthSnapshot().user, user);
  assert.equal(textOf(byRole(h.render(), "status")), "이메일 인증이 완료됐어요. 잠시 뒤 이동해요.");
  assert.deepEqual(h.destinations, []);
});

for (const [url, failure, message] of [
  ["/auth/login", networkFailure, offline],
  ["/auth/me", unauthorized, "로그인 실패 — 아이디 또는 비밀번호를 확인하세요."],
  ["/auth/me", networkFailure, offline],
]) {
  test("verification login stays open after " + url + " " + failure.name, async (t) => {
    const h = await harness(t, tokenPath, (path) => path === url ? failure() : undefined);
    h.mount("VerifyEmailPage");
    await clickVerify(h);
    await h.submit(h.render(), credentials);
    assert.equal(textOf(byRole(h.render(), "alert")), message);
    assert.ok(button(h.render(), "로그인하고 인증하기"));
    assert.equal(h.requests.at(-1).url, url);
  });
}

for (const [name, failure, message] of [
  ["400", () => response({ detail: "invalid or expired verification token" }, 400), "링크가 만료됐거나 이미 사용됐거나 다른 계정으로 로그인했어요."],
  ["500", serverError, "인증하지 못했어요. 잠시 후 다시 시도하세요."],
  ["offline", networkFailure, offline],
]) {
  test("the verification recovery action matches the failure " + name, async (t) => {
    const h = await harness(t, tokenPath, (url) => url === verify ? failure() : undefined);
    h.store.setAuthSession(tokens, user);
    h.mount("VerifyEmailPage");
    await clickVerify(h);
    const tree = h.render();
    const alert = byRole(tree, "alert");
    assert.equal(textOf(alert), message);
    assert.equal(alert.props.className, name === "400" ? "banner-danger auth-lead" : "banner-danger auth-banner");
    assert.equal(button(tree, name === "400" ? "인증 메일 다시 받기" : "이메일 인증하기").props.disabled, false);
    assert.equal(Boolean(input(tree, "email")), name === "400");
    assert.deepEqual(urls(h), [verify]);
  });
}

for (const identifier of ["member", "member@example.test"]) {
  test("an unverified login explains the next step and resends the email: " + identifier, async (t) => {
    const h = await harness(t, "/login", (url) => {
      if (url === "/auth/login") return unverified();
      if (url === resend) return accepted();
    });
    await h.submit(h.mount("LoginPage"), { identifier, password: "pass1234" });
    const tree = h.render();
    assert.equal(byRole(tree, "alert"), null);
    assert.match(textOf(tree), /이메일 인증이 필요해요\. 가입할 때 받은 메일의 링크로 인증하세요\./);
    assert.equal(h.store.getAuthSnapshot().accessToken, null);
    assert.deepEqual(h.destinations, []);

    const known = identifier.includes("@");
    assert.equal(Boolean(input(tree, "email")), !known);
    const label = known ? "인증 메일 다시 보내기" : "인증 메일 다시 받기";
    await h.submit(formWith(tree, label), known ? {} : { email: member.email });
    checkPost(h.requests.at(-1), resend, { email: member.email });
    assert.match(textOf(h.render()), /받을 수 있는 주소면 메일을 보냈어요\./);
  });
}

test("a 403 without the verification code stays an ordinary login failure", async (t) => {
  const h = await harness(t, "/login", (url) => url === "/auth/login" ? response({ detail: "blocked" }, 403) : undefined);
  await h.submit(h.mount("LoginPage"), credentials);
  assert.equal(textOf(byRole(h.render(), "alert")), "blocked");
  assert.doesNotMatch(textOf(h.render()), /이메일 인증이 필요해요/);
});

test("the verification link signs a new account in and verifies it with one password entry", async (t) => {
  const h = await harness(t, tokenPath, (url, init) => {
    if (url === "/auth/login") return JSON.parse(init.body).verification_token ? undefined : unverified();
  });
  h.mount("VerifyEmailPage");
  await clickVerify(h);
  await h.submit(h.render(), credentials);
  assert.deepEqual(urls(h), ["/auth/login", "/auth/login", "/auth/me"]);
  checkPost(h.requests[0], "/auth/login", credentials);
  checkPost(h.requests[1], "/auth/login", { ...credentials, verification_token: "mail-token" });
  assert.equal(h.store.getAuthSnapshot().accessToken, "access");
  assert.equal(textOf(byRole(h.render(), "status")), "이메일 인증이 완료됐어요. 잠시 뒤 이동해요.");
});

test("retrying after the account lookup fails completes an already used link", async (t) => {
  let verified = false;
  let lookups = 0;
  const h = await harness(t, tokenPath, (url, init) => {
    if (url === verify) return invalidToken();
    if (url === "/auth/me" && ++lookups === 1) return response({ detail: "unavailable" }, 503);
    if (url === "/auth/login" && !verified) {
      verified = Boolean(JSON.parse(init.body).verification_token);
      return verified ? undefined : unverified();
    }
  });
  h.mount("VerifyEmailPage");
  await clickVerify(h);
  await h.submit(h.render(), credentials);
  assert.ok(byRole(h.render(), "alert"));
  await h.submit(h.render(), credentials);
  assert.equal(textOf(byRole(h.render(), "status")), "이메일 인증이 완료됐어요. 잠시 뒤 이동해요.");
  assert.equal(h.store.getAuthSnapshot().accessToken, "access");
});

test("an expired link keeps a new account signed out and offers resend", async (t) => {
  const h = await harness(t, tokenPath, (url, init) => {
    if (url === "/auth/login") return JSON.parse(init.body).verification_token ? invalidToken() : unverified();
  });
  h.mount("VerifyEmailPage");
  await clickVerify(h);
  await h.submit(h.render(), credentials);
  const tree = h.render();
  assert.equal(textOf(byRole(tree, "alert")), "링크가 만료됐거나 이미 사용됐거나 다른 계정으로 로그인했어요.");
  assert.ok(button(tree, "인증 메일 다시 받기"));
  assert.equal(h.store.getAuthSnapshot().accessToken, null);
});

test("a browser signed in to another account can switch to the new account and verify it", async (t) => {
  const other = { id: 9, email: "other@example.test", username: "other", identities: ["local"] };
  const h = await harness(t, tokenPath, (url, init) => {
    if (url === verify) return invalidToken();
    if (url === "/auth/login") return JSON.parse(init.body).verification_token ? response({ access_token: "new-access" }) : unverified();
  });
  h.store.setAuthSession(tokens, other);
  h.mount("VerifyEmailPage");
  await clickVerify(h);
  button(h.render(), "가입한 계정으로 로그인하기").props.onClick();
  const loginForm = h.render();
  assert.equal(byRole(loginForm, "alert"), null);
  await h.submit(loginForm, credentials);
  assert.deepEqual(h.store.getAuthSnapshot(), { accessToken: "new-access", user });
  assert.equal(textOf(byRole(h.render(), "status")), "이메일 인증이 완료됐어요. 잠시 뒤 이동해요.");
});

for (const [error, query] of [
  ["account_exists_unverified", "?error=account_exists_unverified"],
  ["<b>x</b>", "?error=%3Cb%3Ex%3C%2Fb%3E&code=ignore"],
]) {
  test("OAuth callback handles provider error " + error, async (t) => {
    const h = await harness(t, "/auth/callback" + query);
    h.session.set("annodock:oauth-return", "/members");
    const pending = h.mount("OAuthCallbackPage");
    assert.equal(byRole(pending, "status").props.className, "banner-info auth-lead");
    const tree = h.render(), alert = byRole(tree, "alert");
    const recovery = error === "account_exists_unverified";
    assert.equal(textOf(alert), recovery
      ? "이 이메일로 가입된 계정이 있어요. 비밀번호 찾기로 계정을 되찾은 뒤 다시 SNS 로그인을 시도하세요."
      : "SNS 로그인 실패: <b>x</b>");
    assert.equal(find(tree, (node) => node.props.dangerouslySetInnerHTML), null);
    assert.equal(alert.props.className, "banner-danger auth-lead");
    const resetLink = find(tree, (node) => node.type === "a" && node.props.href === "/password-reset");
    if (recovery) {
      assert.equal(textOf(resetLink), "비밀번호 찾기");
      assert.equal(resetLink.props.className, "btn btn-primary auth-submit");
    } else {
      assert.equal(resetLink, null);
    }
    assert.equal(authLink(tree, "/login"), "/login?next=%2Fmembers");
    assert.equal(h.session.size, 0);
    assert.deepEqual(urls(h), []);
  });
}

for (const [name, reply, message] of [
  ["204", noContent, null],
  ["400", () => response({ detail: "invalid or expired reset token" }, 400), "재설정 실패 — 토큰이 만료되었거나 이미 사용되었습니다."],
  ["422", () => response(resetValidation, 422), "새 비밀번호는 8 ~ 128자로 입력하세요."],
  ["500", serverError, "비밀번호를 변경하지 못했어요. 잠시 후 다시 시도하세요."],
  ["offline", networkFailure, offline],
]) {
  test("password reset confirmation " + name, async (t) => {
    const h = await harness(t, "/reset?token=t", (url) => url === reset ? reply() : undefined);
    const form = formWith(h.mount("PasswordResetPage"), "변경");
    const password = name === "422" ? "short" : "password";
    await h.submit(form, { token: "t", "new-password": password, confirmation: password });
    checkPost(h.requests[0], reset, { token: "t", new_password: password });
    if (message) assert.equal(textOf(byRole(h.render(), "alert")), message);
    assert.deepEqual(h.destinations, message ? [] : ["/login"]);
  });
}
