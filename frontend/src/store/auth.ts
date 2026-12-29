import { useSyncExternalStore } from "react";

import {
  readStoredJson,
  removeStoredValue,
  writeStoredJson,
} from "../utils/storage";
import { clearAuthenticatedResourceCache } from "../utils/authenticatedResourceCache";

export interface AuthTokens {
  access_token: string;
}

export interface AuthUser {
  id: number;
  email: string | null;
  username: string | null;
  identities: string[];
}

export interface AuthSnapshot {
  accessToken: string | null;
  user: AuthUser | null;
  needsLogin?: true;
}

const SESSION_KEY = "auth:session";
const EMPTY_SNAPSHOT: AuthSnapshot = {
  accessToken: null,
  user: null,
};

function isAuthUser(value: unknown): value is AuthUser {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AuthUser>;
  return typeof candidate.id === "number"
    && (typeof candidate.email === "string" || candidate.email === null)
    && (typeof candidate.username === "string" || candidate.username === null)
    && Array.isArray(candidate.identities)
    && candidate.identities.every((identity) => typeof identity === "string");
}

function loadSnapshot(current?: AuthSnapshot): AuthSnapshot {
  const stored = readStoredJson(SESSION_KEY);
  if (!stored || typeof stored !== "object") return EMPTY_SNAPSHOT;
  // Only a tab already holding this user's work may retain the mounted page.
  // A fresh tab sees no credentials and starts on the normal login screen.
  if ("reauthenticateUserId" in stored && current?.user && stored.reauthenticateUserId === current.user.id) {
    return { ...EMPTY_SNAPSHOT, user: current.user, needsLogin: true };
  }
  const candidate = stored as Partial<AuthSnapshot>;
  if (typeof candidate.accessToken !== "string"
    || candidate.accessToken.length === 0) {
    return EMPTY_SNAPSHOT;
  }
  return {
    accessToken: candidate.accessToken,
    user: isAuthUser(candidate.user) ? candidate.user : null,
  };
}

let snapshot = loadSnapshot();
const listeners = new Set<() => void>();

function publish(next: AuthSnapshot) {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function sameUser(left: AuthUser | null, right: AuthUser | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return left.id === right.id
    && left.email === right.email
    && left.username === right.username
    && left.identities.length === right.identities.length
    && left.identities.every((identity, index) => identity === right.identities[index]);
}

function sameSnapshot(left: AuthSnapshot, right: AuthSnapshot): boolean {
  return left.accessToken === right.accessToken
    && sameUser(left.user, right.user);
}

function persist(next: AuthSnapshot, requireStorage = false) {
  // One JSON record keeps the access token and its user from being restored
  // half-updated after a reload.
  if (!writeStoredJson(SESSION_KEY, next)) {
    if (requireStorage) {
      throw new Error("원래 탭에 로그인 상태를 전달하지 못했습니다. 브라우저의 사이트 데이터 저장 공간을 확인해 주세요.");
    }
    // Never leave an older session restorable. The current tab can continue with
    // the in-memory session.
    removeStoredValue(SESSION_KEY);
  }
  publish(next);
}

// Releases up to v1.12.1 also stored the refresh token; drop that copy.
if (snapshot.accessToken !== null) persist(snapshot);

export function getAuthSnapshot(): AuthSnapshot {
  return snapshot;
}

export function syncAuthSessionFromStorage(
  preserveCurrentWhenEmpty = false,
): AuthSnapshot {
  const stored = loadSnapshot(snapshot);
  if (
    preserveCurrentWhenEmpty
    && !stored.needsLogin
    && stored.accessToken === null
    && (snapshot.needsLogin || snapshot.accessToken !== null)
  ) return snapshot;
  if (sameSnapshot(snapshot, stored)) return snapshot;
  if (snapshot.user?.id !== stored.user?.id || (!stored.accessToken && !stored.needsLogin)) {
    clearAuthenticatedResourceCache();
  }
  publish(stored);
  return snapshot;
}

export function setAuthTokens(tokens: AuthTokens): void {
  if (!tokens.access_token) {
    throw new Error("인증 서버가 올바른 토큰을 반환하지 않았습니다.");
  }
  persist({
    accessToken: tokens.access_token,
    user: snapshot.user,
  });
}

function checkRecovery(userId: number) {
  const stored = readStoredJson(SESSION_KEY) as { reauthenticateUserId?: number } | null;
  if (stored?.reauthenticateUserId !== userId) {
    throw new Error("로그인 상태가 바뀌었습니다. 원래 작업 탭에서 상태를 확인해 주세요.");
  }
}

export function switchRecoveryAccount(tokens: AuthTokens, user: AuthUser, previousId: number): void {
  checkRecovery(previousId);
  saveLogin(tokens, user, true);
}

export function setAuthSession(tokens: AuthTokens, user: AuthUser, resumeUserId?: number): void {
  if (resumeUserId !== undefined) {
    checkRecovery(resumeUserId);
    if (user.id !== resumeUserId) throw new Error("작업하던 계정과 다릅니다.");
  }
  saveLogin(tokens, user, resumeUserId !== undefined);
}

function saveLogin(tokens: AuthTokens, user: AuthUser, requireStorage: boolean): void {
  if (!tokens.access_token) {
    throw new Error("인증 서버가 올바른 토큰을 반환하지 않았습니다.");
  }
  if (snapshot.user?.id !== undefined && snapshot.user.id !== user.id) {
    clearAuthenticatedResourceCache();
  }
  persist({
    accessToken: tokens.access_token,
    user,
  }, requireStorage);
}

export function requireSignIn(): void {
  if (!snapshot.user) return clearAuthSession();
  if (!writeStoredJson(SESSION_KEY, { reauthenticateUserId: snapshot.user.id })) {
    removeStoredValue(SESSION_KEY);
  }
  publish({ ...EMPTY_SNAPSHOT, user: snapshot.user, needsLogin: true });
}

// Public pages (notably email verification) and the market bridge have no
// recovery dialog. They handle missing credentials themselves.
let recoveryMounted = false;
export function mountSessionRecovery() {
  recoveryMounted = true;
  return () => {
    recoveryMounted = false;
    if (snapshot.needsLogin) listeners.forEach(listener => listener());
  };
}

export function waitForSignIn(userId: number, signal?: AbortSignal | null): Promise<string> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (recoveryMounted && !signal?.aborted && snapshot.needsLogin && snapshot.user?.id === userId) return;
      unsubscribe();
      signal?.removeEventListener("abort", check);
      if (signal?.aborted) reject(signal.reason);
      else if (snapshot.user?.id === userId && snapshot.accessToken) resolve(snapshot.accessToken);
      else reject(new DOMException("로그인 상태가 바뀌었습니다.", "AbortError"));
    };
    const unsubscribe = subscribeAuth(check);
    signal?.addEventListener("abort", check, { once: true });
    check();
  });
}

export function clearAuthSession(): void {
  removeStoredValue(SESSION_KEY);
  clearAuthenticatedResourceCache();
  publish(EMPTY_SNAPSHOT);
}

export function subscribeAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAuthSession(): AuthSnapshot {
  return useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key != null && event.key !== `annodock:${SESSION_KEY}`) return;
    syncAuthSessionFromStorage();
  });
}
