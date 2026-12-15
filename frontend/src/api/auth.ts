import {
  clearAuthSession,
  getAuthSnapshot,
  requireSignIn,
  waitForSignIn,
  setAuthSession,
  setAuthTokens,
  syncAuthSessionFromStorage,
  type AuthTokens,
  type AuthUser,
} from "../store/auth";

export type OAuthProvider = "naver" | "kakao" | "google" | "github";

export interface SignupResponse {
  id: number;
  email: string;
  username: string;
}

export class AuthApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = "AuthApiError";
  }
}

export class AuthRefreshTimeoutError extends Error {
  readonly status = 0;
  constructor() {
    super(
      "인증 갱신 제한 시간을 초과했습니다. 다른 Annodock 탭을 닫고 이어 올리기를 다시 시도해 주세요.",
    );
    this.name = "AuthRefreshTimeoutError";
  }
}

async function authError(response: Response): Promise<AuthApiError> {
  let message = `인증 요청 실패 (${response.status})`;
  let detail: unknown;
  try {
    const body = await response.json() as { detail?: unknown };
    detail = body.detail;
    if (typeof detail === "string") message = detail;
    else if (Array.isArray(detail)) message = "입력값을 확인해 주세요.";
  } catch {
    // Keep the status fallback for empty/non-JSON responses.
  }
  return new AuthApiError(response.status, message, detail);
}

async function authRequest(
  path: string,
  init: RequestInit = {},
  expectedStatus?: number,
): Promise<Response> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) throw await authError(response);
  if (expectedStatus !== undefined && response.status !== expectedStatus) {
    throw new AuthApiError(
      response.status,
      `인증 서버 응답 코드가 올바르지 않습니다. (예상 ${expectedStatus})`,
    );
  }
  return response;
}

async function authJson<T>(
  path: string,
  init: RequestInit,
  expectedStatus = 200,
): Promise<T> {
  const response = await authRequest(path, init, expectedStatus);
  return await response.json() as T;
}

function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

function assertTokenPair(value: AuthTokens): AuthTokens {
  if (typeof value.access_token !== "string"
    || value.access_token.length === 0
    || typeof value.refresh_token !== "string"
    || value.refresh_token.length === 0) {
    throw new AuthApiError(0, "인증 서버가 올바른 토큰쌍을 반환하지 않았습니다.");
  }
  return value;
}

export function signup(
  username: string,
  email: string,
  password: string,
): Promise<SignupResponse> {
  return authJson("/auth/signup", jsonPost({ username, email, password }), 201);
}

export async function resendVerification(email: string): Promise<void> {
  await authRequest("/auth/email/verify/resend", jsonPost({ email }), 202);
}

export async function verifyEmail(token: string, accessToken: string): Promise<void> {
  await authRequest("/auth/email/verify", jsonPost({ token }, { Authorization: `Bearer ${accessToken}` }), 204);
}

export async function login(
  identifier: string,
  password: string,
): Promise<AuthTokens> {
  return assertTokenPair(await authJson<AuthTokens>(
    "/auth/login",
    jsonPost({ identifier, password }),
  ));
}

export async function refreshTokens(signal?: AbortSignal): Promise<AuthTokens> {
  return assertTokenPair(await authJson<AuthTokens>(
    "/auth/token/refresh",
    { method: "POST", signal },
  ));
}

export async function getCurrentUser(accessToken: string): Promise<AuthUser> {
  const response = await authRequest("/auth/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  }, 200);
  return await response.json() as AuthUser;
}

export async function establishAuthSession(tokens: AuthTokens, resumeUserId?: number): Promise<AuthUser> {
  const validTokens = assertTokenPair(tokens);
  const user = await getCurrentUser(validTokens.access_token);
  if (resumeUserId !== undefined && user.id !== resumeUserId) {
    throw new Error("작업하던 계정과 다릅니다. 원래 계정으로 다시 로그인해 주세요.");
  }
  setAuthSession(validTokens, user, resumeUserId);
  return user;
}

// Client-side claims are only hints for scheduling and detecting a mismatched
// refresh cookie. Every request is still authenticated by the server.
function accessClaims(token: string | null) {
  if (!token) return null;
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload)) as { exp: number; iat: number; sub?: string };
  } catch {
    return null;
  }
}

let clockOffsetMs = 0;

export function accessRefreshDelay(token: string | null): number | null {
  const claims = accessClaims(token);
  if (!claims || !Number.isFinite(claims.exp)) return null;
  const { exp, iat } = claims;
  const margin = Number.isFinite(iat) && exp > iat ? Math.min(120, (exp - iat) / 3) : 120;
  return Math.max(0, (exp - margin) * 1000 - Date.now() + clockOffsetMs);
}

let refreshFlight: { userId: number | undefined; request: Promise<string | null> } | null = null;
const AUTH_REFRESH_LOCK = "annodock:auth-refresh";
const AUTH_REFRESH_DEADLINE_MS = 15_000;

function withRefreshLock<T>(
  signal: AbortSignal,
  callback: () => Promise<T>,
): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks) return callback();
  return navigator.locks.request(
    AUTH_REFRESH_LOCK,
    { mode: "exclusive", signal },
    () => {
      if (signal.aborted) throw signal.reason;
      return callback();
    },
  );
}

async function withRefreshDeadline<T>(
  callback: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new AuthRefreshTimeoutError();
  let timedOut = false;
  let timeoutId: number | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort(timeoutError);
      reject(timeoutError);
    }, AUTH_REFRESH_DEADLINE_MS);
  });
  try {
    return await Promise.race([callback(controller.signal), timeout]);
  } catch (error: unknown) {
    if (timedOut) throw timeoutError;
    throw error;
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
}

function isTerminalRefreshError(error: unknown): boolean {
  return error instanceof AuthApiError
    && error.status === 401
    && (error.detail === "no refresh token" || error.detail === "invalid refresh token");
}

// Prefer the HttpOnly cookie. If the browser lost it, the auth service
// explicitly reports that *no* credential was presented. Only then may the
// lock holder use the latest synchronized pair once. Never replay a rejected
// credential, a stale tab's copy, or an ambiguous timeout.
async function rotateSession(
  signal: AbortSignal,
  session: ReturnType<typeof getAuthSnapshot>,
  readSession: typeof getAuthSnapshot,
): Promise<AuthTokens> {
  try {
    return await refreshTokens(signal);
  } catch (error) {
    if (!(error instanceof AuthApiError) || error.status !== 401) throw error;
    const absent = error.detail === "no refresh token";
    if (isTerminalRefreshError(error)) {
      console.warn("[annodock] refresh", absent ? "cookie_missing" : "credential_rejected");
    }
    const latest = readSession();
    if (!absent || !latest.refreshToken || !latest.user || typeof navigator === "undefined" || !navigator.locks
      || !window.location.origin.startsWith("https://")
      || latest.accessToken !== session.accessToken || latest.refreshToken !== session.refreshToken) {
      throw error;
    }
    signal.throwIfAborted();
    return assertTokenPair(await authJson<AuthTokens>("/auth/token/refresh", {
      ...jsonPost({ refresh_token: latest.refreshToken }), signal, redirect: "error",
    }));
  }
}

export async function refreshAuthSession(
  staleAccessToken?: string | null,
  signal?: AbortSignal | null,
): Promise<string> {
  signal?.throwIfAborted();
  const initial = getAuthSnapshot();
  const token = initial.needsLogin ? null : await rotateAccess(initial, staleAccessToken);
  if (token) return token;
  // Do not hold the cross-tab lock or the refresh deadline while waiting for a
  // person. Each queued request may still be cancelled independently.
  if (!initial.user) throw new DOMException("로그인 상태가 바뀌었습니다.", "AbortError");
  return waitForSignIn(initial.user.id, signal);
}

function rotateAccess(
  initial: ReturnType<typeof getAuthSnapshot>,
  staleAccessToken?: string | null,
): Promise<string | null> {
  const userId = initial.user?.id;
  if (refreshFlight && refreshFlight.userId === userId) return refreshFlight.request;
  const observedAccessToken = staleAccessToken === undefined
    ? initial.accessToken
    : staleAccessToken;

  // A storage event can replace the account while a tab waits for the lock
  // or the refresh response. Only the same account may adopt a rotated pair.
  const readSession = () => {
    const current = syncAuthSessionFromStorage(true);
    if (!initial.user && initial.accessToken && current.accessToken === initial.accessToken) return current;
    if (current.user?.id !== userId || (initial.accessToken && !current.accessToken && !current.needsLogin)) {
      throw new DOMException("로그인 상태가 바뀌었습니다.", "AbortError");
    }
    return current;
  };
  const request = withRefreshDeadline((signal) => (
    withRefreshLock(signal, async () => {
      const synchronized = readSession();
      if (synchronized.needsLogin) return null;
      if (
        synchronized.accessToken
        && synchronized.accessToken !== observedAccessToken
      ) return synchronized.accessToken;

      let tokens: AuthTokens;
      try {
        tokens = await rotateSession(signal, synchronized, readSession);
      } catch (error: unknown) {
        // A different tab may have completed rotation while this request was in
        // flight. Adopt that pair before treating the refresh as a real failure.
        signal.throwIfAborted();
        const latest = readSession();
        if (latest.accessToken && latest.accessToken !== observedAccessToken) {
          return latest.accessToken;
        }
        if (latest.needsLogin) return null;
        if (isTerminalRefreshError(error)) {
          if (latest.user) {
            requireSignIn();
            return null;
          }
          clearAuthSession();
        } else if (error instanceof SyntaxError || (error instanceof AuthApiError && error.status > 0 && error.status < 500)) {
          // A proxy can return HTML or its own 401/403. Keep resumable operations retryable.
          throw new AuthApiError(0, "인증 서버 응답을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.");
        }
        throw error;
      }
      signal.throwIfAborted();
      const latest = readSession();
      if (latest.accessToken && latest.accessToken !== observedAccessToken) return latest.accessToken;
      if (latest.needsLogin) return null;
      const claims = accessClaims(tokens.access_token);
      if (latest.user && claims?.sub !== undefined && claims.sub !== String(latest.user.id)) {
        requireSignIn();
        return null;
      }
      // A fast device clock can make even a freshly issued JWT look expired,
      // repeatedly firing the timer. Measure skew only on a new rotation.
      if (claims && Number.isFinite(claims.iat) && claims.exp > claims.iat) {
        clockOffsetMs = Date.now() - claims.iat * 1000;
      }
      setAuthTokens(tokens);
      return tokens.access_token;
    })
  ))
    .catch((error: unknown) => {
      if (error instanceof AuthRefreshTimeoutError) {
        // The lock holder may have rotated the token immediately before our
        // deadline. Prefer that durable result over pausing a healthy upload.
        const latest = readSession();
        if (latest.accessToken && latest.accessToken !== observedAccessToken) {
          return latest.accessToken;
        }
      }
      throw error;
    })
    .finally(() => {
      if (refreshFlight?.request === request) refreshFlight = null;
    });
  refreshFlight = { userId, request };
  return request;
}

export async function logoutCurrentSession(): Promise<void> {
  const refreshToken = getAuthSnapshot().refreshToken;
  try {
    await authRequest("/auth/logout", jsonPost({ refresh_token: refreshToken }), 204);
  } finally {
    clearAuthSession();
  }
}

export async function requestPasswordReset(identifier: string): Promise<void> {
  await authRequest(
    "/auth/password/reset-request",
    jsonPost({ identifier }),
    202,
  );
}

export async function resetPassword(
  token: string,
  newPassword: string,
): Promise<void> {
  await authRequest(
    "/auth/password/reset",
    jsonPost({ token, new_password: newPassword }),
    204,
  );
}

export function oauthAuthorizeUrl(provider: OAuthProvider): string {
  return `/auth/oauth/${provider}/authorize`;
}

const oauthExchangeFlights = new Map<string, Promise<AuthUser>>();

export function exchangeOAuthCodeOnce(code: string, resumeUserId?: number): Promise<AuthUser> {
  const existing = oauthExchangeFlights.get(code);
  if (existing) return existing;
  const flight = authJson<AuthTokens>(
    "/auth/oauth/exchange",
    jsonPost({ code }),
  ).then(tokens => establishAuthSession(tokens, resumeUserId));
  // Keep the promise for this page lifetime: React StrictMode remounts effects in
  // development, while an OAuth code is intentionally consumable only once.
  oauthExchangeFlights.set(code, flight);
  return flight;
}
