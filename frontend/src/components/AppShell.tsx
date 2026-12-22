import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
  type ReactNode,
} from "react";

import { logoutCurrentSession } from "../api/auth";
import {
  getCachedStorageQuota,
  getStorageQuota,
  resetStorageQuotaCache,
  STORAGE_QUOTA_INVALIDATED_EVENT,
  type StorageQuota,
} from "../api/client";
import { getRuns } from "../api/training";
import { appHref, canLeave, followAppLink } from "../navigation";
import { useAuthSession } from "../store/auth";
import { getActiveWorkspaceId, useWorkspace } from "../store/workspace";
import { getAccountPresentation } from "../utils/accountPresentation";
import { cachedAdminAccess, probeAdminAccess, resetAdminProbe, subscribeAdminAccess } from "../utils/adminAccess";
import { formatBytes } from "../utils/formatBytes";
import { Icon } from "./Icon";
import { ThemeToggle } from "./ThemeToggle";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

interface AppShellProps extends PropsWithChildren {
  active?: "projects" | "runs" | "members" | "market" | "labeling-market" | "admin" | "admin-market";
  trainingActive?: boolean | null;
  workspacePlaceholder?: "loading" | "error";
  breadcrumb?: ReactNode;
  mainClassName?: string;
}

const STORAGE_QUOTA_RETRY_MS = 3_000;

export function useAdminNavigation(enabled = true) {
  const { accessToken, user } = useAuthSession();
  const granted = useSyncExternalStore(subscribeAdminAccess, cachedAdminAccess, cachedAdminAccess);
  useEffect(() => {
    if (enabled && accessToken) {
      void probeAdminAccess().catch(() => { /* The menu falls back to ordinary navigation. */ });
    }
  }, [enabled, accessToken, user?.id]);
  return enabled ? granted : null;
}

export function Brand({ inverse = false }: { inverse?: boolean }) {
  return (
    <span className={`brand${inverse ? " brand-inverse" : ""}`}>
      <img className="brand-mark brand-mark-light" src="/assets/annodock-mark-on-light.svg" alt="" />
      <img className="brand-mark brand-mark-dark" src="/assets/annodock-mark-on-dark.svg" alt="" />
      <span className="brand-word">
        Anno<span>dock</span>
      </span>
    </span>
  );
}

export function StorageMeter({ quota = null }: { quota?: StorageQuota | null }) {
  const usageLabel = quota === null
    ? null
    : `${formatBytes(quota.used_bytes)} / ${formatBytes(quota.limit_bytes)}`;
  const ariaLabel = usageLabel === null
    ? "워크스페이스 용량 정보 없음"
    : `워크스페이스 용량 사용 중 ${usageLabel}`;
  const usedPercent = quota && quota.limit_bytes > 0
    ? Math.min(100, quota.used_bytes / quota.limit_bytes * 100) : 0;

  return (
    <div className="storage-meter" role="img" aria-label={ariaLabel} title="워크스페이스 용량">
      <span className="storage-meter-line">
        <span>{usageLabel ?? "—"}</span>
        {quota ? <span>{Math.round(usedPercent)}%</span> : null}
      </span>
      <span className="bar"><i style={{ width: `${usedPercent}%` }} /></span>
    </div>
  );
}

function TrainingStatus({ running }: { running?: boolean | null }) {
  const { viewCache } = useWorkspace();
  const [active, setActive] = useState(viewCache.trainingActive);
  useEffect(() => {
    const update = (value: boolean) => {
      if (viewCache.runs && (viewCache.runs.running > 0) !== value) delete viewCache.runs;
      viewCache.trainingActive = value;
      setActive(value);
    };
    // The runs page owns the request. null means it hasn't received a count yet.
    if (running !== undefined) {
      if (running !== null) update(running);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let pending = false;
    const refresh = async () => {
      window.clearTimeout(timer);
      if (document.hidden || pending || signal.aborted) return;
      pending = true;
      try {
        const { total } = await getRuns("running", 0, 1, signal);
        if (!signal.aborted) update(total > 0);
      } catch {
        // A failed refresh doesn't mean the last active run stopped.
      } finally {
        pending = false;
        if (!signal.aborted && !document.hidden) timer = window.setTimeout(refresh, 15_000);
      }
    };
    document.addEventListener("visibilitychange", refresh, { signal });
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [running, viewCache]);

  return (running ?? active) ? (
    <span className="tag sidebar-training-status"><span className="dot" />진행 중</span>
  ) : null;
}

export function AppShell({
  active,
  trainingActive,
  breadcrumb,
  mainClassName,
  workspacePlaceholder,
  children,
}: AppShellProps) {
  const session = useAuthSession();
  const workspace = useWorkspace();
  const workspaceId = workspacePlaceholder ? null : workspace.active?.id ?? null;
  const [loggingOut, setLoggingOut] = useState(false);
  const verdict = useAdminNavigation();
  const adminVisible = verdict === "unavailable" ? false : verdict;
  const storageTokenKey = session.accessToken;
  const [loadedQuota, setStorageQuota] = useState<{ token: string; workspaceId: number; quota: StorageQuota } | null>(null);
  const storageQuota = loadedQuota && loadedQuota.token === storageTokenKey && loadedQuota.workspaceId === workspaceId
    ? loadedQuota.quota : workspaceId === null ? null : getCachedStorageQuota(storageTokenKey, workspaceId);

  useEffect(() => {
    setStorageQuota(null);
    if (workspaceId === null) return;
    let alive = true;
    let requestVersion = 0;
    let retryTimer: number | null = null;
    const clearStorageQuotaRetry = () => {
      if (retryTimer === null) return;
      window.clearTimeout(retryTimer);
      retryTimer = null;
    };
    const scheduleStorageQuotaRetry = () => {
      clearStorageQuotaRetry();
      if (!alive || storageTokenKey === null) return;
      retryTimer = window.setTimeout(loadStorageQuota, STORAGE_QUOTA_RETRY_MS);
    };
    const loadStorageQuota = () => {
      clearStorageQuotaRetry();
      const version = requestVersion += 1;
      if (storageTokenKey === null) return;
      getStorageQuota(storageTokenKey, workspaceId)
        .then((quota) => {
          if (alive && version === requestVersion) setStorageQuota({ token: storageTokenKey, workspaceId, quota });
        })
        .catch(() => {
          if (alive && version === requestVersion) scheduleStorageQuotaRetry();
        });
    };
    loadStorageQuota();
    const invalidate = () => {
      if (getActiveWorkspaceId() !== workspaceId) return;
      setStorageQuota(null);
      loadStorageQuota();
    };
    window.addEventListener(STORAGE_QUOTA_INVALIDATED_EVENT, invalidate);
    return () => {
      alive = false;
      clearStorageQuotaRetry();
      window.removeEventListener(STORAGE_QUOTA_INVALIDATED_EVENT, invalidate);
    };
  }, [storageTokenKey, workspaceId]);

  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const logoutItemRef = useRef<HTMLButtonElement>(null);
  const { label: accountLabel, initials } = session.user ? getAccountPresentation(session.user)
    : { label: workspacePlaceholder === "error" ? "—" : "불러오는 중", initials: "—" };
  const accountMenuLabel = session.user ? `${accountLabel} 계정 메뉴` : "계정 메뉴";

  useEffect(() => {
    if (!accountMenuOpen) return;

    logoutItemRef.current?.focus();
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!accountMenuRef.current?.contains(event.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setAccountMenuOpen(false);
      accountTriggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [accountMenuOpen]);

  const handleLogout = async () => {
    if (loggingOut || !canLeave()) return;
    resetAdminProbe();
    resetStorageQuotaCache();
    setAccountMenuOpen(false);
    setLoggingOut(true);
    try {
      await logoutCurrentSession();
    } finally {
      window.location.replace(appHref("/login"));
    }
  };

  // 일반 사용자와 사이트 관리자 메뉴가 함께 쓰는 링크다.
  const runsLink = (
    <a
      className="sidebar-link"
      onClick={followAppLink} href={appHref("/runs")}
      aria-current={active === "runs" ? "page" : undefined}
    >
      <Icon name="cpu" size={15} />
      AI 학습
      {workspaceId !== null && session.accessToken && <TrainingStatus key={workspaceId} running={trainingActive} />}
    </a>
  );

  // 왼쪽 사이드바(로고 · 워크스페이스 · 메뉴 · 용량)와 오른쪽 위 머리줄(테마 · 계정) — 2026-12-21 사용자 "사이드 바 다시 살려"
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="sidebar-brand" onClick={followAppLink} href={appHref("/projects")} aria-label="Annodock 홈">
          <Brand inverse />
        </a>
        <WorkspaceSwitcher placeholder={workspacePlaceholder} />
        <nav className="sidebar-nav" aria-label="워크스페이스" aria-busy={adminVisible === null || undefined}>
          {adminVisible === false && (
            <>
              <a
                className="sidebar-link"
                onClick={followAppLink} href={appHref("/projects")}
                aria-current={active === "projects" ? "page" : undefined}
              >
                <Icon name="folder" size={15} />
                프로젝트
              </a>
              {runsLink}
              <a
                className="sidebar-link"
                onClick={followAppLink} href={appHref("/members")}
                aria-current={active === "members" ? "page" : undefined}
              >
                <Icon name="users" size={15} />
                멤버
              </a>
            </>
          )}
          {adminVisible && (
            <>
              <a
                className="sidebar-link"
                onClick={followAppLink} href={appHref("/admin")}
                aria-current={active === "admin" ? "page" : undefined}
              >
                <Icon name="users" size={15} />
                계정 관리
              </a>
              <a
                className="sidebar-link"
                onClick={followAppLink} href={appHref("/admin/market")}
                aria-current={active === "admin-market" ? "page" : undefined}
              >
                <Icon name="store" size={15} />
                마켓 관리
              </a>
              {runsLink}
            </>
          )}
        </nav>
        <div className="sidebar-storage">
          <strong>워크스페이스 용량</strong>
          <StorageMeter quota={storageQuota} />
        </div>
      </aside>

      <div className="shell-content">
        <header className="shell-header">
          {/* 페이지 머리(.page-head)로 옮기지 않은 화면의 경로 줄 — 비면 CSS 가 숨긴다 */}
          <div className="breadcrumbs">{breadcrumb}</div>
          <div className="header-actions">
            <ThemeToggle />
            <div className="account-menu" ref={accountMenuRef}>
              <button
                className="user-chip"
                type="button"
                aria-label={accountMenuLabel}
                aria-haspopup="menu"
                aria-expanded={accountMenuOpen}
                aria-controls="account-menu-popover"
                disabled={loggingOut || (!session.user && workspacePlaceholder !== "error")}
                ref={accountTriggerRef}
                onClick={() => setAccountMenuOpen((open) => !open)}
              >
                <span className="avatar">{initials}</span>
                <span>{loggingOut ? "로그아웃 중…" : accountLabel}</span>
                <span className={`account-menu-chevron${accountMenuOpen ? " is-open" : ""}`}>
                  <Icon name="chevron-down" size={15} />
                </span>
              </button>
              {accountMenuOpen ? (
                <div
                  className="account-menu-popover"
                  id="account-menu-popover"
                  role="menu"
                  aria-label={accountMenuLabel}
                >
                  <button
                    className="account-menu-item"
                    type="button"
                    role="menuitem"
                    disabled={loggingOut}
                    ref={logoutItemRef}
                    onClick={() => void handleLogout()}
                  >
                    {loggingOut ? "로그아웃 중…" : "로그아웃"}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </header>
        <main className={mainClassName ? `shell-main ${mainClassName}` : "shell-main"}>
          {children}
        </main>
      </div>
    </div>
  );
}

export function BreadcrumbLink({ href, children }: PropsWithChildren<{ href: string }>) {
  return <a onClick={followAppLink} href={appHref(href)}>{children}</a>;
}
