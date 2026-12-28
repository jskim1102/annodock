import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import {
  ApiError,
  deleteAdminUser,
  getAdminOverview,
  getAdminUsers,
  getAdminWorkspaces,
  invalidateStorageQuotaCache,
  type AdminOverview,
  type AdminUserRow,
  type AdminWorkspaceRow,
  type AdminWorkspaceUsage,
  updateAdminUserQuota,
  updateAdminWorkspaceQuota,
  getAdminMarketSources,
  getAdminMarketListings,
  getAdminMarketImport,
  startAdminMarketImport,
  updateAdminMarketListing,
  deleteAdminMarketListing,
  type AdminMarketListing,
  type MarketSource,
  getAdminMarketPreview,
  getAdminMarketPreviewLabels,
  type MarketPreviewImage,
  type MarketPreviewLabels,
  getAdminLabelingPreview,
  getAdminLabelingListings,
  startAdminLabelingImport,
  updateAdminLabelingListing,
  addAdminLabelingClass,
  type AdminLabelingCard,
  type AdminLabelingListing,
  type NasLabelingSource,
  type MarketImportJob,
  type LabelingListingUpdate,
} from "../api/client";
import { AppShell } from "../components/AppShell";
import { MarketSourceViewer } from "./MarketSourceViewer";
import { useDialog } from "../hooks/useDialog";
import { Icon } from "../components/Icon";
import { appHref, followAppLink } from "../navigation";
import { cachedAdminAccess, probeAdminAccess } from "../utils/adminAccess";
import { PreviewLabels } from "../components/PreviewLabels";
import { useNearViewport } from "../utils/useNearViewport";
import { formatBytes } from "../utils/formatBytes";
import { quotaBytesFromGiB, quotaGiBFromBytes } from "../utils/quotaLimit";
import { useWorkspace, WORKSPACE_ROLE_LABELS } from "../store/workspace";

const adminDate = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "2-digit", day: "2-digit",
});

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : adminDate.format(date);
}

function displayName(user: AdminUserRow): string {
  return user.email ?? user.username ?? `사용자 ${user.id}`;
}

function NotFoundScreen() {
  // Mirrors the router fallback so a non-admin visit to /admin is
  // indistinguishable from a URL that does not exist.
  return (
    <main className="not-found">
      <h1>페이지를 찾을 수 없습니다</h1>
      <a onClick={followAppLink} href={appHref("/projects")}>프로젝트로 돌아가기</a>
    </main>
  );
}

type AdminState =
  | { phase: "loading" }
  | { phase: "denied" }
  | { phase: "error"; message: string }
  | { phase: "ready"; overview: AdminOverview; users: AdminUserRow[]; workspaces: AdminWorkspaceRow[] };

type QuotaTarget =
  | { kind: "personal"; user: AdminUserRow }
  | { kind: "team"; workspace: AdminWorkspaceUsage };

const teamBelowUsageMessage = "현재 팀 사용량보다 낮은 한도를 설정할 수 없습니다.";

interface TeamOwnershipBlock {
  user: AdminUserRow;
  workspaces: { id: number; name: string }[];
}

function ownedTeamsFrom(error: unknown): TeamOwnershipBlock["workspaces"] | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const detail = error.detail as { code?: unknown; workspaces?: unknown } | null;
  if (!detail || detail.code !== "admin-user-team-owner" || !Array.isArray(detail.workspaces)) return null;
  if (!detail.workspaces.every((row: unknown) => row && typeof row === "object"
    && "id" in row && typeof row.id === "number" && "name" in row && typeof row.name === "string")) return null;
  return detail.workspaces;
}

interface AdminUserDeleteConfirmation {
  code: "admin-user-delete-confirmation-required";
  requires_confirmation: true;
  warning: string;
  email: string | null;
  username: string | null;
  project_count: number;
  dataset_count: number;
  bytes_used: number;
}

interface PendingAdminUserDeletion {
  user: AdminUserRow;
  detail: AdminUserDeleteConfirmation;
}

function userDeleteConfirmationFrom(
  error: unknown,
): AdminUserDeleteConfirmation | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const detail = error.detail;
  if (!detail || typeof detail !== "object") return null;
  const candidate = detail as Partial<AdminUserDeleteConfirmation>;
  if (
    candidate.code !== "admin-user-delete-confirmation-required"
    || candidate.requires_confirmation !== true
    || typeof candidate.warning !== "string"
    || typeof candidate.project_count !== "number"
    || typeof candidate.dataset_count !== "number"
    || typeof candidate.bytes_used !== "number"
  ) {
    return null;
  }
  return candidate as AdminUserDeleteConfirmation;
}

function actionErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const detail = error.detail;
    if (detail && typeof detail === "object" && "message" in detail) {
      const message = (detail as { message?: unknown }).message;
      if (typeof message === "string") return message;
    }
    if (typeof detail === "string") return detail;
  }
  if (error instanceof Error) return error.message;
  return fallback;
}

const accountTitle = <div><p className="kicker" aria-hidden="true">Administration</p><h1>계정 관리</h1></div>;
const marketTitle = <div>
  <p className="kicker" aria-hidden="true">Catalog management</p>
  <h1>마켓 관리</h1>
  <p className="page-head-sub">NAS 원본 폴더로 마켓 상품을 만들고, 손님에게 보일지 정합니다.</p>
</div>;

export function AdminPage() {
  const { userId } = useWorkspace();
  const [search, setSearch] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [state, setState] = useState<AdminState>({ phase: "loading" });
  const [selectedUserIds, setSelectedUserIds] = useState<Set<number>>(
    new Set(),
  );
  const [confirmations, setConfirmations] = useState<
    PendingAdminUserDeletion[] | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [quotaTarget, setQuotaTarget] = useState<QuotaTarget | null>(null);
  const [view, setView] = useState<"users" | "workspaces">("users");
  const [expandedUsers, setExpandedUsers] = useState<Set<number>>(new Set());
  const [ownershipBlock, setOwnershipBlock] = useState<TeamOwnershipBlock | null>(null);
  const [updatingQuota, setUpdatingQuota] = useState(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);

  const [revision, setRevision] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);

  const refresh = () => {
    if (state.phase === "error") setState({ phase: "loading" });
    setRefreshError(false);
    setRefreshing(true);
    setRevision(current => current + 1);
  };

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    (async () => {
      try {
        const granted = await probeAdminAccess();
        if (signal.aborted) return;
        if (!granted) {
          setState({ phase: "denied" });
          return;
        }
        const [overview, { users }, { workspaces }] = await Promise.all([
          getAdminOverview(signal), getAdminUsers(signal), getAdminWorkspaces(signal),
        ]);
        if (signal.aborted) return;
        setState({ phase: "ready", overview, users, workspaces });
        const available = new Set(users.map(user => user.id));
        setSelectedUserIds(current => new Set([...current].filter(id => available.has(id))));
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) {
          setState({ phase: "denied" });
          return;
        }
        if (state.phase === "ready") {
          setRefreshError(true);
          return;
        }
        const message = error instanceof Error
          ? error.message
          : "계정 관리 정보를 불러오지 못했습니다.";
        setState({ phase: "error", message });
      } finally {
        if (!signal.aborted) setRefreshing(false);
      }
    })();
    return () => controller.abort();
  }, [revision]);

  const toggleUserSelected = (userId: number) => {
    setSelectedUserIds((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const saveQuota = async (limitBytes: number) => {
    if (quotaTarget === null || updatingQuota || deleting) return;
    setUpdatingQuota(true);
    setQuotaError(null);
    try {
      const result = quotaTarget.kind === "team"
        ? await updateAdminWorkspaceQuota(quotaTarget.workspace.id, limitBytes)
        : await updateAdminUserQuota(quotaTarget.user.id, limitBytes);
      invalidateStorageQuotaCache();
      if (!mounted.current) return;
      const workspaceId = quotaTarget.kind === "team"
        ? quotaTarget.workspace.id
        : quotaTarget.user.workspaces.find(row => row.kind === "personal")?.id;
      const updateWorkspace = <T extends AdminWorkspaceUsage>(row: T) => row.id === workspaceId
        ? { ...row, limit_bytes: result.limit_bytes, quota_override: true } : row;
      setState(current => {
        if (current.phase !== "ready") return current;
        return {
          ...current,
          workspaces: current.workspaces.map(updateWorkspace),
          users: current.users.map(user => ({
            ...user,
            limit_bytes: "user_id" in result && user.id === result.user_id ? result.limit_bytes : user.limit_bytes,
            workspaces: user.workspaces.map(updateWorkspace),
          })),
        };
      });
      setQuotaTarget(null);
      // Updating a user can create a personal workspace absent from the previous list.
      if (workspaceId == null) refresh();
    } catch (error) {
      if (!mounted.current) return;
      const detail = error instanceof ApiError && error.status === 409 ? error.detail : null;
      setQuotaError(detail && typeof detail === "object" && "code" in detail && detail.code === "team_limit_below_usage"
        ? teamBelowUsageMessage
        : actionErrorMessage(error, "할당 용량을 변경하지 못했습니다."));
    } finally {
      if (mounted.current) setUpdatingQuota(false);
    }
  };

  const prepareSelectedUsersDelete = async (targets: AdminUserRow[]) => {
    if (targets.length === 0 || deleting) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      const pending: PendingAdminUserDeletion[] = [];
      for (const user of targets) {
        if (!mounted.current) return;
        try {
          await deleteAdminUser(user.id);
          throw new Error("삭제 확인 정보를 불러오지 못했습니다.");
        } catch (error) {
          if (!mounted.current) return;
          const teams = ownedTeamsFrom(error);
          if (teams) {
            setOwnershipBlock({ user, workspaces: teams });
            setConfirmations(null);
            return;
          }
          const detail = userDeleteConfirmationFrom(error);
          if (!detail) throw error;
          pending.push({ user, detail });
        }
      }
      if (mounted.current) setConfirmations(pending);
    } catch (error) {
      if (!mounted.current) return;
      setDeleteError(actionErrorMessage(
        error,
        "사용자를 삭제하지 못했습니다.",
      ));
    } finally {
      if (mounted.current) setDeleting(false);
    }
  };

  const deleteSelectedUsers = async () => {
    if (confirmations === null || confirmations.length === 0 || deleting) return;
    const targets = [...confirmations];
    const completedIds = new Set<number>();
    let deletedCount = 0;
    let blockedByOwnership = false;
    setDeleting(true);
    setDeleteError(null);
    try {
      for (const target of targets) {
        if (!mounted.current) break;
        try {
          await deleteAdminUser(target.user.id, true);
        } catch (error) {
          if (!mounted.current) break;
          const teams = ownedTeamsFrom(error);
          if (!teams) throw error;
          blockedByOwnership = true;
          setOwnershipBlock({ user: target.user, workspaces: teams });
          break;
        }
        completedIds.add(target.user.id);
        deletedCount += 1;
      }
    } catch (error) {
      const message = actionErrorMessage(
        error,
        "사용자를 삭제하지 못했습니다.",
      );
      setDeleteError(deletedCount > 0
        ? `${deletedCount}명은 삭제했지만 나머지는 처리하지 못했습니다. ${message}`
        : message);
    }
    if (!mounted.current) return;
    if (completedIds.size) {
      setState(current => current.phase !== "ready" ? current : {
        ...current,
        users: current.users.filter(user => !completedIds.has(user.id)),
        workspaces: current.workspaces.filter(row =>
          row.kind !== "personal" || row.owner_user_id === null || !completedIds.has(row.owner_user_id)),
      });
    }
    refresh();
    setSelectedUserIds((current) => {
      const next = new Set(current);
      for (const id of completedIds) next.delete(id);
      return next;
    });
    const remaining = targets.filter(
      (target) => !completedIds.has(target.user.id),
    );
    setConfirmations(!blockedByOwnership && remaining.length > 0 ? remaining : null);
    setDeleting(false);
  };

  if (state.phase === "denied") return <NotFoundScreen />;
  if (state.phase === "loading") {
    const access = cachedAdminAccess();
    if (access === false) return <NotFoundScreen />;
    return access === true ? <AppShell active="admin"><header className="page-head">{accountTitle}</header><p role="status">불러오는 중…</p></AppShell> : null;
  }
  if (state.phase === "error") {
    return (
      <AppShell active="admin">
        <header className="page-head">{accountTitle}</header>
        <p className="card-meta" role="alert">{state.message}</p>
        <button className="btn btn-secondary" type="button" onClick={refresh}>다시 시도</button>
      </AppShell>
    );
  }

  const { overview } = state;
  const emails = new Map(state.users.map((user) => [user.id, user.email]));
  const query = search.trim().toLowerCase();
  const users = state.users.filter(user => !query || user.username?.toLowerCase().includes(query)
    || user.email?.toLowerCase().includes(query));
  const workspaces = state.workspaces.filter(workspace => !query || workspace.name.toLowerCase().includes(query)
    || (workspace.owner_user_id != null && emails.get(workspace.owner_user_id)?.toLowerCase().includes(query)));
  const changeView = (next: typeof view) => {
    if (next === view) return;
    setView(next);
    setSearch("");
    setSelectedUserIds(new Set());
  };
  const selectedUsers = users.filter((user) => selectedUserIds.has(user.id));
  const allUsersSelected = users.length > 0
    && selectedUsers.length === users.length;
  const someUsersSelected = selectedUsers.length > 0 && !allUsersSelected;
  const operationBusy = deleting || updatingQuota || refreshing;
  const workspaceQuota = (workspace: AdminWorkspaceUsage) => {
    if (workspace.limit_bytes == null) return "—";
    return (
      <div className="admin-user-quota">
        <span className="mono">{formatBytes(workspace.limit_bytes)}{workspace.quota_override ? " *" : ""}</span>
        {workspace.kind === "team" ? (
          <button className="btn btn-secondary btn-sm" type="button" disabled={operationBusy}
            aria-label={`${workspace.name} 할당 용량 변경`}
            onClick={() => {
              setQuotaError(null);
              setQuotaTarget({ kind: "team", workspace });
            }}>변경</button>
        ) : null}
      </div>
    );
  };
  return (
    <AppShell active="admin">
      <header className="page-head">
        {accountTitle}
        {view === "users" ? <div className="page-head-actions">
          <button className="btn btn-danger" type="button" aria-label="선택한 사용자 삭제"
            disabled={selectedUsers.length === 0 || operationBusy}
            onClick={() => void prepareSelectedUsersDelete(selectedUsers)}>
            <Icon name="trash" size={17} />
            {deleting && confirmations === null ? "확인 중…" : "사용자 삭제"}
          </button>
        </div> : null}
      </header>
      {refreshError ? <div className="error-text" role="alert">
        계정 목록과 통계를 새로고침하지 못했습니다. 일부 정보가 이전 값일 수 있습니다.
        <button type="button" className="btn btn-ghost btn-sm" onClick={refresh}>다시 시도</button>
      </div> : null}
      <section className="tiles admin-summary" aria-label="서비스 현황">
        <div className="card tile">
          <span className="icon-tile"><Icon name="users" size={24} /></span>
          <div className="tile-text"><span className="tile-label">전체 가입자</span>
            <strong className="tile-value">{overview.user_count.toLocaleString()}명</strong></div>
        </div>
        <div className="card tile">
          <span className="icon-tile"><Icon name="layers" size={24} /></span>
          <div className="tile-text"><span className="tile-label">저장 용량 합계</span>
            <strong className="tile-value">{formatBytes(overview.storage_total_bytes)}</strong></div>
        </div>
      </section>

      <section className="card admin-users-card" aria-label={view === "users" ? "전체 사용자" : "전체 워크스페이스"}>
        <header className="admin-users-header">
          <h2 className="sr-only">{view === "users" ? "전체 사용자" : "전체 워크스페이스"} (용량 내림차순)</h2>
          <div className="seg" role="group" aria-label="관리 보기">
            <button className="seg-opt" type="button" aria-pressed={view === "users"} onClick={() => changeView("users")}>사용자</button>
            <button className="seg-opt" type="button" aria-pressed={view === "workspaces"} onClick={() => changeView("workspaces")}>워크스페이스</button>
          </div>
          <label className="search-field">
            <Icon name="search" size={17} />
            <input type="search" value={search} disabled={operationBusy}
              aria-label={view === "users" ? "사용자 검색" : "워크스페이스 검색"}
              placeholder={view === "users" ? "이름 또는 이메일 검색" : "이름 또는 소유자 이메일 검색"}
              onChange={event => { setSearch(event.target.value); setSelectedUserIds(new Set()); }} />
          </label>
        </header>
        {deleteError && !confirmations ? (
          <p className="error-text" role="alert">{deleteError}</p>
        ) : null}
        {view === "users" ? <table className="table admin-users-table">
          <colgroup>
            <col className="admin-user-select-column" />
            <col />
            <col />
            <col />
            <col />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th className="admin-user-select-cell" scope="col">
                <button
                  className={`checkbox${allUsersSelected ? " is-on" : someUsersSelected ? " is-mixed" : ""}`}
                  type="button"
                  role="checkbox"
                  disabled={users.length === 0 || operationBusy}
                  aria-checked={someUsersSelected ? "mixed" : allUsersSelected}
                  aria-label="전체 사용자 선택"
                  onClick={() => setSelectedUserIds(
                    allUsersSelected
                      ? new Set()
                      : new Set(users.map((user) => user.id)),
                  )}
                >
                  {allUsersSelected ? <Icon name="check" size={10} /> : someUsersSelected ? <Icon name="minus" size={10} /> : null}
                </button>
              </th>
              <th>사용자</th>
              <th>로그인 방식</th>
              <th>가입일</th>
              <th>개인 사용량</th>
              <th>개인 할당 용량</th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <Fragment key={user.id}><tr aria-selected={selectedUserIds.has(user.id)}>
                <td className="admin-user-select-cell">
                  <button
                    className={`checkbox${selectedUserIds.has(user.id) ? " is-on" : ""}`}
                    type="button"
                    role="checkbox"
                    disabled={operationBusy}
                    aria-checked={selectedUserIds.has(user.id)}
                    aria-label={`${displayName(user)} 선택`}
                    onClick={() => toggleUserSelected(user.id)}
                  >
                    {selectedUserIds.has(user.id)
                      ? <Icon name="check" size={10} />
                      : null}
                  </button>
                </td>
                <td><div className="member-identity">
                  <button className="btn btn-ghost btn-sm" type="button"
                    aria-label={`${displayName(user)} 워크스페이스`} aria-expanded={expandedUsers.has(user.id)}
                    onClick={() => setExpandedUsers((current) => {
                      const next = new Set(current);
                      if (next.has(user.id)) next.delete(user.id); else next.add(user.id);
                      return next;
                    })}><Icon name={expandedUsers.has(user.id) ? "chevron-down" : "chevron-right"} size={14} /></button>
                  <span className={`member-avatar${user.id === userId ? " is-me" : ""}`} aria-hidden="true">
                    {Array.from(user.username || displayName(user))[0]?.toUpperCase()}
                  </span>
                  <span className="member-name">
                    <span className="member-name-line"><strong>{user.username || displayName(user)}</strong>
                      {user.id === userId ? <span className="tag tag-accent">나</span> : null}</span>
                    {user.email && user.username ? <span className="member-email">{user.email}</span> : null}
                  </span>
                </div></td>
                <td>{user.login_methods.length ? user.login_methods.join(" · ") : "—"}</td>
                <td><time dateTime={user.created_at} title={new Date(user.created_at).toLocaleString("ko-KR")}>{formatDate(user.created_at)}</time></td>
                <td><strong>{formatBytes(user.bytes_used)}</strong>
                  <div className="bar" aria-hidden="true"><i style={{ width: `${user.limit_bytes > 0 ? Math.min(100, user.bytes_used / user.limit_bytes * 100) : 0}%` }} /></div>
                </td>
                <td>
                  <div className="admin-user-quota">
                    <span className="mono">{formatBytes(user.limit_bytes)}</span>
                    <button
                      className="btn btn-secondary btn-sm"
                      type="button"
                      disabled={operationBusy}
                      aria-label={`${displayName(user)} 할당 용량 변경`}
                      onClick={() => {
                        setQuotaError(null);
                        setQuotaTarget({ kind: "personal", user });
                      }}
                    >변경</button>
                  </div>
                </td>
              </tr>
              {expandedUsers.has(user.id) ? user.workspaces.map((workspace) => <tr className="subrow" key={workspace.id}>
                <td />
                <td>{workspace.name}</td>
                <td>{workspace.kind === "personal" ? "개인" : "팀"}</td>
                <td>{WORKSPACE_ROLE_LABELS[workspace.role]}</td>
                <td className="mono">{workspace.bytes_used == null ? "—" : formatBytes(workspace.bytes_used)}</td>
                <td>{workspaceQuota(workspace)}</td>
              </tr>) : null}</Fragment>
            ))}
            {users.length === 0 ? (
              <tr><td colSpan={6}>{query ? "검색 결과가 없습니다." : "등록된 사용자가 없습니다."}</td></tr>
            ) : null}
          </tbody>
        </table> : <table className="table admin-users-table">
          <thead><tr><th>이름</th><th>종류</th><th>소유자</th><th>멤버</th><th>사용량</th><th>할당 용량</th></tr></thead>
          <tbody>{workspaces.map((workspace) => <tr key={workspace.id}>
            <td>{workspace.name}</td>
            <td>{workspace.kind === "personal" ? "개인" : "팀"}</td>
            <td>{workspace.owner_user_id == null ? "—" : emails.get(workspace.owner_user_id) ?? "—"}</td>
            <td className="mono">{workspace.member_count?.toLocaleString() ?? "—"}</td>
            <td className="mono">{workspace.bytes_used == null ? "—" : formatBytes(workspace.bytes_used)}</td>
            <td>{workspaceQuota(workspace)}</td>
          </tr>)}{workspaces.length === 0 ? <tr><td colSpan={6}>{query ? "검색 결과가 없습니다." : "등록된 워크스페이스가 없습니다."}</td></tr> : null}</tbody>
        </table>}
      </section>

      {ownershipBlock ? <TeamOwnerDeleteDialog target={ownershipBlock} onClose={() => setOwnershipBlock(null)} /> : null}

      {confirmations ? (
        <DeleteUsersDialog
          targets={confirmations}
          busy={deleting || refreshing}
          error={deleteError}
          onClose={() => {
            if (!deleting) {
              setConfirmations(null);
              setDeleteError(null);
            }
          }}
          onConfirm={() => void deleteSelectedUsers()}
        />
      ) : null}

      {quotaTarget ? (
        <QuotaLimitDialog
          target={quotaTarget}
          busy={updatingQuota}
          error={quotaError}
          onClose={() => {
            if (!updatingQuota) {
              setQuotaTarget(null);
              setQuotaError(null);
            }
          }}
          onConfirm={(limitBytes) => void saveQuota(limitBytes)}
        />
      ) : null}
    </AppShell>
  );
}

function TeamOwnerDeleteDialog({ target, onClose }: { target: TeamOwnershipBlock; onClose: () => void }) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const onBackdrop = useDialog(confirmRef, false, onClose);
  return <div className="dialog-backdrop" role="presentation" onMouseDown={onBackdrop}>
    <section className="dialog project-action-dialog" role="dialog" aria-modal="true" aria-labelledby="admin-owner-block-title">
      <h2 className="dialog-title" id="admin-owner-block-title">삭제할 수 없어요</h2>
      <p>{displayName(target.user)} 님이 아래 팀의 소유자인 동안에는 계정을 삭제할 수 없어요.</p>
      <ul>{target.workspaces.map((workspace) => <li key={workspace.id}>{workspace.name}</li>)}</ul>
      <div className="dialog-actions"><button className="btn btn-primary" type="button" ref={confirmRef} onClick={onClose}>확인</button></div>
    </section>
  </div>;
}

interface QuotaLimitDialogProps {
  target: QuotaTarget;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (limitBytes: number) => void;
}

function QuotaLimitDialog({
  target,
  busy,
  error,
  onClose,
  onConfirm,
}: QuotaLimitDialogProps) {
  const isTeam = target.kind === "team";
  const current = isTeam ? target.workspace : target.user;
  const [value, setValue] = useState(() => current.limit_bytes == null ? "" : quotaGiBFromBytes(current.limit_bytes));
  const inputRef = useRef<HTMLInputElement>(null);
  const limitBytes = quotaBytesFromGiB(value);
  const belowCurrentUsage = limitBytes !== null && current.bytes_used != null && limitBytes < current.bytes_used;
  const invalid = limitBytes === null || (isTeam && belowCurrentUsage);

  const onBackdrop = useDialog(inputRef, busy, onClose);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={onBackdrop}
    >
      <section
        className="dialog project-action-dialog quota-limit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quota-limit-title"
        aria-describedby="quota-limit-description"
      >
        <h2 className="dialog-title" id="quota-limit-title">{isTeam ? "팀" : "개인"} 할당 용량 변경</h2>
        <p id="quota-limit-description">
          <strong>{isTeam ? target.workspace.name : displayName(target.user)}</strong>
          {isTeam ? "의 저장 용량만 변경합니다." : "의 개인 저장 용량만 변경합니다."}
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!invalid && !busy) onConfirm(limitBytes);
          }}
        >
          <div className="field">
            <label htmlFor="admin-user-quota-limit">할당 용량 (GB)</label>
            <div className="quota-limit-input">
              <input
                className={`input${invalid ? " is-error" : ""}`}
                id="admin-user-quota-limit"
                ref={inputRef}
                type="number"
                min="0.1"
                step="0.1"
                required
                value={value}
                disabled={busy}
                aria-invalid={invalid}
                onChange={(event) => setValue(event.target.value)}
              />
              <span aria-hidden="true">GB</span>
            </div>
            {limitBytes === null ? (
              <div className="error-text" role="alert">
                0보다 큰 안전한 숫자를 입력해 주세요.
              </div>
            ) : null}
          </div>
          <dl className="quota-limit-summary">
            <div><dt>현재 사용량</dt><dd>{current.bytes_used == null ? "—" : formatBytes(current.bytes_used)}</dd></div>
            <div><dt>현재 할당량</dt><dd>{current.limit_bytes == null ? "—" : formatBytes(current.limit_bytes)}</dd></div>
          </dl>
          {!isTeam ? <p className="hint">
            사용량보다 작게 설정해도 기존 데이터는 유지되며, 용량을 확보할 때까지 개인 공간에서 새 업로드와 학습이 제한됩니다.
          </p> : null}
          {belowCurrentUsage ? (
            <div className="quota-limit-warning" role="alert">
              {isTeam ? teamBelowUsageMessage
                : "새 할당량이 현재 사용량보다 작습니다. 저장 후 개인 공간은 즉시 용량 초과 상태가 됩니다."}
            </div>
          ) : null}
          {error && !invalid ? (
            <div className="error-text project-dialog-error" role="alert">
              {error}
            </div>
          ) : null}
          <div className="dialog-actions">
            <button
              className="btn btn-secondary"
              type="button"
              disabled={busy}
              onClick={onClose}
            >취소</button>
            <button
              className="btn btn-primary"
              type="submit"
              disabled={busy || invalid}
            >{busy ? "저장 중…" : "변경 저장"}</button>
          </div>
        </form>
      </section>
    </div>
  );
}

interface DeleteUsersDialogProps {
  targets: PendingAdminUserDeletion[];
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

function DeleteUsersDialog({
  targets,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteUsersDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const summary = targets.reduce(
    (total, target) => ({
      projectCount: total.projectCount + target.detail.project_count,
      datasetCount: total.datasetCount + target.detail.dataset_count,
      bytesUsed: total.bytesUsed + target.detail.bytes_used,
    }),
    { projectCount: 0, datasetCount: 0, bytesUsed: 0 },
  );

  const onBackdrop = useDialog(cancelRef, busy, onClose);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={onBackdrop}
    >
      <section
        className="dialog project-action-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-user-title"
        aria-describedby="delete-user-warning"
      >
        <h2 className="dialog-title" id="delete-user-title">사용자 삭제</h2>
        <div className="project-delete-warning" id="delete-user-warning">
          <strong>이 작업은 되돌릴 수 없습니다.</strong>
        </div>
        <p className="project-delete-copy">
          선택한 {targets.length.toLocaleString()}개 계정과 각 계정이 소유한
          데이터가 모두 삭제됩니다. 삭제 후 같은 이메일로 다시 가입할 수 있습니다.
        </p>
        <div className="project-delete-list" aria-label="삭제 대상 사용자">
          <strong>삭제 대상 사용자 {targets.length.toLocaleString()}명</strong>
          <ul>
            {targets.map((target) => (
              <li key={target.user.id}>{displayName(target.user)}</li>
            ))}
          </ul>
        </div>
        <div className="project-delete-list" aria-label="삭제 요약">
          <ul>
            <li>프로젝트 {summary.projectCount.toLocaleString()}개</li>
            <li>데이터셋 {summary.datasetCount.toLocaleString()}개</li>
            <li>저장 용량 {formatBytes(summary.bytesUsed)}</li>
          </ul>
        </div>
        {error ? (
          <div className="error-text project-dialog-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="dialog-actions">
          <button
            className="btn btn-secondary"
            type="button"
            disabled={busy}
            ref={cancelRef}
            onClick={onClose}
          >
            취소
          </button>
          <button
            className="btn btn-danger"
            type="button"
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? "삭제 중..." : `${targets.length.toLocaleString()}명 삭제`}
          </button>
        </div>
      </section>
    </div>
  );
}

const jobActive = (job: MarketImportJob | null | undefined) => !!job && ["queued", "running"].includes(job.state);
const importActive = (source: MarketSource) => jobActive(source.last_import) || jobActive(source.last_labeling_import);

export function AdminMarketPage({ inspectPath = null, tab = "sources" }: { inspectPath?: string | null; tab?: MarketTab } = {}) {
  const [state, setState] = useState<
    { phase: "loading" | "ready" | "denied" } | { phase: "error"; message: string }
  >(() => ({ phase: cachedAdminAccess() === true ? "ready" : "loading" }));

  useEffect(() => {
    let alive = true;
    void probeAdminAccess().then(granted => {
      if (alive) setState({ phase: granted ? "ready" : "denied" });
    }).catch(error => {
      if (!alive) return;
      if (error instanceof ApiError && error.status === 404) {
        setState({ phase: "denied" });
      } else {
        setState({ phase: "error", message: error instanceof Error
          ? error.message : "마켓 관리 정보를 불러오지 못했습니다." });
      }
    });
    return () => { alive = false; };
  }, []);

  if (state.phase === "denied") return <NotFoundScreen />;
  if (state.phase === "loading") return cachedAdminAccess() === false ? <NotFoundScreen /> : null;
  if (state.phase === "error") return <AppShell active="admin-market">
    <header className="page-head">{marketTitle}</header>
    <p className="card-meta" role="alert">{state.message}</p>
  </AppShell>;
  return <MarketAdminPanel inspectPath={inspectPath} initialTab={tab} />;
}

type MarketTab = "sources" | "dataset" | "labeling";
type ListingKind = Exclude<MarketTab, "sources">;
type MarketEntry = AdminMarketListing | AdminLabelingListing;
interface MarketEdit {
  kind: ListingKind;
  listing: MarketEntry;
  title: string;
  field: string;
  price: string;
  description: string;
  /** 라벨링 항목의 크레딧 단가 (객체 1개 · 더 그릴 것 없음) */
  priceObject: string;
  priceEmpty: string;
}
const MARKET_TABS: { id: MarketTab; title: string }[] = [
  { id: "sources", title: "원본 폴더" }, { id: "dataset", title: "데이터셋 마켓" }, { id: "labeling", title: "라벨링 스튜디오" },
];
const marketKind = (kind: string) => kind === "bbox" ? "박스" : "다각형";
const marketNumber = (value: number) => value.toLocaleString("ko-KR");
const marketPrice = (value: number | null) => value === null || !Number.isFinite(value) ? "가격 미정"
  : value > 0 && value % 10000 === 0 ? `${marketNumber(value / 10000)}만 원` : `${marketNumber(value)}원`;
function marketDate(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getMonth() + 1}월 ${date.getDate()}일`;
}
function marketEdit(kind: ListingKind, listing: MarketEntry): MarketEdit {
  const unit = (value?: number) => value == null ? "" : String(value);
  return { kind, listing, title: listing.title, description: listing.description,
    field: "field" in listing ? listing.field ?? "" : "",
    price: "price" in listing && listing.price != null ? String(listing.price) : "",
    priceObject: "price_object" in listing ? unit(listing.price_object) : "",
    priceEmpty: "price_empty" in listing ? unit(listing.price_empty) : "" };
}
function MarketTag({ status }: { status: "draft" | "published" | "unlisted" }) {
  if (status === "unlisted") return <span className="tag tag-neutral">미등록</span>;
  return <span className={`tag tag-${status === "published" ? "ok" : "warn"}`}><span className="dot" />{status === "published" ? "공개" : "비공개"}</span>;
}
function MarketFolder({ path }: { path: string }) {
  return <span className="admin-market-folder" title={path}>{path.split("/").join(" / ")}</span>;
}
function MarketLock() {
  // The lock glyph from the approved screen, without extending the shared icon set.
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>;
}
function MarketPreview({ kind, id, n = 0, className, labels, lazy = false }: { kind: ListingKind; id: number; n?: number; className?: string; lazy?: boolean;
  labels?: { image: MarketPreviewImage; classes: MarketPreviewLabels["classes"] } }) {
  const [url, setUrl] = useState("");
  const { ref, ready } = useNearViewport<HTMLDivElement>(lazy);
  useEffect(() => {
    if (!ready) return;
    let alive = true, created = "";
    const controller = new AbortController();
    setUrl("");
    const get = kind === "dataset" ? getAdminMarketPreview : getAdminLabelingPreview;
    void get(id, n, controller.signal).then(blob => {
      if (!alive) return;
      created = URL.createObjectURL(blob); setUrl(created);
    }).catch(() => { /* A missing thumbnail leaves the same sized placeholder. */ });
    return () => { alive = false; controller.abort(); if (created) URL.revokeObjectURL(created); };
  }, [kind, id, n, ready]);
  if (url && labels) return <div className={className ? `${className} preview-labeled` : "preview-labeled"} aria-hidden="true">
    <img src={url} alt="" /><PreviewLabels image={labels.image} classes={labels.classes} /></div>;
  return url ? <img className={className} src={url} alt="" aria-hidden="true" /> : <div ref={ref} className={className} aria-hidden="true" />;
}
function MarketProgress({ job }: { job: MarketImportJob }) {
  const target = job.kind === "labeling" ? "라벨링 스튜디오로" : "데이터셋 마켓으로";
  return <div className="admin-market-progress" role="status"><span>{target} 불러오는 중{job.phase === "classifying" ? " · 그림과 라벨 확인" : job.phase === "masking" ? " · 얼굴 모자이크" : ""}
    {job.progress ? <> <b className="mono">{marketNumber(job.progress.processed)} / {marketNumber(job.progress.total)}</b>장</> : null}</span>
    {/* Nothing counted yet: a moving bar shows that the work goes on. */}
    {job.progress?.processed ? <span className="bar"><i style={{ width: `${Math.min(100, job.progress.processed / job.progress.total * 100)}%` }} /></span>
      : <span className="bar is-waiting"><i /></span>}</div>;
}
function MarketSheetHead({ tag, title, sub, onClose }: { tag: ReactNode; title: string; sub: string; onClose: () => void }) {
  return <header className="admin-market-sheet-head">{tag}
    <button type="button" className="btn btn-ghost btn-sm icon-button" aria-label="닫기" onClick={onClose} style={{ gridRow: "1 / 3", gridColumn: 2 }}><Icon name="x" size={16} /></button>
    <h2 id="amk-sheet-title">{title}</h2><p>{sub}</p></header>;
}
function LabelingImportNotice({ job }: { job: MarketImportJob | null }) {
  if (job?.state !== "done" || !job.report?.labeling) return null;
  const mismatched = job.report.excluded.filter(item => item.reason === "label_type_mismatch").length;
  const message = mismatched ? `라벨이 ${marketKind(job.label_type === "bbox" ? "polygon" : "bbox")}인 그림 ${marketNumber(mismatched)}장은 불러오지 않았습니다.`
    : job.report.labeling.images === 0 ? "불러온 그림이 없습니다." : "";
  return message ? <span className="error-text" role="status">{message}</span> : null;
}
function LabelingImportDialog({ source, fixed, onClose, onConfirm }: { source: MarketSource; fixed: "bbox" | "polygon" | null; onClose: () => void; onConfirm: (kind: "bbox" | "polygon") => void }) {
  const [kind, setKind] = useState<"bbox" | "polygon">("bbox");
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => { confirm.current?.focus(); }, []);
  return <div className="dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="dialog admin-market-dialog" role="dialog" aria-modal="true" aria-labelledby="amk-dialog-title"
      onKeyDown={event => {
        if (event.key !== "Tab") return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const target = event.shiftKey ? buttons[0] : buttons.at(-1);
        if (document.activeElement === target) { event.preventDefault(); (event.shiftKey ? buttons.at(-1) : buttons[0])?.focus(); }
      }}>
      <h2 className="dialog-title" id="amk-dialog-title">라벨링 스튜디오로 불러오기</h2>
      <p><b className="admin-market-folder">{source.path}</b> 폴더의 그림을 라벨링 스튜디오로 불러옵니다. <b>이미 있는 라벨도 함께</b> 가져와 이어서 그릴 수 있습니다. 사람 얼굴은 자동으로 모자이크하며 NAS 원본은 바뀌지 않습니다.
        {" "}새 항목은 비공개로 만들어져, 공개하기 전에는 손님에게 보이지 않습니다.</p>
      <div className="field"><span className="field-label">라벨 종류</span>{fixed ? <><div className="admin-market-locked"><MarketLock />{marketKind(fixed)} · 이미 정해짐</div>
        <div className="hint">이 폴더의 라벨링 항목이 이미 있어 종류를 바꿀 수 없습니다. 새 그림만 더해집니다.</div></> : <>
        <div className="seg" role="group" aria-label="라벨 종류">{(["bbox", "polygon"] as const).map(value => <button className="seg-opt" type="button" key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>{marketKind(value)}</button>)}</div>
        <div className="hint">참여자가 그릴 라벨 모양입니다. 한 번 정하면 바꿀 수 없습니다.</div></>}</div>
      <div className="dialog-actions"><button className="btn btn-ghost" type="button" onClick={onClose}>취소</button>
        <button className="btn btn-primary" type="button" ref={confirm} onClick={() => onConfirm(fixed ?? kind)}>{fixed ? "새 그림 불러오기" : "불러오기"}</button></div>
    </section></div>;
}
interface SourceColumn {
  root: string;
  sources: MarketSource[];
  image_count?: number;
  revision: number;
  error?: string;
}

// Folder reads can finish after an import started or its final status arrived.
function latestJob(previous: MarketImportJob | null, incoming: MarketImportJob | null) {
  if (!previous) return incoming;
  if (!incoming || previous.id > incoming.id) return previous;
  if (previous.id === incoming.id) {
    if (!jobActive(previous) || previous.updated_at > incoming.updated_at) return previous;
    if (jobActive(incoming) && previous.progress && !incoming.progress) {
      return { ...incoming, progress: previous.progress };
    }
  }
  return incoming;
}

function MarketAdminPanel({ inspectPath, initialTab }: { inspectPath: string | null; initialTab: MarketTab }) {
  const [columns, setColumns] = useState<Record<string, SourceColumn>>({});
  const [selectedPath, setSelectedPath] = useState(inspectPath ?? "");
  const rail = useRef<HTMLDivElement>(null);
  const focusColumn = useRef<string | null>(null);
  const segments = selectedPath ? selectedPath.split("/") : [];
  const parents = ["", ...segments.map((_, i) => segments.slice(0, i + 1).join("/"))];
  const sources = parents.flatMap(path => columns[path]?.sources ?? []);
  const selected = sources.find(source => source.path === selectedPath);
  const [fields, setFields] = useState<string[]>([]);
  const [listings, setListings] = useState<AdminMarketListing[]>([]);
  const [labelings, setLabelings] = useState<AdminLabelingCard[]>([]);
  const [loading, setLoading] = useState({ dataset: true, labeling: true });
  const listRequests = useRef<Partial<Record<ListingKind, AbortController>>>({});
  const [pollError, setPollError] = useState("");
  const [errors, setErrors] = useState<Record<MarketTab, string>>({ sources: "", dataset: "", labeling: "" });
  const [actionError, setActionError] = useState("");
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState<MarketTab>(initialTab);
  const [filter, setFilter] = useState<"all" | "draft" | "published" | "unlisted">("all");
  const [editor, setEditor] = useState<MarketEdit | null>(null);
  const [dialogName, setDialogName] = useState<string | null>(null);
  const [pending, setPending] = useState<(() => void) | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [saveError, setSaveError] = useState("");
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [previewLabels, setPreviewLabels] = useState<{ id: number; labels: MarketPreviewLabels } | null>(null);
  const [starting, setStarting] = useState<Set<string>>(new Set());
  const startingRef = useRef(new Set<string>()), savingRef = useRef(false), mounted = useRef(true);
  const returnFocus = useRef<HTMLElement | null>(null), dialogFocus = useRef<HTMLElement | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const initial = editor ? marketEdit(editor.kind, editor.listing) : null;
  const dirty = !!editor && !!initial && (["title", "description", "price", "field", "priceObject", "priceEmpty"] as const).some(key => editor[key] !== initial[key]);
  const product = editor?.kind === "dataset" && editor.listing.status === "published"
    ? editor.listing as AdminMarketListing : null;
  const training = product?.test_state === "queued" || product?.test_state === "running";
  const trainingId = training ? product.id : null;
  useEffect(() => {
    if (trainingId === null || saving) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const poll = async () => {
      try {
        const result = await getAdminMarketListings(signal);
        if (signal.aborted) return;
        const item = result.listings.find(row => row.id === trainingId);
        if (!item) return;
        const state = { test_state: item.test_state, has_test_model: item.has_test_model };
        setListings(rows => rows.map(row => row.id === trainingId ? { ...row, ...state } : row));
        setEditor(current => current?.kind === "dataset" && current.listing.id === trainingId
          ? { ...current, listing: { ...current.listing, ...state } } : current);
        if (item.test_state !== "queued") setSaveMessage(message =>
          message === "테스트 모델을 학습 대기열에 추가했습니다." ? "" : message);
      } catch {
        if (signal.aborted) return;
      }
      timer = window.setTimeout(poll, 5000);
    };
    timer = window.setTimeout(poll, 5000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [trainingId, saving]);
  // 클래스를 주지 않는 서버(옛 응답)면 모른다 — 그때는 막지 않고 서버의 422 를 보인다.
  const listingClasses = editor?.kind === "labeling" && "classes" in editor.listing ? editor.listing.classes : undefined;
  const noClasses = Array.isArray(listingClasses) && listingClasses.length === 0;
  const [className, setClassName] = useState("");
  const [addingClass, setAddingClass] = useState(false);
  const [classError, setClassError] = useState("");
  const closeSheet = () => { setEditor(null); setPending(null); setDeleteId(null); returnFocus.current?.focus(); };
  const guard = (next: () => void) => { if (savingRef.current) return; if (dirty) setPending(() => next); else next(); };
  const closeDialog = () => { setDialogName(null); dialogFocus.current?.focus(); };
  const labelsFor = editor?.kind === "dataset" ? editor.listing.id : null;
  useEffect(() => {
    if (labelsFor === null) return;
    const controller = new AbortController();
    void getAdminMarketPreviewLabels(labelsFor, controller.signal).then(result => {
      if (!controller.signal.aborted) setPreviewLabels({ id: labelsFor, labels: result });
    }).catch(() => { /* Previews stay visible without labels. */ });
    return () => controller.abort();
  }, [labelsFor]);
  const labels = previewLabels && previewLabels.id === labelsFor ? previewLabels.labels : null;
  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (dialogName) { event.preventDefault(); closeDialog(); }
      else if (editor) { event.preventDefault(); guard(closeSheet); }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [dialogName, editor, dirty]);

  useEffect(() => {
    if (inspectPath) return;
    const controller = new AbortController();
    for (const path of parents) {
      if (columns[path]?.revision === reload) continue;
      void getAdminMarketSources(path, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        setColumns(current => {
          const previous = new Map(current[path]?.sources.map(source => [source.name, source]));
          const sources = result.sources.map(source => {
            const old = previous.get(source.name);
            return !old ? source : { ...source,
              last_import: latestJob(old.last_import, source.last_import),
              last_labeling_import: latestJob(old.last_labeling_import, source.last_labeling_import),
            };
          });
          return { ...current, [path]: { ...result, sources, revision: reload } };
        });
        // A refresh may remove a selected folder or one of its ancestors.
        const child = parents[parents.indexOf(path) + 1];
        if (child && !result.sources.some(source => source.path === child)) {
          setSelectedPath(current => current === child || current.startsWith(child + "/") ? path : current);
        }
      }).catch(error => {
        if (!controller.signal.aborted) setColumns(current => ({ ...current, [path]: {
          root: current[path]?.root ?? "", sources: [], revision: reload,
          error: actionErrorMessage(error, "NAS 폴더를 불러오지 못했습니다."),
        } }));
      });
    }
    return () => controller.abort();
  }, [selectedPath, reload, inspectPath]);
  useEffect(() => {
    if (rail.current) rail.current.scrollLeft = rail.current.scrollWidth;
  }, [selectedPath, tab, inspectPath]);
  useEffect(() => {
    if (focusColumn.current === selectedPath && columns[selectedPath]?.revision === reload) {
      rail.current?.lastElementChild?.querySelector<HTMLButtonElement>(".nas-folder")?.focus();
      focusColumn.current = null;
    }
  }, [columns, selectedPath, reload]);

  const updateSources = (update: (source: MarketSource) => MarketSource) => setColumns(current =>
    Object.fromEntries(Object.entries(current).map(([path, column]) => [path, { ...column, sources: column.sources.map(update) }])));
  const loadListings = async (kind: ListingKind) => {
    listRequests.current[kind]?.abort();
    const controller = new AbortController();
    listRequests.current[kind] = controller;
    const { signal } = controller;
    setLoading(current => ({ ...current, [kind]: true }));
    try {
      if (kind === "dataset") {
        const result = await getAdminMarketListings(signal);
        if (signal.aborted) return;
        setFields(result.fields ?? []);
        setListings(result.listings);
      } else {
        const result = await getAdminLabelingListings(signal);
        if (signal.aborted) return;
        setLabelings(result.listings);
      }
      setErrors(current => ({ ...current, [kind]: "" }));
    } catch (error) {
      if (signal.aborted) return;
      const message = kind === "dataset" ? "데이터셋 상품을 불러오지 못했습니다." : "라벨링 항목을 불러오지 못했습니다.";
      setErrors(current => ({ ...current, [kind]: actionErrorMessage(error, message) }));
    } finally {
      if (!signal.aborted) {
        delete listRequests.current[kind];
        setLoading(current => ({ ...current, [kind]: false }));
      }
    }
  };
  useEffect(() => {
    if (inspectPath) return;
    void loadListings("dataset");
    void loadListings("labeling");
    return () => {
      listRequests.current.dataset?.abort();
      listRequests.current.labeling?.abort();
      listRequests.current = {};
    };
  }, [reload, inspectPath]);

  const activeIds = useMemo(() => {
    const ids = new Set<number>();
    for (const column of Object.values(columns)) {
      for (const source of column.sources) {
        for (const job of [source.last_import, source.last_labeling_import]) {
          if (job && jobActive(job)) ids.add(job.id);
        }
      }
    }
    return [...ids].sort((a, b) => a - b).join(",");
  }, [columns]);
  useEffect(() => {
    if (inspectPath || !activeIds) {
      setPollError("");
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const poll = async () => {
      const ids = activeIds.split(",").map(Number);
      const pending = ids.values();
      const jobs = new Map<number, MarketImportJob>();
      let message = "";
      const worker = async () => {
        for (const id of pending) {
          if (signal.aborted) return;
          try {
            jobs.set(id, await getAdminMarketImport(id, signal));
          } catch (error) {
            message ||= actionErrorMessage(error, "불러오기 상태를 확인하지 못했습니다.");
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
      if (signal.aborted) return;
      setPollError(message);
      if (jobs.size) {
        const updated = (job: MarketImportJob | null) => job && latestJob(job, jobs.get(job.id) ?? job);
        updateSources(source => ({ ...source,
          last_import: updated(source.last_import),
          last_labeling_import: updated(source.last_labeling_import),
        }));
        if ([...jobs.values()].some(job => !jobActive(job))) setReload(value => value + 1);
      }
      timer = window.setTimeout(() => void poll(), message ? 4000 : 1000);
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [activeIds, inspectPath]);

  const start = async (name: string, labelType?: "bbox" | "polygon") => {
    if (startingRef.current.has(name) || sources.some(source => source.name === name && importActive(source))) return;
    startingRef.current.add(name); setStarting(new Set(startingRef.current)); setActionError("");
    try {
      const job = await (labelType ? startAdminLabelingImport(name, labelType) : startAdminMarketImport(name));
      if (mounted.current) updateSources(source => source.name === name ? { ...source, [labelType ? "last_labeling_import" : "last_import"]: job } : source);
    } catch (error) {
      if (mounted.current) {
        setActionError(actionErrorMessage(error, "폴더를 불러오지 못했습니다."));
        if (error instanceof ApiError && error.status === 409) setReload(value => value + 1);
      }
    } finally { startingRef.current.delete(name); if (mounted.current) setStarting(new Set(startingRef.current)); }
  };
  const save = async (status: "draft" | "published") => {
    if (!editor || savingRef.current) return;
    const amount = editor.price.trim() === "" ? null : Number(editor.price);
    if (editor.kind === "dataset" && amount !== null && (!Number.isSafeInteger(amount) || amount < 0)) { setSaveError("가격은 0 이상의 정수로 입력해 주세요."); return; }
    if (status === "published" && (!editor.title.trim() || editor.kind === "dataset" && amount === null)) {
      setSaveError(editor.kind === "dataset" ? "제목과 가격을 입력한 뒤 공개해 주세요." : "제목을 입력한 뒤 공개해 주세요."); return;
    }
    // 단가는 바꾼 것만 보낸다 — 0 이상의 정수
    const unitPrices: Pick<LabelingListingUpdate, "price_object" | "price_empty"> = {};
    if (editor.kind === "labeling") {
      for (const [key, field] of [["priceObject", "price_object"], ["priceEmpty", "price_empty"]] as const) {
        if (editor[key] === initial?.[key]) continue;
        const value = Number(editor[key].trim());
        if (!editor[key].trim() || !Number.isSafeInteger(value) || value < 0) { setSaveError("단가는 0 이상의 정수로 입력해 주세요."); return; }
        unitPrices[field] = value;
      }
      if (status === "published" && noClasses) { setSaveError("클래스가 없는 항목은 공개할 수 없습니다."); return; }
    }
    savingRef.current = true; setSaving(true); setSaveError("");
    const body = { title: editor.title.trim(), description: editor.description, status };
    try {
      let saved: MarketEntry;
      if (editor.kind === "dataset") {
        const result = await updateAdminMarketListing(editor.listing.id, { ...body, price: amount,
          field: editor.field === initial?.field ? undefined : editor.field || null });
        saved = result;
        if (mounted.current) setListings(current => current.map(item => item.id === result.id ? result : item));
      } else {
        const result = await updateAdminLabelingListing(editor.listing.id, { ...body, ...unitPrices });
        saved = result;
        if (mounted.current) setLabelings(current => current.map(item => item.id === result.id ? result : item));
      }
      if (mounted.current) {
        if (listRequests.current[editor.kind]) void loadListings(editor.kind);
        setEditor(marketEdit(editor.kind, saved)); setPending(null);
        setSaveMessage(status === editor.listing.status ? "저장했습니다" : status === "published" ? "공개했습니다 — 이제 손님에게 보입니다" : "비공개로 바꿨습니다 — 이제 손님에게 보이지 않습니다");
      }
    } catch (error) { if (mounted.current) setSaveError(actionErrorMessage(error, "상품을 저장하지 못했습니다.")); }
    finally { savingRef.current = false; if (mounted.current) setSaving(false); }
  };
  const prepareModel = async () => {
    if (!product || training || dirty || savingRef.current) return;
    if ((product.has_test_model || product.test_state === "ready") &&
        !window.confirm("구매 전 테스트 모델을 다시 학습할까요? 새 모델이 준비될 때까지 기존 모델을 사용합니다.")) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const updated = await updateAdminMarketListing(product.id, { prepare_model: true });
      if (!mounted.current) return;
      setListings(current => current.map(item => item.id === updated.id ? updated : item));
      setEditor(marketEdit("dataset", updated));
      setSaveMessage("테스트 모델을 학습 대기열에 추가했습니다.");
    } catch (error) {
      if (mounted.current) setSaveError(actionErrorMessage(error, "학습을 요청하지 못했습니다."));
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  const remove = async () => {
    if (!editor || editor.kind !== "dataset" || savingRef.current) return;
    const id = editor.listing.id;
    savingRef.current = true; setSaving(true); setSaveError("");
    try {
      await deleteAdminMarketListing(id);
      if (mounted.current) { setListings(current => current.filter(item => item.id !== id)); closeSheet(); setReload(value => value + 1); }
    } catch (error) { if (mounted.current) { setDeleteId(null); setSaveError(actionErrorMessage(error, "상품을 삭제하지 못했습니다.")); } }
    finally { savingRef.current = false; if (mounted.current) setSaving(false); }
  };
  const addClass = async () => {
    const name = className.trim();
    if (!editor || editor.kind !== "labeling" || !name || addingClass) return;
    const id = editor.listing.id;
    setAddingClass(true); setClassError("");
    try {
      const { classes } = await addAdminLabelingClass(id, name);
      if (!mounted.current) return;
      setClassName("");
      setEditor(current => current?.kind === "labeling" && current.listing.id === id ? { ...current, listing: { ...current.listing, classes } } : current);
      setLabelings(current => current.map(item => item.status !== "unlisted" && item.id === id ? { ...item, classes } : item));
    } catch (error) {
      if (mounted.current) setClassError(error instanceof ApiError && error.status === 409 ? "같은 이름의 클래스가 이미 있습니다." : actionErrorMessage(error, "클래스를 더하지 못했습니다."));
    } finally { if (mounted.current) setAddingClass(false); }
  };
  const edit = (key: "title" | "description" | "price" | "field" | "priceObject" | "priceEmpty", value: string) => {
    setEditor(current => current ? { ...current, [key]: value } : current); setSaveMessage(""); setSaveError("");
  };
  const openListing = (kind: ListingKind, listing: MarketEntry) => guard(() => {
    returnFocus.current = document.activeElement as HTMLElement | null;
    setEditor(marketEdit(kind, listing)); setTab(kind); setSaveError(""); setSaveMessage("");
    setClassName(""); setClassError("");
  });
  const openRow = (kind: ListingKind, item: MarketEntry | NasLabelingSource) => {
    if (item.status !== "unlisted") return openListing(kind, item);
    guard(() => { closeSheet(); setSelectedPath(item.id); setTab("sources"); });
  };
  const openDialog = (name: string) => { dialogFocus.current = document.activeElement as HTMLElement | null; setDialogName(name); };
  const rowKey = (event: ReactKeyboardEvent<HTMLTableRowElement>, open: () => void) => {
    if (event.target !== event.currentTarget || !["Enter", " "].includes(event.key)) return;
    event.preventDefault(); open();
  };
  const changeTab = (next: MarketTab) => guard(() => { closeSheet(); setTab(next); setFilter("all"); });
  const buttons = (source: MarketSource) => <>
    <button className="btn btn-secondary btn-sm" type="button" disabled={importActive(source) || starting.has(source.name)} onClick={event => { event.stopPropagation(); void start(source.name); }}>데이터셋 마켓으로 불러오기</button>
    <button className="btn btn-secondary btn-sm" type="button" disabled={importActive(source) || starting.has(source.name)} onClick={event => { event.stopPropagation(); openDialog(source.name); }}>라벨링 스튜디오로 불러오기</button>
  </>;
  const dialog = sources.find(source => source.name === dialogName);
  const rows: (MarketEntry | NasLabelingSource)[] = tab === "dataset" ? listings : labelings;
  const { filtered, counts } = useMemo(() => {
    const counts = { all: rows.length, draft: 0, published: 0, unlisted: 0 };
    for (const item of rows) counts[item.status]++;
    return { counts, filtered: filter === "all" ? rows : rows.filter(item => item.status === filter) };
  }, [rows, filter]);
  const filters: (typeof filter)[] = ["all", "draft", "published"];
  const lengths = { sources: columns[""]?.sources.length ?? 0, dataset: listings.length, labeling: labelings.length };
  const empty = { dataset: ["아직 데이터셋 상품이 없습니다", "원본 폴더 탭에서 “데이터셋 마켓으로 불러오기”를 누르면 비공개 상품이 생깁니다."],
    labeling: ["아직 라벨링 항목이 없습니다", "원본 폴더 탭에서 “라벨링 스튜디오로 불러오기”를 누르면 비공개 항목이 생깁니다."] };
  if (inspectPath) return <MarketSourceViewer key={inspectPath} path={inspectPath} />;
  return <>
    <AppShell active="admin-market" mainClassName="admin-market">
      <header className="page-head">
        {marketTitle}
        <div className="page-head-actions">
          <a className="btn btn-secondary" href={appHref("/admin/labeling-review")} onClick={followAppLink}><Icon name="check-circle" size={17} />라벨링 검수</a>
          <button className="btn btn-secondary" type="button" onClick={() => setReload(value => value + 1)}><Icon name="refresh" size={17} />새로고침</button>
        </div>
      </header>
      <div className="seg admin-market-tabs" role="tablist" aria-label="마켓 관리 보기">{MARKET_TABS.map((item, index) => <button className="seg-opt admin-market-tab" type="button" role="tab" id={`amk-tab-${item.id}`} aria-controls="amk-panel" aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} key={item.id}
        onClick={() => changeTab(item.id)} onKeyDown={event => {
          const count = MARKET_TABS.length;
          const next = event.key === "ArrowRight" ? (index + 1) % count : event.key === "ArrowLeft" ? (index + count - 1) % count : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : null;
          if (next !== null) { event.preventDefault(); guard(() => { closeSheet(); setTab(MARKET_TABS[next].id); setFilter("all"); document.getElementById?.(`amk-tab-${MARKET_TABS[next].id}`)?.focus(); }); }
        }}>{item.title} <span className="admin-market-count">{(item.id === "sources" ? !columns[""] || columns[""].revision !== reload || columns[""].error : loading[item.id] || errors[item.id]) ? "–" : lengths[item.id]}</span></button>)}</div>
      {pollError ? <div className="banner-danger" role="alert">{pollError}</div> : null}
      {actionError ? <div className="banner-danger" role="alert">{actionError}</div> : null}
      <section className={tab === "sources" ? undefined : "card admin-market-list"} role="tabpanel" id="amk-panel" aria-labelledby={`amk-tab-${tab}`}>
        {tab === "sources" ? <div className="nas-browser" aria-label="NAS 원본 폴더 탐색기">
          <nav className="nas-breadcrumb" aria-label="NAS 경로">
            <Icon name="layers" size={16} />
            {parents.map((path, depth) => <Fragment key={path}>
              {depth > 0 && <Icon name="chevron-right" size={13} />}
              <button type="button" aria-current={path === selectedPath ? "location" : undefined}
                onClick={() => setSelectedPath(path)}>{depth ? segments[depth - 1] : columns[""]?.root || "NAS"}</button>
            </Fragment>)}
          </nav>
          <div className="nas-columns" ref={rail}>
            {parents.map((path, depth) => {
              const column = columns[path];
              const busy = !column || column.revision !== reload;
              return <section className="nas-column" key={path} aria-label={path || "NAS 최상위 폴더"} aria-busy={busy}>
                {busy ? <p className="nas-message" role="status">폴더를 불러오는 중…</p>
                 : column.error ? <div className="nas-message" role="alert">{column.error} <button className="btn btn-ghost btn-sm" type="button" onClick={() => setReload(value => value + 1)}>다시 시도</button></div>
                 : !column.sources.length ? <p className="nas-message">{path ? `데이터 ${(column.image_count ?? 0).toLocaleString("ko-KR")}개` : "NAS에 원본 폴더가 없습니다"}</p>
                 : <ul>{column.sources.map(source => {
                   const leaf = source.path.split("/").pop()!;
                   const destinations = [source.registered && "데이터셋 마켓", source.labeling_label_type && "라벨링 스튜디오"].filter(Boolean).join(" · ");
                   const registration = destinations && `${destinations} 등록됨`;
                   return <li key={source.path}><button type="button" className="nas-folder" title={leaf}
                     aria-pressed={parents[depth + 1] === source.path} onClick={() => setSelectedPath(source.path)}
                     onKeyDown={event => {
                       const list = event.currentTarget.closest("ul");
                       if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                         event.preventDefault();
                         const buttons = Array.from(list?.querySelectorAll("button") ?? []);
                         const i = buttons.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1);
                         buttons[Math.max(0, Math.min(buttons.length - 1, i))]?.focus();
                       } else if (event.key === "ArrowRight") {
                         event.preventDefault(); focusColumn.current = source.path; setSelectedPath(source.path);
                         const next = list?.closest("section")?.nextElementSibling;
                         if (parents[depth + 1] === source.path) next?.querySelector("button")?.focus();
                       } else if (event.key === "ArrowLeft" && path) {
                         event.preventDefault();
                         const previous = list?.closest("section")?.previousElementSibling;
                         previous?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
                         setSelectedPath(path);
                       }
                     }}>
                     <Icon name="folder-solid" size={18} /><span className="nas-folder-name">{leaf}</span>
                     {registration && <span className="nas-folder-check" role="img" aria-label={registration} title={registration}><Icon name="check" size={13} /></span>}
                     <Icon name="chevron-right" size={13} />
                   </button></li>;
                 })}</ul>}
              </section>;
            })}
          </div>
          <div className="nas-selection">
            {selected ? <><div className="nas-selection-path"><span>선택한 경로</span>
              <strong>{columns[""]?.root}/{selected.path}</strong></div>
              <div className="nas-actions">
                <a className="btn btn-secondary btn-sm" href={appHref(`/admin/market?${new URLSearchParams({ inspect: selected.path })}`)} onClick={followAppLink}>데이터 확인</a>
                {importActive(selected) ? <MarketProgress job={(jobActive(selected.last_import) ? selected.last_import : selected.last_labeling_import)!} />
                 : buttons(selected)}
                {[selected.last_import, selected.last_labeling_import].map(job => job?.state === "failed" &&
                  <span className="error-text" role="alert" key={job.id}>{job.error || "불러오기에 실패했습니다."}</span>)}
                {!importActive(selected) && <LabelingImportNotice job={selected.last_labeling_import} />}
              </div></> : <span className="hint">불러올 폴더를 선택하세요.</span>}
          </div>
        </div> : loading[tab] && !lengths[tab] ? <><span className="sr-only" role="status">불러오는 중…</span><table className="table admin-market-table" aria-busy="true"><tbody>{[0, 1, 2, 3].map(i => <tr className="admin-market-skeleton" key={i}>{[0, 1, 2, 3, 4].map(j => <td key={j}><i /></td>)}</tr>)}</tbody></table></>
        : errors[tab] ? <div className="banner-danger" role="alert">{errors[tab]} <button className="btn btn-ghost btn-sm" type="button" onClick={() => void loadListings(tab)}>다시 시도</button></div>
        : lengths[tab] === 0 ? <div className="empty admin-market-empty"><b>{empty[tab][0]}</b><span>{empty[tab][1]}</span></div>
        : <><div className="admin-market-toolbar"><div className="seg" role="group" aria-label="상태">{filters.map(value => <button className="seg-opt" type="button" key={value} aria-pressed={filter === value} onClick={() => guard(() => { closeSheet(); setFilter(value); })}>
          {{all: "전체", unlisted: "미등록", draft: "비공개", published: "공개"}[value]} <span>{counts[value]}</span></button>)}</div><p className="hint">비공개는 손님에게 보이지 않습니다. 줄을 눌러 다듬고 공개하세요.</p></div>
          <table className="table admin-market-table" aria-busy={loading[tab]} aria-label={`${tab === "dataset" ? "데이터셋 상품" : "라벨링 항목"} 목록`}>
            <colgroup><col />{[90, 110, ...(tab === "dataset" ? [130] : []), 110, 230, ...(tab === "dataset" ? [104] : []), 138].map((width, i) => <col key={i} style={{ width }} />)}</colgroup>
            <thead><tr><th>{tab === "dataset" ? "상품" : "항목"}</th><th>종류</th><th className="num">장수</th>{tab === "dataset" ? <th className="num">가격</th> : null}<th>상태</th><th>출처 폴더</th>{tab === "dataset" ? <th>학습 결과</th> : null}<th className="num">수정</th></tr></thead>
            <tbody>{filtered.map(item => <tr key={`${tab}:${item.id}`} tabIndex={0} aria-selected={editor?.kind === tab && editor.listing.id === item.id} onClick={() => openRow(tab, item)} onKeyDown={event => rowKey(event, () => openRow(tab, item))}>
              <td><div className="admin-market-item">{item.status === "unlisted" && item.thumbnail ? <img className="admin-market-thumb" src={item.thumbnail} alt="" />
                : item.status !== "unlisted" && item.preview_count ? <MarketPreview key={item.updated_at} lazy kind={tab} id={item.id} className="admin-market-thumb" /> : <div className="admin-market-thumb" aria-hidden="true" />}
                <div style={{ minWidth: 0 }}><strong>{item.title || "제목 없음"}</strong><span className="admin-market-sub">{item.status === "unlisted" ? "NAS 원본" : tab === "labeling" ? "라벨 없는 그림" : "field" in item ? item.field || "분야 미지정" : "분야 미지정"}</span></div></div></td>
              <td>{item.status === "unlisted" ? (item.media_type === "video" ? "영상" : "이미지") : marketKind(item.label_type)}</td><td className="num">{item.image_count === null ? "—" : `${marketNumber(item.image_count)}장`}</td>{tab === "dataset" ? <td className="num">{"price" in item && item.price !== null ? marketPrice(item.price) : <span className="is-faint">미정</span>}</td> : null}
              <td><MarketTag status={item.status} /></td><td><MarketFolder path={item.status === "unlisted" ? item.id : item.source_folder} /></td>{tab === "dataset" ? <td>{"test_state" in item && (item.has_test_model || item.test_state === "running")
                ? <a className="btn btn-secondary btn-sm" href={appHref(`/admin/market/training/${item.id}`)} onClick={event => { event.stopPropagation(); followAppLink(event); }}>보기</a>
                : <span className="is-faint">—</span>}</td> : null}<td className="num">{item.status === "unlisted" ? "—" : marketDate(item.updated_at)}<Icon name="chevron-right" size={15} /></td>
            </tr>)}{!filtered.length ? <tr><td colSpan={tab === "dataset" ? 8 : 6} style={{ textAlign: "center", color: "var(--color-muted)" }}>이 상태의 {tab === "dataset" ? "상품" : "항목"}이 없습니다</td></tr> : null}</tbody></table></>}
      </section>
    </AppShell>
    {editor ? <aside className="admin-market-sheet" aria-labelledby="amk-sheet-title">
      <MarketSheetHead tag={<MarketTag status={editor.listing.status} />} title={editor.listing.title || "제목 없음"} sub={`${editor.kind === "dataset" ? "데이터셋 상품" : "라벨링 항목"} · ${editor.listing.source_folder} · ${marketKind(editor.listing.label_type)} · ${marketNumber(editor.listing.image_count)}장`} onClose={() => guard(closeSheet)} />
      <div className="admin-market-sheet-body"><section className="admin-market-section"><h3>미리보기 사진 {editor.listing.preview_count}장</h3><div className="admin-market-previews">
        {editor.listing.preview_count ? Array.from({ length: Math.min(6, editor.listing.preview_count) }, (_, n) => <MarketPreview key={`${editor.kind}:${editor.listing.id}:${n}`} kind={editor.kind} id={editor.listing.id} n={n}
          labels={labels?.images[n] && { image: labels.images[n], classes: labels.classes }} />) : <div className="admin-market-previews-none">미리볼 그림이 없습니다</div>}
      </div></section><section className="admin-market-section"><h3>{editor.kind === "dataset" ? "상품 정보" : "항목 정보"}</h3>
        <form className="admin-market-form" noValidate onSubmit={event => { event.preventDefault(); if (dirty) void save(editor.listing.status); }}>
          {editor.kind === "dataset" && "test_state" in editor.listing && editor.listing.test_state &&
            <div className="field is-wide">
              <span>구매 전 테스트 모델 · {editor.listing.status === "draft" ? "공개 시 자동 학습" : ({
                unprepared: "미준비", queued: "학습 대기 중", running: "학습 중", ready: "준비 완료", failed: "학습 실패",
              })[editor.listing.test_state]}</span>
            </div>}
          <div className="field is-wide"><label htmlFor="amk-title">제목</label><input id="amk-title" className="input" maxLength={255} value={editor.title} disabled={saving} onChange={event => edit("title", event.currentTarget.value)} /></div>
          {editor.kind === "dataset" ? <><div className="field">
            <label htmlFor="amk-field">분야</label>
            <select className="select" id="amk-field" value={editor.field}
              disabled={saving || ("field_from_source" in editor.listing && editor.listing.field_from_source)}
              onChange={event => edit("field", event.currentTarget.value)}>
              <option value="">미지정</option>
              {editor.field && !fields.includes(editor.field) ? <option>{editor.field}</option> : null}
              {fields.map(field => <option key={field} disabled={Array.from(field).length > 32}>{field}</option>)}
            </select>
          </div>
            <div className="field"><label htmlFor="amk-price">가격 (원)</label><input className="input mono" id="amk-price" inputMode="numeric" placeholder="공개하려면 필요" value={editor.price} disabled={saving} onChange={event => edit("price", event.currentTarget.value)} /></div></> : null}
          {editor.kind === "labeling" ? <>
            <div className="field"><label htmlFor="amk-price-object">객체 1개 단가 (크레딧)</label><input className="input mono" id="amk-price-object" inputMode="numeric" aria-describedby="amk-price-hint" value={editor.priceObject} disabled={saving} onChange={event => edit("priceObject", event.currentTarget.value)} /></div>
            <div className="field"><label htmlFor="amk-price-empty">더 그릴 것 없음 단가 (크레딧)</label><input className="input mono" id="amk-price-empty" inputMode="numeric" aria-describedby="amk-price-hint" value={editor.priceEmpty} disabled={saving} onChange={event => edit("priceEmpty", event.currentTarget.value)} /></div>
            <p className="hint is-wide" id="amk-price-hint">0 이상의 정수예요. 바꿔도 이미 나눠 준 그림은 받을 때의 단가 그대로예요.</p>
          </> : null}
          {editor.kind === "labeling" ? <div className="field is-wide"><label htmlFor="amk-description">설명</label><textarea className="input" id="amk-description" maxLength={20000} placeholder="손님이 카드 아래에서 읽는 소개 글" value={editor.description} disabled={saving} onChange={event => edit("description", event.currentTarget.value)} /></div> : null}
        </form></section>
        {editor.kind === "labeling" ? <section className="admin-market-section" aria-labelledby="amk-classes-title">
          <h3 id="amk-classes-title">참여자가 고를 클래스{listingClasses ? ` ${marketNumber(listingClasses.length)}개` : ""}</h3>
          {listingClasses?.length ? <ul className="amk-classes">{listingClasses.map(row => <li key={row.class_id}><span className="code-text">{row.class_id}</span>{row.name}</li>)}</ul> : null}
          {noClasses ? <p className="amk-class-reason" id="amk-class-reason">클래스가 하나도 없어 공개할 수 없습니다. 참여자가 고를 클래스를 하나 이상 더해 주세요.</p> : null}
          <form className="amk-class-add" noValidate onSubmit={event => { event.preventDefault(); void addClass(); }}>
            <input className="input" id="amk-class-name" aria-label="더할 클래스 이름" maxLength={100} value={className} disabled={addingClass || saving}
              onChange={event => { setClassName(event.currentTarget.value); setClassError(""); }} />
            <button className="btn btn-secondary" type="submit" disabled={addingClass || saving || !className.trim()}><Icon name="plus" size={16} />{addingClass ? "더하는 중…" : "클래스 더하기"}</button>
          </form>
          {classError ? <p className="error-text" role="alert">{classError}</p> : <p className="hint">더한 클래스는 지우거나 이름을 바꿀 수 없습니다.</p>}
        </section> : null}
        <section className="admin-market-section"><h3>손님에게 이렇게 보입니다 · {editor.kind === "dataset" ? "데이터셋 마켓" : "라벨링 스튜디오"}</h3><div className="admin-market-customer"><article className="card market-item">
          {editor.listing.preview_count ? <MarketPreview key={`${editor.kind}:${editor.listing.id}`} kind={editor.kind} id={editor.listing.id} className="market-thumb" /> : <div className="market-thumb" aria-hidden="true" />}
          <div className="market-item-body"><h3>{editor.title || "제목 없음"}</h3><p className="market-item-meta"><span>{marketNumber(editor.listing.image_count)}장 · {marketKind(editor.listing.label_type)}</span>{editor.kind === "dataset" ? <b className="mono">{marketPrice(editor.price.trim() === "" ? null : Number(editor.price))}</b> : null}</p>
            {editor.kind === "labeling" && editor.description ? <p className="labeling-market-description">{editor.description}</p> : null}
            {editor.kind === "labeling" && editor.priceObject && editor.priceEmpty ? <p className="studio-prices">객체 1개 <strong>{editor.priceObject}</strong>크레딧 · 더 그릴 것 없음 <strong>{editor.priceEmpty}</strong>크레딧</p> : null}</div>
        </article></div></section>
      </div>
      <footer className="admin-market-sheet-foot" hidden={!!pending || deleteId === editor.listing.id}>
        <p className={saveError ? "error-text" : `hint ${dirty ? "save-pending" : saveMessage ? "save-ok" : ""}`} role={saveError ? "alert" : undefined}>{saveError || (dirty ? "저장하지 않은 변경이 있습니다" : saveMessage || (editor.listing.status === "published" ? "공개 중 — 저장하면 손님 화면에 바로 반영됩니다." : "비공개 — 저장해도 손님에게는 보이지 않습니다."))}</p>
        {editor.kind === "dataset" ? <button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={() => setDeleteId(editor.listing.id)}>삭제</button> : null}
        {editor.listing.status === "published" ? <><button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={() => void save("draft")}>비공개로 전환</button>
          {product && !dirty
            ? <button className="btn btn-primary btn-sm" type="button" disabled={saving || training} onClick={() => void prepareModel()}>학습</button>
            : <button className="btn btn-primary btn-sm" type="button" disabled={saving || !dirty} onClick={() => void save("published")}>저장</button>}</>
          : <><button className="btn btn-secondary btn-sm" type="button" disabled={saving || !dirty} onClick={() => void save("draft")}>저장</button><button className="btn btn-primary btn-sm" type="button" disabled={saving || noClasses} aria-describedby={noClasses ? "amk-class-reason" : undefined} onClick={() => void save("published")}>저장하고 공개</button></>}
      </footer>
      {editor.kind === "dataset" && deleteId === editor.listing.id ? <div className="admin-market-discard" role="alert"><span>이 상품과 불러온 이미지 {marketNumber(editor.listing.image_count)}장을 삭제합니다. NAS 원본 폴더는 그대로예요.</span>
        <button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={() => setDeleteId(null)}>취소</button>
        <button className="btn btn-danger btn-sm" type="button" disabled={saving} onClick={() => void remove()}>{saving ? "삭제 중…" : "삭제"}</button></div> : null}
      {pending ? <div className="admin-market-discard" role="alert"><span>저장하지 않은 변경이 있습니다.</span><button className="btn btn-ghost btn-sm" type="button" onClick={() => setPending(null)}>계속 편집</button><button className="btn btn-secondary btn-sm" type="button" onClick={() => { setPending(null); pending(); }}>버리고 닫기</button></div> : null}
    </aside> : null}
    {dialog ? <LabelingImportDialog key={dialog.name} source={dialog} fixed={dialog.labeling_label_type ?? labelings.find(item => item.status !== "unlisted" && item.source_folder === dialog.name)?.label_type ?? null} onClose={closeDialog} onConfirm={kind => { closeDialog(); void start(dialog.name, kind); }} /> : null}
  </>;
}
