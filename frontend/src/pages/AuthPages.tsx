import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";

import {
  AuthApiError,
  authErrorCode,
  establishAuthSession,
  exchangeOAuthCodeOnce,
  login,
  oauthAuthorizeUrl,
  refreshAuthSession,
  requestPasswordReset,
  resendVerification,
  resetPassword,
  signup,
  verifyEmail,
  type OAuthProvider,
} from "../api/auth";
import { Brand } from "../components/AppShell";
import { appHref, marketReturnUrl, navigate } from "../navigation";
import { getAuthSnapshot } from "../store/auth";
import { useTheme } from "../theme";
import { adminHomePath, resetAdminProbe } from "../utils/adminAccess";

const providers = [
  { id: "naver", label: "Naver", supported: true },
  { id: "kakao", label: "Kakao", supported: true },
  { id: "google", label: "Google", supported: true },
  { id: "github", label: "GitHub", supported: true },
] as const;

function ProviderIcon({ provider }: { provider: typeof providers[number]["id"] }) {
  if (provider === "naver") {
    return <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path fill="#03c75a" d="M4 4h5.4l5.2 7.6V4H20v16h-5.4l-5.2-7.6V20H4z" /></svg>;
  }
  if (provider === "kakao") {
    return <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="5" fill="#fee500" /><path fill="#191919" d="M12 5.8c-3.87 0-7 2.45-7 5.47 0 1.96 1.31 3.68 3.29 4.65l-.84 3.06c-.07.27.21.48.44.33l3.67-2.42c.15.01.29.02.44.02 3.87 0 7-2.45 7-5.64 0-3.02-3.13-5.47-7-5.47Z" /></svg>;
  }
  if (provider === "google") {
    return <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285f4" d="M21.35 12.2c0-.66-.06-1.3-.17-1.9H12v3.6h5.24a4.48 4.48 0 0 1-1.94 2.94v2.44h3.14c1.84-1.7 2.91-4.2 2.91-7.08Z" /><path fill="#34a853" d="M12 21.5c2.62 0 4.83-.87 6.44-2.35l-3.14-2.44c-.87.58-1.98.93-3.3.93-2.54 0-4.7-1.72-5.46-4.02H3.28v2.52A9.72 9.72 0 0 0 12 21.5Z" /><path fill="#fbbc05" d="M6.54 13.62a5.84 5.84 0 0 1 0-3.73V7.37H3.28a9.73 9.73 0 0 0 0 8.77l3.26-2.52Z" /><path fill="#ea4335" d="M12 6.36c1.43 0 2.71.49 3.72 1.45l2.79-2.79C16.83 3.44 14.62 2.5 12 2.5a9.72 9.72 0 0 0-8.72 5.37l3.26 2.52C7.3 8.09 9.46 6.36 12 6.36Z" /></svg>;
  }
  return <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56v-2.17c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.72-1.54-2.55-.29-5.23-1.28-5.23-5.68 0-1.26.45-2.29 1.18-3.1-.12-.29-.51-1.46.11-3.05 0 0 .96-.31 3.15 1.18a10.9 10.9 0 0 1 5.74 0c2.19-1.49 3.15-1.18 3.15-1.18.62 1.59.23 2.76.11 3.05.73.81 1.18 1.84 1.18 3.1 0 4.41-2.69 5.38-5.25 5.66.41.35.77 1.05.77 2.12v3.14c0 .31.21.68.8.56A11.52 11.52 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" /></svg>;
}

function formValue(form: HTMLFormElement, name: string): string {
  return String(new FormData(form).get(name) ?? "");
}

function authErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof AuthApiError && error.status === 422) {
    return "입력값을 확인해 주세요.";
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

function requestFailure(error: unknown, fallback: string, messages: Record<number, string> = {}): string {
  if (!(error instanceof AuthApiError)) return "서버에 연결할 수 없습니다.";
  return messages[error.status] ?? fallback;
}

const PASSWORD_REJECTIONS: Record<string, string> = {
  password_breached: "유출된 적이 있는 비밀번호예요. 다른 비밀번호를 사용하세요.",
  password_contains_identity: "비밀번호에 아이디나 이메일 앞부분을 넣을 수 없어요.",
};

function passwordRejection(error: unknown): string | undefined {
  return PASSWORD_REJECTIONS[authErrorCode(error) ?? ""];
}

function pathAfterLogin(
  candidate: string | null = new URLSearchParams(window.location.search).get("next"),
  fallback = "/projects",
): string {
  if (!candidate || !candidate.startsWith("/") || candidate.startsWith("//")) {
    return fallback;
  }
  try {
    const target = new URL(candidate, window.location.origin);
    return target.origin === window.location.origin
      ? `${target.pathname}${target.search}${target.hash}`
      : fallback;
  } catch {
    return fallback;
  }
}

// Admin accounts land on the admin page unless an explicit same-origin path
// was requested (phase15). The probe is reset because the completed login may
// belong to a different account than a cached probe.
async function destinationAfterLogin(candidate?: string | null): Promise<string> {
  resetAdminProbe();
  const path = pathAfterLogin(candidate, "");
  if (path) return path;
  return adminHomePath();
}

function authPathWithNext(
  path: string,
  candidate: string | null = new URLSearchParams(window.location.search).get("next"),
): string {
  const target = new URL(path, window.location.origin);
  if (candidate !== null) target.searchParams.set("next", marketReturnUrl(candidate) ?? pathAfterLogin(candidate));
  return `${target.pathname}${target.search}${target.hash}`;
}

const OAUTH_RETURN_KEY = "annodock:oauth-return";

function storedOAuthReturnPath(): string | null {
  try {
    return window.sessionStorage.getItem(OAUTH_RETURN_KEY);
  } catch {
    return null;
  }
}

function clearStoredOAuthReturnPath(): void {
  try {
    window.sessionStorage.removeItem(OAUTH_RETURN_KEY);
  } catch {
    // Browser storage restrictions must not block authentication.
  }
}

function resumeAccount(path: string): number | undefined {
  const match = /^\/login\/resume\/(\d+)$/.exec(path);
  return match ? Number(match[1]) : undefined;
}

function SignedInAgain() {
  useEffect(() => { window.close(); }, []);
  return <AuthCard><Brand /><p role="status">로그인했습니다. 이 탭을 닫고 원래 작업 탭으로 돌아가세요.</p></AuthCard>;
}

export function LoginPage() {
  const resumeUserId = resumeAccount(pathAfterLogin());
  const [resumed, setResumed] = useState(false);
  const { theme } = useTheme();
  const [error, setError] = useState<string | null>(null);
  const [unverified, setUnverified] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => { clearStoredOAuthReturnPath(); }, []);

  const submitLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const identifier = formValue(event.currentTarget, "identifier").trim();
    const password = formValue(event.currentTarget, "password");
    setSubmitting(true);
    setError(null);
    setUnverified(null);
    try {
      const tokens = await login(identifier, password);
      await establishAuthSession(tokens, resumeUserId);
      if (resumeUserId !== undefined) return setResumed(true);
      const market = marketReturnUrl(new URLSearchParams(window.location.search).get("next"));
      if (market) window.location.assign(market);
      else navigate(await destinationAfterLogin());
    } catch (reason: unknown) {
      if (authErrorCode(reason) === "email_not_verified") setUnverified(identifier);
      else setError(reason instanceof AuthApiError && reason.status === 401
        ? "아이디 또는 비밀번호가 올바르지 않습니다."
        : authErrorMessage(reason, "로그인하지 못했습니다."));
    } finally {
      setSubmitting(false);
    }
  };

  if (resumed) return <SignedInAgain />;
  return (
    <main className="login-screen" data-screen-label="01 로그인">
      <section className="login-hero" aria-label="Annodock 소개">
        <img
          src={theme === "dark" ? "/assets/login-hero-dark.png" : "/assets/login-hero-bright.png"}
          alt="Annodock — 데이터 레이어 비주얼"
        />
        <div className="login-hero-fade" />
        <div className="login-hero-copy">
          <Brand inverse />
          <p>이미지 라벨링부터 모델 학습까지, 한 곳에서</p>
        </div>
      </section>

      <section className="auth-pane">
        <div className="auth-form-wrap">
          <Brand />
          <h1>{resumeUserId === undefined ? "계정에 로그인하세요" : "작업하던 계정으로 로그인하세요"}</h1>

          <div className="oauth-stack">
            {providers.map((provider) => (
              <button
                className="btn btn-secondary oauth-button"
                type="button"
                key={provider.id}
                aria-disabled={!provider.supported}
                disabled={!provider.supported}
                title={provider.supported ? undefined : "아직 지원하지 않습니다"}
                onClick={() => {
                  if (provider.supported) {
                    try {
                      const next = new URLSearchParams(window.location.search).get("next");
                      window.sessionStorage.setItem(OAUTH_RETURN_KEY, marketReturnUrl(next) ?? pathAfterLogin());
                    } catch {
                      if (resumeUserId !== undefined) {
                        setError("작업 계정을 확인하려면 브라우저의 사이트 데이터 저장을 허용해 주세요.");
                        return;
                      }
                    }
                    window.location.assign(oauthAuthorizeUrl(provider.id as OAuthProvider));
                  }
                }}
              >
                <ProviderIcon provider={provider.id} />
                {provider.label} 로 계속하기
              </button>
            ))}
          </div>

          <div className="or-divider"><span>or</span></div>

          <form onSubmit={(event) => void submitLogin(event)}>
            <div className="field">
              <label htmlFor="login-id">아이디 또는 이메일</label>
              <input
                className="input"
                id="login-id"
                name="identifier"
                placeholder="you@example.com"
                autoComplete="username"
                required
                disabled={submitting}
              />
            </div>
            <div className="field">
              <label htmlFor="login-password">비밀번호</label>
              <input
                className="input"
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                disabled={submitting}
              />
            </div>
            <button className="btn btn-primary auth-submit" type="submit" disabled={submitting}>{submitting ? "로그인 중…" : "로그인"}</button>
          </form>

          {error ? <div className="banner-danger auth-banner" role="alert">{error}</div> : null}
          {unverified !== null ? <>
            <div className="banner-info auth-banner" role="status">이메일 인증이 필요해요. 가입할 때 받은 메일의 링크로 인증하세요.</div>
            <ResendVerification email={unverified.includes("@") ? unverified : undefined} />
          </> : null}

          <div className="auth-links">
            {resumeUserId === undefined && <span>계정이 없으신가요? <a href={appHref(authPathWithNext("/signup"))}>회원가입</a></span>}
            <a href={appHref("/password-reset")}>비밀번호를 잊으셨나요?</a>
          </div>
        </div>
      </section>
    </main>
  );
}

function AuthCard({ children }: { children: ReactNode }) {
  return (
    <main className="auth-card-screen">
      <section className="card auth-card">{children}</section>
    </main>
  );
}

function ResendVerification({ email }: { email?: string }) {
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = email ?? formValue(event.currentTarget, "email").trim();
    setSubmitting(true);
    setSent(false);
    setError(null);
    try {
      await resendVerification(address);
      setSent(true);
    } catch (reason) {
      setError(requestFailure(reason, "메일을 요청하지 못했어요. 잠시 후 다시 시도하세요."));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit}>
      {email === undefined && <div className="field">
        <label htmlFor="resend-email">가입 이메일</label>
        <input className="input" id="resend-email" name="email" type="email" placeholder="you@example.com"
          autoComplete="email" required disabled={submitting} />
      </div>}
      <button className={email === undefined ? "btn btn-primary auth-submit" : "btn btn-secondary auth-submit"}
        type="submit" disabled={submitting}>
        {submitting ? "전송 중…" : email === undefined ? "인증 메일 다시 받기" : "인증 메일 다시 보내기"}
      </button>
      <div role="status">{sent && <div className="banner-info auth-banner">받을 수 있는 주소면 메일을 보냈어요.</div>}</div>
      {error && <div className="banner-danger auth-banner" role="alert">{error}</div>}
    </form>
  );
}

function VerifyToken({ token }: { token: string }) {
  const [step, setStep] = useState<"ready" | "verifying" | "login" | "logging-in" | "invalid" | "verified">("ready");
  const [error, setError] = useState<string | null>(null);
  // The token works once, so a retry after a later failure must not send it again.
  const tokenUsedRef = useRef(false);

  useEffect(() => {
    if (step !== "verified") return;
    let active = true;
    const timer = window.setTimeout(async () => {
      const destination = await destinationAfterLogin();
      if (active) navigate(destination);
    }, 1200);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [step]);

  async function verify(access: string, allowRefresh: boolean): Promise<void> {
    try {
      await verifyEmail(token, access);
      setStep("verified");
    } catch (reason) {
      if (reason instanceof AuthApiError && reason.status === 401) {
        const renewed = allowRefresh ? await refreshAuthSession(access).catch(() => null) : null;
        if (renewed) await verify(renewed, false);
        else setStep("login");
      } else if (reason instanceof AuthApiError && reason.status === 400) {
        setStep("invalid");
      } else {
        setStep("ready");
        setError(requestFailure(reason, "인증하지 못했어요. 잠시 후 다시 시도하세요."));
      }
    }
  }

  async function verifySession() {
    setError(null);
    const access = getAuthSnapshot().accessToken;
    if (!access) {
      setStep("login");
      return;
    }
    setStep("verifying");
    await verify(access, true);
  }

  async function loginAndVerify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const identifier = formValue(event.currentTarget, "identifier").trim();
    const password = formValue(event.currentTarget, "password");
    setStep("logging-in");
    setError(null);
    try {
      const tokens = await login(identifier, password).catch((reason: unknown) => {
        if (authErrorCode(reason) !== "email_not_verified") throw reason;
        return null;
      });
      if (tokens) {
        await establishAuthSession(tokens);
        if (tokenUsedRef.current) setStep("verified");
        else await verify(tokens.access_token, false);
        return;
      }
      // New accounts get no session before verification, so verify while logging in.
      // The token is sent only after the 403: auth-service v1.3.0 ignores it and returns 200.
      const verifiedTokens = await login(identifier, password, token);
      tokenUsedRef.current = true;
      await establishAuthSession(verifiedTokens);
      setStep("verified");
    } catch (reason) {
      if (reason instanceof AuthApiError && reason.status === 400) {
        setStep("invalid");
        return;
      }
      setStep("login");
      setError(requestFailure(reason, "로그인 실패 — 아이디 또는 비밀번호를 확인하세요."));
    }
  }

  const notice = step === "verified" ? "이메일 인증이 완료됐어요. 잠시 뒤 이동해요."
    : step === "login" || step === "logging-in" ? "가입한 계정으로 로그인하면 바로 인증이 끝나요."
    : null;
  return <>
    <div role="status">{notice && <div className="banner-info auth-lead">{notice}</div>}</div>
    {step === "invalid" && <>
      <div className="banner-danger auth-lead" role="alert">링크가 만료됐거나 이미 사용됐거나 다른 계정으로 로그인했어요.</div>
      <ResendVerification />
      <button className="btn btn-secondary auth-submit" type="button" onClick={() => setStep("login")}>가입한 계정으로 로그인하기</button>
    </>}
    {(step === "login" || step === "logging-in") && <form onSubmit={loginAndVerify}>
      <div className="field">
        <label htmlFor="verify-id">아이디</label>
        <input className="input" id="verify-id" name="identifier" autoComplete="username" required disabled={step === "logging-in"} />
      </div>
      <div className="field">
        <label htmlFor="verify-password">비밀번호</label>
        <input className="input" id="verify-password" name="password" type="password" autoComplete="current-password" required disabled={step === "logging-in"} />
      </div>
      <button className="btn btn-primary auth-submit" type="submit" disabled={step === "logging-in"}>
        {step === "logging-in" ? "인증 중…" : "로그인하고 인증하기"}
      </button>
    </form>}
    {(step === "ready" || step === "verifying") &&
      <button className="btn btn-primary auth-submit" type="button" onClick={verifySession} disabled={step === "verifying"}>
        {step === "verifying" ? "인증 중…" : "이메일 인증하기"}
      </button>}
    {error && <div className="banner-danger auth-banner" role="alert">{error}</div>}
  </>;
}

export function VerifyEmailPage() {
  const token = new URLSearchParams(window.location.search).get("token");
  return (
    <AuthCard>
      <Brand />
      <h1>이메일 인증</h1>
      {token ? <VerifyToken key={token} token={token} /> : <ResendVerification />}
      <p className="auth-card-link"><a href={appHref(authPathWithNext("/login"))}>로그인으로 돌아가기</a></p>
    </AuthCard>
  );
}

export function SignupPage() {
  const [registeredEmail, setRegisteredEmail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const doneHeadingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (registeredEmail !== null) doneHeadingRef.current?.focus();
  }, [registeredEmail]);

  const submitSignup = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const username = formValue(event.currentTarget, "username").trim();
    const email = formValue(event.currentTarget, "email").trim();
    const password = formValue(event.currentTarget, "password");
    const confirmation = formValue(event.currentTarget, "confirmation");
    if (password !== confirmation) {
      setError("비밀번호가 서로 일치하지 않습니다.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const registered = await signup(username, email, password);
      setRegisteredEmail(registered.email);
    } catch (reason: unknown) {
      setError(passwordRejection(reason) ?? requestFailure(reason, "가입하지 못했어요. 잠시 후 다시 시도하세요.", {
        409: "가입 실패 — 아이디/이메일이 이미 사용 중일 수 있습니다.",
        422: "아이디(3 ~ 64자, @ 없이) · 이메일 · 비밀번호(8 ~ 128자)를 확인하세요.",
      }));
    } finally {
      setSubmitting(false);
    }
  };

  if (registeredEmail !== null) return (
    <AuthCard>
      <Brand />
      <h1 tabIndex={-1} ref={doneHeadingRef}>가입 완료</h1>
      <div className="banner-info auth-lead" role="status">
        <strong>{registeredEmail}</strong>로 보낸 메일의 링크로 인증하세요. 인증을 마치면 로그인할 수 있어요. 7일 안에 인증하지 않으면 가입이 취소돼요.
      </div>
      <ResendVerification email={registeredEmail} />
      <p className="auth-card-link"><a href={appHref(authPathWithNext("/login"))}>로그인하기</a></p>
    </AuthCard>
  );

  return (
    <AuthCard>
      <Brand />
      <h1>회원가입</h1>
      <form onSubmit={(event) => void submitSignup(event)}>
        <div className="field">
          <label htmlFor="signup-username">username</label>
          <input className="input" id="signup-username" name="username" placeholder="kim"
            autoComplete="username" aria-describedby="signup-username-hint" required disabled={submitting} />
          <div className="hint" id="signup-username-hint">3 ~ 64자, @ 없이</div>
        </div>
        <div className="field">
          <label htmlFor="signup-email">email</label>
          <input
            className="input"
            id="signup-email"
            name="email"
            type="email"
            placeholder="you@example.com"
            autoComplete="email"
            required
            disabled={submitting}
          />
        </div>
        <div className="field">
          <label htmlFor="signup-password">비밀번호</label>
          <input
            className="input"
            id="signup-password"
            name="password"
            type="password"
            placeholder="••••••••"
            autoComplete="new-password"
            minLength={8}
            required
            disabled={submitting}
          />
          <div className="hint">8자 이상 · 영문/숫자 포함</div>
        </div>
        <div className="field">
          <label htmlFor="signup-password-confirm">비밀번호 확인</label>
          <input
            className="input"
            id="signup-password-confirm"
            name="confirmation"
            type="password"
            placeholder="••••••••"
            autoComplete="new-password"
            minLength={8}
            required
            disabled={submitting}
          />
        </div>
        <button className="btn btn-primary auth-submit" type="submit" disabled={submitting}>{submitting ? "가입 중…" : "회원가입"}</button>
      </form>
      {error ? <div className="banner-danger auth-banner" role="alert">{error}</div> : null}
      <p className="auth-card-link">이미 계정이 있으신가요? <a href={appHref(authPathWithNext("/login"))}>로그인</a></p>
    </AuthCard>
  );
}

export function PasswordResetPage() {
  const [sent, setSent] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initialToken = new URLSearchParams(window.location.search).get("token") ?? "";

  const submitRequest = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const identifier = formValue(event.currentTarget, "identifier").trim();
    setRequesting(true);
    setError(null);
    try {
      await requestPasswordReset(identifier);
      // Keep the same UI response regardless of whether an account matched.
      setSent(true);
    } catch (reason: unknown) {
      setError(authErrorMessage(reason, "재설정 요청을 보내지 못했습니다."));
    } finally {
      setRequesting(false);
    }
  };

  const submitReset = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const token = formValue(event.currentTarget, "token").trim();
    const password = formValue(event.currentTarget, "new-password");
    const confirmation = formValue(event.currentTarget, "confirmation");
    if (password !== confirmation) {
      setError("새 비밀번호가 서로 일치하지 않습니다.");
      return;
    }
    setResetting(true);
    setError(null);
    try {
      await resetPassword(token, password);
      navigate("/login");
    } catch (reason: unknown) {
      setError(passwordRejection(reason) ?? requestFailure(reason, "비밀번호를 변경하지 못했어요. 잠시 후 다시 시도하세요.", {
        400: "재설정 실패 — 토큰이 만료되었거나 이미 사용되었습니다.",
        422: "새 비밀번호는 8 ~ 128자로 입력하세요.",
      }));
    } finally {
      setResetting(false);
    }
  };

  return (
    <AuthCard>
      <Brand />
      <h1>비밀번호 재설정</h1>
      <div className="auth-step-label">1단계 — 요청</div>
      <form onSubmit={(event) => void submitRequest(event)}>
        <div className="field">
          <label htmlFor="reset-email">email</label>
          <input
            className="input"
            id="reset-email"
            name="identifier"
            type="email"
            placeholder="you@example.com"
            autoComplete="email"
            required
            disabled={requesting}
          />
        </div>
        <button className="btn btn-primary auth-submit" type="submit" disabled={requesting}>{requesting ? "보내는 중…" : "재설정 링크 보내기"}</button>
      </form>
      {sent ? <div className="banner-info auth-banner" role="status">메일을 보냈습니다. 받은편지함을 확인하세요.</div> : null}

      <div className="auth-dashed-divider" />
      <div className="auth-step-label">2단계 — 확정 · 메일 링크로 진입</div>
      <form onSubmit={(event) => void submitReset(event)}>
        <div className="field">
          <label htmlFor="reset-token">토큰</label>
          <input className="input" id="reset-token" name="token" placeholder="메일의 재설정 토큰" defaultValue={initialToken} required disabled={resetting} />
        </div>
        <div className="field">
          <label htmlFor="reset-password">새 비밀번호</label>
          <input className="input" id="reset-password" name="new-password" type="password" placeholder="••••••••" autoComplete="new-password" minLength={8} required disabled={resetting} />
        </div>
        <div className="field">
          <label htmlFor="reset-confirm">새 비밀번호 확인</label>
          <input className="input" id="reset-confirm" name="confirmation" type="password" placeholder="••••••••" autoComplete="new-password" minLength={8} required disabled={resetting} />
        </div>
        <button className="btn btn-primary auth-submit" type="submit" disabled={resetting}>{resetting ? "변경 중…" : "변경"}</button>
      </form>
      {error ? <div className="banner-danger auth-banner" role="alert">{error}</div> : null}
    </AuthCard>
  );
}

export function OAuthCallbackPage() {
  const [error, setError] = useState<string | null>(null);
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const providerError = params.get("error");
  const needsRecovery = providerError === "account_exists_unverified";
  const [resumed, setResumed] = useState(false);
  const [returnPath] = useState(() => {
    const stored = storedOAuthReturnPath();
    return marketReturnUrl(stored) ?? pathAfterLogin(params.get("next") ?? stored, "");
  });

  useEffect(() => {
    // Keep the captured path in state; render-time consumption would lose it
    // when StrictMode calls the initializer again before committing effects.
    clearStoredOAuthReturnPath();
    if (providerError !== null) {
      setError(needsRecovery
        ? "이 이메일로 가입된 계정이 있어요. 비밀번호 찾기로 계정을 되찾은 뒤 다시 SNS 로그인을 시도하세요."
        : `SNS 로그인 실패: ${providerError}`);
      return;
    }
    if (!code) {
      setError("OAuth 인증 코드가 없습니다. 다시 로그인해 주세요.");
      return;
    }
    let active = true;
    const resumeUserId = resumeAccount(returnPath);
    void exchangeOAuthCodeOnce(code, resumeUserId)
      .then(async () => {
        if (!active) return;
        if (resumeUserId !== undefined) return setResumed(true);
        if (marketReturnUrl(returnPath)) {
          window.location.assign(returnPath);
          return;
        }
        const destination = await destinationAfterLogin(returnPath);
        if (active) navigate(destination);
      })
      .catch((reason: unknown) => {
        if (active) setError(authErrorMessage(reason, "OAuth 로그인을 완료하지 못했습니다."));
      });
    return () => { active = false; };
  }, [code, providerError, needsRecovery, returnPath]);

  if (resumed) return <SignedInAgain />;
  return (
    <AuthCard>
      <Brand />
      <h1>소셜 로그인</h1>
      {error
        ? <div className="banner-danger auth-lead" role="alert">{error}</div>
        : <div className="banner-info auth-lead" role="status">로그인을 완료하는 중입니다…</div>}
      {needsRecovery && <a className="btn btn-primary auth-submit" href={appHref("/password-reset")}>비밀번호 찾기</a>}
      <p className="auth-card-link"><a href={appHref(authPathWithNext("/login", returnPath))}>로그인으로 돌아가기</a></p>
    </AuthCard>
  );
}
