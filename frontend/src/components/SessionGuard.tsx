import { useEffect, useLayoutEffect, useRef } from "react";

import { accessRefreshDelay, refreshAuthSession } from "../api/auth";
import { clearAuthSession, getAuthSnapshot, mountSessionRecovery, syncAuthSessionFromStorage, type AuthSnapshot } from "../store/auth";

// Background uploads also check expiry in apiFetch. Idle hidden tabs don't
// need timers, and a suspended page must re-check the clock when it wakes.
function watchExpiry(token: string) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let renewing = false;
  let backoff = 5_000;
  const schedule = () => {
    window.clearTimeout(timer);
    if (signal.aborted || renewing || document.hidden || !navigator.onLine) return;
    const current = syncAuthSessionFromStorage(true);
    if (current.accessToken !== token) return;
    const delay = accessRefreshDelay(token);
    if (delay === null) return;
    timer = window.setTimeout(renew, Math.min(delay, 2_147_483_647));
  };
  const renew = async () => {
    if (signal.aborted || document.hidden || !navigator.onLine || getAuthSnapshot().accessToken !== token) return;
    renewing = true;
    try {
      await refreshAuthSession(token, signal);
    } catch {
      // No session transition on temporary outages. Bound the retry rate.
      if (!signal.aborted && getAuthSnapshot().accessToken === token) {
        timer = window.setTimeout(schedule, backoff);
        backoff = Math.min(60_000, backoff * 2);
      }
    } finally {
      renewing = false;
    }
  };
  document.addEventListener("visibilitychange", schedule, { signal });
  window.addEventListener("pageshow", schedule, { signal });
  window.addEventListener("online", schedule, { signal });
  schedule();
  return () => {
    controller.abort();
    window.clearTimeout(timer);
  };
}

export function SessionGuard({ session }: { session: AuthSnapshot }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(mountSessionRecovery, []);
  useEffect(() => {
    if (session.accessToken) return watchExpiry(session.accessToken);
  }, [session.accessToken]);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    const stay = (event: Event) => event.preventDefault();
    const sync = () => syncAuthSessionFromStorage(true);
    window.addEventListener("annodock:before-navigate", stay);
    window.addEventListener("focus", sync);
    return () => {
      window.removeEventListener("annodock:before-navigate", stay);
      window.removeEventListener("focus", sync);
      modal.close();
    };
  }, [session.needsLogin]);

  if (!session.needsLogin || !session.user) return null;
  const discard = () => {
    if (window.confirm("저장하지 않은 변경 사항과 현재 파일 선택이 사라집니다. 작업을 종료할까요?")) {
      clearAuthSession();
    }
  };
  return (
    <dialog ref={dialog} className="dialog session-recovery" aria-labelledby="session-title"
      onKeyDown={event => event.stopPropagation()} onCancel={event => event.preventDefault()}>
      <h2 className="dialog-title" id="session-title">작업을 계속하려면 다시 로그인해 주세요</h2>
      <p>이 탭을 열어 두세요. 새 탭에서 <strong>{session.user.email || session.user.username || "같은 계정"}</strong>으로 로그인하면 업로드와 저장을 자동으로 이어갑니다.</p>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={discard}>작업 종료</button>
        <a className="btn btn-primary" href={`/login?next=/login/resume/${session.user.id}`} target="_blank" rel="noopener">다시 로그인</a>
      </div>
    </dialog>
  );
}
