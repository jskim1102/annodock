import { getAdminAccess } from "../api/client";
import { getAuthSnapshot } from "../store/auth";

// The server response is the only source of truth. Keep the last menu visible
// while checking a rotated token for the same account.
let probe: { token: string; userId?: number; request: Promise<boolean> } | null = null;
type AdminVerdict = boolean | "unavailable";
let answer: { token: string; userId?: number; verdict: AdminVerdict } | null = null;
const listeners = new Set<() => void>();

export function subscribeAdminAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function cachedAdminAccess(): AdminVerdict | null {
  const { accessToken, refreshToken, user, needsLogin } = getAuthSnapshot();
  // Preserve a mounted admin page behind the blocking sign-in dialog.
  if (needsLogin && user && answer?.userId === user.id) return answer.verdict;
  if (!accessToken || !refreshToken) return false;
  if (!answer) return null;
  if (answer.userId !== undefined && user && answer.userId !== user.id) return null;
  return answer.token === accessToken || (user && answer.userId === user.id) ? answer.verdict : null;
}

export function probeAdminAccess(): Promise<boolean> {
  const { accessToken, refreshToken, user } = getAuthSnapshot();
  if (!accessToken || !refreshToken) return Promise.resolve(false);
  if (probe?.token === accessToken && (probe.userId === undefined || probe.userId === user?.id)) {
    probe.userId = user?.id;
    if (answer?.token === accessToken) answer.userId = user?.id;
    return probe.request;
  }
  if (cachedAdminAccess() === null) answer = null;

  const request = getAdminAccess().then(({ admin }) => admin);
  probe = { token: accessToken, userId: user?.id, request };
  const publish = (verdict: AdminVerdict) => {
    if (probe?.request !== request) return;
    answer = { token: accessToken, userId: probe.userId, verdict };
    listeners.forEach(listener => listener());
  };
  void request.then(publish, () => {
    publish("unavailable");
    if (probe?.request === request) probe = null;
  });
  return request;
}

export function resetAdminProbe(): void {
  probe = null;
  answer = null;
  listeners.forEach(listener => listener());
}

export async function adminHomePath(): Promise<"/admin" | "/projects"> {
  try {
    return await probeAdminAccess() ? "/admin" : "/projects";
  } catch {
    return "/projects";
  }
}
