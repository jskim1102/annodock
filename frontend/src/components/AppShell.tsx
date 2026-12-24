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
import { useAuthSession, type AuthUser } from "../store/auth";
import { getActiveWorkspaceId, useWorkspace, type WorkspaceRow } from "../store/workspace";
import { getAccountPresentation } from "../utils/accountPresentation";
import { cachedAdminAccess, probeAdminAccess, resetAdminProbe, subscribeAdminAccess } from "../utils/adminAccess";
import { formatBytes } from "../utils/formatBytes";
import { Icon } from "./Icon";
import { ThemeToggle } from "./ThemeToggle";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

interface AppShellProps extends PropsWithChildren {
  active?: "projects" | "runs" | "members" | "labeling-work" | "market" | "labeling-market" | "admin" | "admin-market";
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

/** 회사 정보 — annodock.com 바닥글(deploy/landing)과 같은 글 · 같은 모양이다. */
export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-inner">
        <Brand />
        <p className="site-footer-info">
          <span><b>상호</b> 위브</span>
          <span><b>대표</b> 김진수</span>
          <span><b>사업자등록번호</b> 834-29-01757</span>
          <span><b>주소</b> 충청남도 아산시 번영로 35번길 16</span>
        </p>
        <p>Copyright © 위브. All rights reserved.</p>
      </div>
    </footer>
  );
}

export function StorageMeter({ quota, workspace }: { quota: StorageQuota | null; workspace: WorkspaceRow | null }) {
  const label = !workspace ? "저장공간" : workspace.kind === "team" ? "팀 사용량" : "개인 사용량";
  const usageLabel = !quota ? null : quota.limit_bytes == null
    ? formatBytes(quota.used_bytes)
    : `${formatBytes(quota.used_bytes)} / ${formatBytes(quota.limit_bytes)}`;
  const usedPercent = quota?.limit_bytes != null && quota.limit_bytes > 0
    ? Math.min(100, quota.used_bytes / quota.limit_bytes * 100) : null;

  return (
    <div className="sidebar-storage">
      <strong>{label}</strong>
      <div className="storage-meter" role="img" aria-label={`${label} ${usageLabel ?? "정보 없음"}`}>
        <span className="storage-meter-line">
          <span>{usageLabel ?? "—"}</span>
          {usedPercent !== null ? <span>{Math.round(usedPercent)}%</span> : null}
        </span>
        {usedPercent !== null ? <span className="bar"><i style={{ width: `${usedPercent}%` }} /></span> : null}
      </div>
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

  const logout = async () => {
    resetAdminProbe();
    resetStorageQuotaCache();
    try {
      await logoutCurrentSession();
    } finally {
      window.location.replace(appHref("/login"));
    }
  };

  const sidebar = (
    <>
      <WorkspaceSwitcher placeholder={workspacePlaceholder} />
      <nav className="sidebar-nav" aria-label="워크스페이스" aria-busy={adminVisible === null || undefined}>
        {adminVisible !== null && (
          <>
            <a
              className="sidebar-link"
              onClick={followAppLink} href={appHref("/projects")}
              aria-current={active === "projects" ? "page" : undefined}
            >
              <Icon name="folder" size={15} />
              프로젝트
            </a>
            <a
              className="sidebar-link"
              onClick={followAppLink} href={appHref("/runs")}
              aria-current={active === "runs" ? "page" : undefined}
            >
              <Icon name="cpu" size={15} />
              AI 학습
              {workspaceId !== null && session.accessToken && <TrainingStatus key={workspaceId} running={trainingActive} />}
            </a>
            <a
              className="sidebar-link"
              onClick={followAppLink} href={appHref("/members")}
              aria-current={active === "members" ? "page" : undefined}
            >
              <Icon name="users" size={15} />
              팀 스페이스
            </a>
            {/* 라벨링 스튜디오 참여 — 크레딧 · 제출 (모든 로그인 사용자) */}
            <a
              className="sidebar-link"
              onClick={followAppLink} href={appHref("/labeling-work")}
              aria-current={active === "labeling-work" ? "page" : undefined}
            >
              <Icon name="polygon" size={15} />
              내 작업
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
              <Icon name="user" size={15} />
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
          </>
        )}
      </nav>
      <StorageMeter quota={storageQuota} workspace={workspacePlaceholder ? null : workspace.active} />
    </>
  );
  return (
    <ShellLayout
      homeHref={appHref("/projects")}
      sidebar={sidebar}
      headerAction={adminVisible && (active === "admin" || active === "admin-market") && (
        <a className="btn btn-secondary btn-sm" onClick={followAppLink} href="/market">
          마켓 열기 <Icon name="arrow-up-right" size={16} />
        </a>
      )}
      account={<AccountMenu user={session.user} error={workspacePlaceholder === "error"} onLogout={logout} />}
      breadcrumb={breadcrumb}
      mainClassName={mainClassName}
    >
      {children}
    </ShellLayout>
  );
}

interface ShellLayoutProps extends Pick<AppShellProps, "breadcrumb" | "mainClassName" | "children"> {
  homeHref: string;
  sidebar: ReactNode;
  headerAction?: ReactNode;
  account: ReactNode;
  footer?: ReactNode;
}

export function ShellLayout({ homeHref, sidebar, headerAction, account, footer, breadcrumb, mainClassName, children }: ShellLayoutProps) {
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="sidebar-brand" onClick={followAppLink} href={homeHref} aria-label="Annodock 홈">
          <Brand inverse />
        </a>
        {sidebar}
      </aside>

      <div className="shell-content">
        <header className="shell-header">
          {/* 페이지 머리(.page-head)로 옮기지 않은 화면의 경로 줄 — 비면 CSS 가 숨긴다 */}
          <div className="breadcrumbs">{breadcrumb}</div>
          <div className="header-actions">
            {headerAction}
            <ThemeToggle />
            {account}
          </div>
        </header>
        <main className={mainClassName ? `shell-main ${mainClassName}` : "shell-main"}>
          {children}
        </main>
        {footer}
      </div>
    </div>
  );
}

export function AccountMenu({ user, error, onLogout }: {
  user: AuthUser | null;
  error?: boolean;
  onLogout: () => void | Promise<void>;
}) {
  const [loggingOut, setLoggingOut] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const logoutItemRef = useRef<HTMLButtonElement>(null);
  const { label: accountLabel, initials } = user ? getAccountPresentation(user)
    : { label: error ? "—" : "불러오는 중", initials: "—" };
  const accountMenuLabel = user ? `${accountLabel} 계정 메뉴` : "계정 메뉴";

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
    setAccountMenuOpen(false);
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="account-menu" ref={accountMenuRef}>
      <button
        className="user-chip"
        type="button"
        aria-label={accountMenuLabel}
        aria-haspopup="menu"
        aria-expanded={accountMenuOpen}
        aria-controls="account-menu-popover"
        disabled={loggingOut || (!user && !error)}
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
  );
}

export function BreadcrumbLink({ href, children }: PropsWithChildren<{ href: string }>) {
  return <a onClick={followAppLink} href={appHref(href)}>{children}</a>;
}
