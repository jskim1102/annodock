import { Fragment, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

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
  updateAdminUserQuota,
  updateAdminWorkspaceQuota,
  getAdminMarketSources,
  getAdminMarketListings,
  getAdminMarketImport,
  startAdminMarketImport,
  updateAdminMarketListing,
  type AdminMarketListing,
  type MarketSource,
  type MarketField,
  getAdminMarketPreview,
  getAdminLabelingPreview,
  getAdminLabelingListings,
  startAdminLabelingImport,
  updateAdminLabelingListing,
  type AdminLabelingListing,
  type MarketImportJob,
} from "../api/client";
import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { appHref, followAppLink } from "../navigation";
import { cachedAdminAccess, probeAdminAccess } from "../utils/adminAccess";
import { formatBytes } from "../utils/formatBytes";
import { quotaBytesFromGiB, quotaGiBFromBytes } from "../utils/quotaLimit";
import { WORKSPACE_ROLE_LABELS } from "../store/workspace";

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ko-KR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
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

const STACK_STYLE = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-6)",
} as const;

const STAT_ROW_STYLE = {
  display: "flex",
  gap: "var(--space-4)",
  flexWrap: "wrap",
} as const;

const STAT_CARD_STYLE = { flex: "1 1 220px" } as const;

export function AdminPage() {
  const [state, setState] = useState<AdminState>({ phase: "loading" });
  const [selectedUserIds, setSelectedUserIds] = useState<Set<number>>(
    new Set(),
  );
  const [confirmations, setConfirmations] = useState<
    PendingAdminUserDeletion[] | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [quotaTarget, setQuotaTarget] = useState<AdminUserRow | AdminWorkspaceRow | null>(null);
  const [view, setView] = useState<"users" | "workspaces">("users");
  const [expandedUsers, setExpandedUsers] = useState<Set<number>>(new Set());
  const [ownershipBlock, setOwnershipBlock] = useState<TeamOwnershipBlock | null>(null);
  const [updatingQuota, setUpdatingQuota] = useState(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const granted = await probeAdminAccess();
        if (!alive) return;
        if (!granted) {
          setState({ phase: "denied" });
          return;
        }
        const [overview, { users }, { workspaces }] = await Promise.all([getAdminOverview(), getAdminUsers(), getAdminWorkspaces()]);
        if (!alive) return;
        setState({ phase: "ready", overview, users, workspaces });
      } catch (error) {
        if (!alive) return;
        if (error instanceof ApiError && error.status === 404) {
          setState({ phase: "denied" });
          return;
        }
        const message = error instanceof Error
          ? error.message
          : "계정 관리 정보를 불러오지 못했습니다.";
        setState({ phase: "error", message });
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const refresh = async () => {
    const [overview, { users }, { workspaces }] = await Promise.all([
      getAdminOverview(),
      getAdminUsers(),
      getAdminWorkspaces(),
    ]);
    setState({ phase: "ready", overview, users, workspaces });
    const availableUserIds = new Set(users.map((user) => user.id));
    setSelectedUserIds((current) => new Set(
      [...current].filter((userId) => availableUserIds.has(userId)),
    ));
  };

  const toggleUserSelected = (userId: number) => {
    setSelectedUserIds((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const saveUserQuota = async (limitBytes: number) => {
    if (quotaTarget === null || updatingQuota || deleting) return;
    setUpdatingQuota(true);
    setQuotaError(null);
    try {
      if ("kind" in quotaTarget) await updateAdminWorkspaceQuota(quotaTarget.id, limitBytes);
      else await updateAdminUserQuota(quotaTarget.id, limitBytes);
      invalidateStorageQuotaCache();
      await refresh();
      setQuotaTarget(null);
    } catch (error) {
      setQuotaError(actionErrorMessage(
        error,
        "할당 용량을 변경하지 못했습니다.",
      ));
    } finally {
      setUpdatingQuota(false);
    }
  };

  const prepareSelectedUsersDelete = async (targets: AdminUserRow[]) => {
    if (targets.length === 0 || deleting) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      const pending: PendingAdminUserDeletion[] = [];
      for (const user of targets) {
        try {
          await deleteAdminUser(user.id);
          throw new Error("삭제 확인 정보를 불러오지 못했습니다.");
        } catch (error) {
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
      setConfirmations(pending);
    } catch (error) {
      setDeleteError(actionErrorMessage(
        error,
        "사용자를 삭제하지 못했습니다.",
      ));
    } finally {
      setDeleting(false);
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
        try {
          await deleteAdminUser(target.user.id, true);
        } catch (error) {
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
    } finally {
      try {
        await refresh();
      } catch (error) {
        setDeleteError((current) => current ?? actionErrorMessage(
          error,
          "사용자 목록을 새로고침하지 못했습니다.",
        ));
      }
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
    }
  };

  if (state.phase === "denied") return <NotFoundScreen />;
  if (state.phase === "loading") {
    const access = cachedAdminAccess();
    if (access === false) return <NotFoundScreen />;
    return access === true ? <AppShell active="admin" breadcrumb="계정 관리"><p role="status">불러오는 중…</p></AppShell> : null;
  }
  if (state.phase === "error") {
    return (
      <AppShell active="admin" breadcrumb="계정 관리">
        <p className="card-meta" role="alert">{state.message}</p>
      </AppShell>
    );
  }

  const { overview, users, workspaces } = state;
  const emails = new Map(users.map((user) => [user.id, user.email]));
  const selectedUsers = users.filter((user) => selectedUserIds.has(user.id));
  const allUsersSelected = users.length > 0
    && selectedUsers.length === users.length;
  const someUsersSelected = selectedUsers.length > 0 && !allUsersSelected;
  const operationBusy = deleting || updatingQuota;
  return (
    <AppShell active="admin" breadcrumb="계정 관리">
      <div style={STACK_STYLE}>
        <section style={STAT_ROW_STYLE} aria-label="서비스 현황">
          <div className="card" style={STAT_CARD_STYLE}>
            <div className="card-meta">전체 가입자</div>
            <div className="card-title mono">
              {overview.user_count.toLocaleString()}명
            </div>
          </div>
          <div className="card" style={STAT_CARD_STYLE}>
            <div className="card-meta">저장 용량 합계</div>
            <div className="card-title mono">
              {formatBytes(overview.storage_total_bytes)}
            </div>
          </div>
        </section>

        <section className="card admin-users-card" aria-label={view === "users" ? "전체 사용자" : "전체 워크스페이스"}>
          <header className="admin-users-header">
            <h2 className="card-title">{view === "users" ? "전체 사용자" : "전체 워크스페이스"} (용량 내림차순)</h2>
            <div className="seg" role="group" aria-label="관리 보기" style={{ marginLeft: "auto" }}>
              <button type="button" className="seg-opt"
                aria-pressed={view === "users"} onClick={() => setView("users")}>사용자</button>
              <button type="button" className="seg-opt"
                aria-pressed={view === "workspaces"} onClick={() => setView("workspaces")}>워크스페이스</button>
            </div>
            {view === "users" ? <button
              className="btn btn-danger btn-sm"
              style={{ marginLeft: 0 }}
              type="button"
              aria-label="선택한 사용자 삭제"
              disabled={selectedUsers.length === 0 || operationBusy}
              onClick={() => void prepareSelectedUsersDelete(selectedUsers)}
            >
              <Icon name="trash" size={14} />
              {deleting && confirmations === null ? "확인 중…" : "삭제"}
            </button> : null}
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
                    className={`checkbox${allUsersSelected ? " is-on" : ""}`}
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
                    {allUsersSelected ? <Icon name="check" size={10} /> : null}
                  </button>
                </th>
                <th>이메일</th>
                <th>로그인 방식</th>
                <th>가입일</th>
                <th>사용 용량</th>
                <th>할당 용량</th>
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
                  <td><button className="btn btn-ghost btn-sm" type="button"
                    aria-label={`${displayName(user)} 워크스페이스`} aria-expanded={expandedUsers.has(user.id)}
                    onClick={() => setExpandedUsers((current) => {
                      const next = new Set(current);
                      if (next.has(user.id)) next.delete(user.id); else next.add(user.id);
                      return next;
                    })}>{expandedUsers.has(user.id) ? "▾" : "▸"}</button>{displayName(user)}</td>
                  <td>{user.login_methods.length ? user.login_methods.join(" · ") : "—"}</td>
                  <td className="mono">{formatDate(user.created_at)}</td>
                  <td className="mono">{formatBytes(user.bytes_used)}</td>
                  <td>
                    <div className="admin-user-quota">
                      <span className="mono">{formatBytes(user.limit_bytes)}</span>
                      <button
                        className="btn btn-primary btn-sm"
                        type="button"
                        disabled={operationBusy}
                        aria-label={`${displayName(user)} 할당 용량 변경`}
                        onClick={() => {
                          setQuotaError(null);
                          setQuotaTarget(user);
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
                  <td className="mono">{workspace.limit_bytes == null ? "—" : formatBytes(workspace.limit_bytes)}</td>
                </tr>) : null}</Fragment>
              ))}
              {users.length === 0 ? (
                <tr><td colSpan={6}>등록된 사용자가 없습니다.</td></tr>
              ) : null}
            </tbody>
          </table> : <table className="table admin-users-table">
            <thead><tr><th>이름</th><th>종류</th><th>소유자</th><th>멤버</th><th>사용 용량</th><th>할당 용량</th><th>변경</th></tr></thead>
            <tbody>{workspaces.map((workspace) => <tr key={workspace.id}>
              <td>{workspace.name}</td>
              <td>{workspace.kind === "personal" ? "개인" : "팀"}</td>
              <td>{workspace.owner_user_id == null ? "—" : emails.get(workspace.owner_user_id) ?? "—"}</td>
              <td className="mono">{workspace.member_count?.toLocaleString() ?? "—"}</td>
              <td className="mono">{workspace.bytes_used == null ? "—" : formatBytes(workspace.bytes_used)}</td>
              <td className="mono">{workspace.limit_bytes == null ? "—" : formatBytes(workspace.limit_bytes)}{workspace.quota_override ? " *" : ""}</td>
              <td><button type="button" className="btn btn-primary btn-sm" disabled={operationBusy}
                aria-label={`${workspace.name} 할당 용량 변경`}
                onClick={() => { setQuotaError(null); setQuotaTarget(workspace); }}>변경</button></td>
            </tr>)}{workspaces.length === 0 ? <tr><td colSpan={7}>등록된 워크스페이스가 없습니다.</td></tr> : null}</tbody>
          </table>}
        </section>
      </div>

      {ownershipBlock ? <TeamOwnerDeleteDialog target={ownershipBlock} onClose={() => setOwnershipBlock(null)} /> : null}

      {confirmations ? (
        <DeleteUsersDialog
          targets={confirmations}
          busy={deleting}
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
          key={`${"kind" in quotaTarget ? "workspace" : "user"}:${quotaTarget.id}`}
          user={quotaTarget}
          busy={updatingQuota}
          error={quotaError}
          onClose={() => {
            if (!updatingQuota) {
              setQuotaTarget(null);
              setQuotaError(null);
            }
          }}
          onConfirm={(limitBytes) => void saveUserQuota(limitBytes)}
        />
      ) : null}
    </AppShell>
  );
}

function TeamOwnerDeleteDialog({ target, onClose }: { target: TeamOwnershipBlock; onClose: () => void }) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { confirmRef.current?.focus(); }, []);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);
  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <section className="dialog project-action-dialog" role="dialog" aria-modal="true" aria-labelledby="admin-owner-block-title">
      <h2 className="dialog-title" id="admin-owner-block-title">삭제할 수 없어요</h2>
      <p>{displayName(target.user)} 님은 아래 팀의 소유자예요. 먼저 소유권을 다른 멤버에게 넘겨야 삭제할 수 있어요.</p>
      <ul>{target.workspaces.map((workspace) => <li key={workspace.id}>{workspace.name}</li>)}</ul>
      <div className="dialog-actions"><button className="btn btn-primary" type="button" ref={confirmRef} onClick={onClose}>확인</button></div>
    </section>
  </div>;
}

interface QuotaLimitDialogProps {
  user: AdminUserRow | AdminWorkspaceRow;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (limitBytes: number) => void;
}

function QuotaLimitDialog({
  user,
  busy,
  error,
  onClose,
  onConfirm,
}: QuotaLimitDialogProps) {
  const [value, setValue] = useState(() => user.limit_bytes == null ? "" : quotaGiBFromBytes(user.limit_bytes));
  const inputRef = useRef<HTMLInputElement>(null);
  const limitBytes = quotaBytesFromGiB(value);
  const belowCurrentUsage = limitBytes !== null && user.bytes_used != null && limitBytes < user.bytes_used;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [busy, onClose]);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="dialog project-action-dialog quota-limit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quota-limit-title"
        aria-describedby="quota-limit-description"
      >
        <h2 className="dialog-title" id="quota-limit-title">할당 용량 변경</h2>
        <p id="quota-limit-description">
          <strong>{"kind" in user ? user.name : displayName(user)}</strong> {"kind" in user ? "워크스페이스" : "계정"}에 사용할 수 있는 최대 저장
          용량을 설정합니다.
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (limitBytes !== null && !busy) onConfirm(limitBytes);
          }}
        >
          <div className="field">
            <label htmlFor="admin-user-quota-limit">할당 용량 (GB)</label>
            <div className="quota-limit-input">
              <input
                className={`input${limitBytes === null ? " is-error" : ""}`}
                id="admin-user-quota-limit"
                ref={inputRef}
                type="number"
                min="0.1"
                step="0.1"
                required
                value={value}
                disabled={busy}
                aria-invalid={limitBytes === null}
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
            <div><dt>현재 사용량</dt><dd>{user.bytes_used == null ? "—" : formatBytes(user.bytes_used)}</dd></div>
            <div><dt>현재 할당량</dt><dd>{user.limit_bytes == null ? "—" : formatBytes(user.limit_bytes)}</dd></div>
          </dl>
          <p className="hint">
            사용량보다 작게 설정해도 기존 데이터는 유지되며, 용량을 확보할
            때까지 새 업로드와 학습이 제한됩니다.
          </p>
          {belowCurrentUsage ? (
            <div className="quota-limit-warning" role="alert">
              새 할당량이 현재 사용량보다 작습니다. 저장 후 이 계정은 즉시
              용량 초과 상태가 됩니다.
            </div>
          ) : null}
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
              onClick={onClose}
            >취소</button>
            <button
              className="btn btn-primary"
              type="submit"
              disabled={busy || limitBytes === null}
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

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [busy, onClose]);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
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

const MARKET_FIELDS: MarketField[] = ["건설·안전", "물류", "교통", "제조", "농업"];
const IMPORT_REASONS: Record<string, string> = {
  no_label: "라벨 없음", broken_label: "깨진 라벨", broken_image: "깨진 이미지",
  ambiguous_label: "라벨 짝이 여러 개", ambiguous_empty_label: "빈 라벨의 종류가 모호함",
  unknown_empty_label: "빈 라벨의 종류를 알 수 없음",
};
const jobActive = (job: MarketImportJob | null | undefined) => !!job && ["queued", "running"].includes(job.state);
const importActive = (source: MarketSource) => jobActive(source.last_import) || jobActive(source.last_labeling_import);

export function AdminMarketPage() {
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
  if (state.phase === "error") return <AppShell active="admin-market" breadcrumb="마켓 관리">
    <p className="card-meta" role="alert">{state.message}</p>
  </AppShell>;
  return <MarketAdminPanel />;
}

type MarketTab = "sources" | "dataset" | "labeling" | "open";
type ListingKind = Exclude<MarketTab, "sources" | "open">;
type MarketEntry = AdminMarketListing | AdminLabelingListing;
interface MarketEdit {
  kind: ListingKind;
  listing: MarketEntry;
  title: string;
  field: MarketField | "";
  price: string;
  description: string;
}
const MARKET_TABS: { id: MarketTab; title: string }[] = [
  { id: "sources", title: "원본 폴더" }, { id: "dataset", title: "데이터셋 마켓" }, { id: "labeling", title: "라벨링 스튜디오" },
  { id: "open", title: "오픈 데이터셋" },
];
const marketKind = (kind: string) => kind === "bbox" ? "박스" : "다각형";
const marketNumber = (value: number) => value.toLocaleString("ko-KR");
const marketPrice = (value: number | null) => value === null || !Number.isFinite(value) ? "가격 미정"
  : value > 0 && value % 10000 === 0 ? `${marketNumber(value / 10000)}만 원` : `${marketNumber(value)}원`;
function marketDate(value?: string, withTime = false) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getMonth() + 1}월 ${date.getDate()}일${withTime
    ? ` ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` : ""}`;
}
function marketEdit(kind: ListingKind, listing: MarketEntry): MarketEdit {
  return { kind, listing, title: listing.title, description: listing.description,
    field: "field" in listing ? listing.field ?? "" : "",
    price: "price" in listing && listing.price != null ? String(listing.price) : "" };
}
function MarketTag({ status }: { status: "draft" | "published" }) {
  return <span className={`tag tag-${status === "published" ? "ok" : "warn"}`}><span className="dot" />{status === "published" ? "공개" : "초안"}</span>;
}
function MarketLock() {
  // The lock glyph from the approved screen, without extending the shared icon set.
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>;
}
function MarketPreview({ kind, id, n = 0, className }: { kind: ListingKind; id: number; n?: number; className?: string }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    let alive = true, created = "";
    const controller = new AbortController();
    setUrl("");
    const get = kind === "dataset" ? getAdminMarketPreview : getAdminLabelingPreview;
    void get(id, n, controller.signal).then(blob => {
      if (!alive) return;
      created = URL.createObjectURL(blob); setUrl(created);
    }).catch(() => { /* A missing thumbnail leaves the same sized placeholder. */ });
    return () => { alive = false; controller.abort(); if (created) URL.revokeObjectURL(created); };
  }, [kind, id, n]);
  return url ? <img className={className} src={url} alt="" aria-hidden="true" /> : <div className={className} aria-hidden="true" />;
}
function MarketProgress({ job, folder = false }: { job: MarketImportJob; folder?: boolean }) {
  return <div className="admin-market-progress" role="status"><span>{job.kind === "labeling"
    ? "라벨링 스튜디오로 올리는 중" : job.phase === "classifying" ? "그림과 라벨을 확인하는 중" : folder ? "그림을 복사하는 중" : "데이터셋 마켓으로 불러오는 중"}
    {job.progress ? <> <b className="mono">{marketNumber(job.progress.processed)} / {marketNumber(job.progress.total)}</b>장</> : null}</span>
    {job.progress ? <span className="bar"><i style={{ width: `${job.progress.total > 0 ? Math.min(100, Math.max(0, job.progress.processed / job.progress.total * 100)) : 0}%` }} /></span> : null}</div>;
}
function MarketSheetHead({ tag, title, sub, onClose }: { tag: ReactNode; title: string; sub: string; onClose: () => void }) {
  return <header className="admin-market-sheet-head">{tag}
    <button type="button" className="btn btn-ghost btn-sm icon-button" aria-label="닫기" onClick={onClose} style={{ gridRow: "1 / 3", gridColumn: 2 }}><Icon name="x" size={16} /></button>
    <h2 id="amk-sheet-title">{title}</h2><p>{sub}</p></header>;
}
function MarketJobReport({ job, labeling = false }: { job: MarketImportJob | null; labeling?: boolean }) {
  if (!job) return <p className="hint">{labeling ? "아직 올린 적이 없습니다." : "아직 불러온 적이 없습니다."}</p>;
  if (jobActive(job)) return <MarketProgress job={job} folder />;
  if (job.state === "failed") return <div className="banner-danger" role="alert">{job.error || "불러오기에 실패했습니다. 다시 시도해 주세요."}</div>;
  const report = job.report;
  if (!report) return null;
  if (labeling && report.labeling) return <dl className="admin-market-facts">
    <dt>라벨 없는 그림</dt><dd>{marketNumber(report.labeling.images)}장</dd><dt>그때 새로 추가</dt><dd>{marketNumber(report.labeling.added)}장</dd>
    <dt>라벨 종류</dt><dd>{job.label_type ? marketKind(job.label_type) : "—"} (고정)</dd></dl>;
  const groups: Record<string, number> = {};
  for (const item of report.excluded) groups[item.reason] = (groups[item.reason] ?? 0) + 1;
  return <><dl className="admin-market-facts">
    <dt>박스 라벨 그림</dt><dd>{marketNumber(report.bbox.images)}장 · 박스 {marketNumber(report.bbox.annotations)}개{report.bbox.empty ? ` · 빈 라벨 ${marketNumber(report.bbox.empty)}장` : ""}</dd>
    <dt>다각형 라벨 그림</dt><dd>{report.polygon.images ? `${marketNumber(report.polygon.images)}장 · 다각형 ${marketNumber(report.polygon.annotations)}개${report.polygon.empty ? ` · 빈 라벨 ${marketNumber(report.polygon.empty)}장` : ""}` : "없음"}</dd>
    <dt>그때 새로 추가</dt><dd>{marketNumber(report.bbox.added + report.polygon.added)}장</dd>
    <dt>제외</dt><dd>{report.excluded.length ? `${marketNumber(report.excluded.length)}장 — ${Object.entries(groups).map(([reason, count]) => `${IMPORT_REASONS[reason] ?? reason} ${marketNumber(count)}장`).join(", ")}` : "없음"}</dd>
  </dl>{report.excluded.length ? <details><summary className="hint">제외된 그림 {marketNumber(report.excluded.length)}장 보기</summary>
    <ul className="admin-market-excluded">{report.excluded.slice(0, 60).map(item => <li key={item.path}><span title={item.path}>{item.path}</span>{IMPORT_REASONS[item.reason] ?? item.reason}</li>)}
      {report.excluded.length > 60 ? <li><span>…</span>외 {marketNumber(report.excluded.length - 60)}장</li> : null}</ul></details> : null}</>;
}
function LabelingImportDialog({ source, fixed, onClose, onConfirm }: { source: MarketSource; fixed: "bbox" | "polygon" | null; onClose: () => void; onConfirm: (kind: "bbox" | "polygon") => void }) {
  const [kind, setKind] = useState<"bbox" | "polygon">("bbox");
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => { confirm.current?.focus(); }, []);
  const noLabel = source.last_import?.report?.excluded.filter(item => item.reason === "no_label").length;
  return <div className="dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="dialog admin-market-dialog" role="dialog" aria-modal="true" aria-labelledby="amk-dialog-title"
      onKeyDown={event => {
        if (event.key !== "Tab") return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const target = event.shiftKey ? buttons[0] : buttons.at(-1);
        if (document.activeElement === target) { event.preventDefault(); (event.shiftKey ? buttons.at(-1) : buttons[0])?.focus(); }
      }}>
      <h2 className="dialog-title" id="amk-dialog-title">라벨링 스튜디오로 올리기</h2>
      <p><b className="admin-market-folder">{source.name}</b> 폴더에서 <b>라벨이 없는 그림만</b> 골라 라벨링 스튜디오 항목으로 올립니다.
        {noLabel === undefined ? "" : noLabel > 0 ? ` 마지막 확인 때 라벨 없는 그림은 ${marketNumber(noLabel)}장이었습니다.` : " 마지막 확인 때는 라벨 없는 그림이 없었습니다 — 그 뒤 폴더에 넣은 그림만 올라갑니다."}
        {" "}새 항목은 초안으로 만들어져, 공개하기 전에는 손님에게 보이지 않습니다.</p>
      <div className="field"><span className="field-label">라벨 종류</span>{fixed ? <><div className="admin-market-locked"><MarketLock />{marketKind(fixed)} · 이미 정해짐</div>
        <div className="hint">이 폴더의 라벨링 항목이 이미 있어 종류를 바꿀 수 없습니다. 새 그림만 더해집니다.</div></> : <>
        <div className="seg" role="group" aria-label="라벨 종류">{(["bbox", "polygon"] as const).map(value => <button className="seg-opt" type="button" key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>{marketKind(value)}</button>)}</div>
        <div className="hint">참여자가 그릴 라벨 모양입니다. 한 번 정하면 바꿀 수 없습니다.</div></>}</div>
      <div className="dialog-actions"><button className="btn btn-ghost" type="button" onClick={onClose}>취소</button>
        <button className="btn btn-primary" type="button" ref={confirm} onClick={() => onConfirm(fixed ?? kind)}>{fixed ? "새 그림 올리기" : "올리기"}</button></div>
    </section></div>;
}
function MarketAdminPanel() {
  const [sources, setSources] = useState<MarketSource[]>([]);
  const [listings, setListings] = useState<AdminMarketListing[]>([]);
  const [labelings, setLabelings] = useState<AdminLabelingListing[]>([]);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<Record<MarketTab, string>>({ sources: "", dataset: "", labeling: "", open: "" });
  const [actionError, setActionError] = useState("");
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState<MarketTab>("sources");
  const [filter, setFilter] = useState<"all" | "draft" | "published">("all");
  const [folderName, setFolderName] = useState<string | null>(null);
  const [editor, setEditor] = useState<MarketEdit | null>(null);
  const [dialogName, setDialogName] = useState<string | null>(null);
  const [pending, setPending] = useState<(() => void) | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [saveError, setSaveError] = useState("");
  const [starting, setStarting] = useState<Set<string>>(new Set());
  const startingRef = useRef(new Set<string>()), savingRef = useRef(false), mounted = useRef(true);
  const returnFocus = useRef<HTMLElement | null>(null), dialogFocus = useRef<HTMLElement | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const initial = editor ? marketEdit(editor.kind, editor.listing) : null;
  const dirty = !!editor && !!initial && (["title", "description", "price", "field"] as const).some(key => editor[key] !== initial[key]);
  const closeSheet = () => { setEditor(null); setFolderName(null); setPending(null); returnFocus.current?.focus(); };
  const guard = (next: () => void) => { if (savingRef.current) return; if (dirty) setPending(() => next); else next(); };
  const closeDialog = () => { setDialogName(null); dialogFocus.current?.focus(); };
  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (dialogName) { event.preventDefault(); closeDialog(); }
      else if (editor || folderName) { event.preventDefault(); guard(closeSheet); }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [dialogName, editor, folderName, dirty]);

  const readLists = () => Promise.allSettled([getAdminMarketSources(), getAdminMarketListings(), getAdminLabelingListings()]);
  const applyLists = ([source, dataset, labeling]: Awaited<ReturnType<typeof readLists>>) => {
    // Update product totals before clearing completed job ids (which stops polling).
    if (dataset.status === "fulfilled") setListings(dataset.value.listings);
    if (labeling.status === "fulfilled") setLabelings(labeling.value.listings);
    if (source.status === "fulfilled") setSources(source.value.sources);
    setErrors({ sources: source.status === "rejected" ? actionErrorMessage(source.reason, "원본 폴더를 불러오지 못했습니다.") : "",
      dataset: dataset.status === "rejected" ? actionErrorMessage(dataset.reason, "데이터셋 상품을 불러오지 못했습니다.") : "",
      labeling: labeling.status === "rejected" ? actionErrorMessage(labeling.reason, "라벨링 항목을 불러오지 못했습니다.") : "", open: "" });
  };
  useEffect(() => {
    let alive = true;
    setLoading(true);
    void readLists().then(results => { if (alive) { applyLists(results); setLoading(false); } });
    return () => { alive = false; };
  }, [reload]);
  const activeIds = sources.flatMap(source => [source.last_import, source.last_labeling_import]).filter(jobActive).map(job => job!.id).join(",");
  useEffect(() => {
    if (!activeIds) return;
    let alive = true, timer: number | undefined;
    const poll = async () => {
      try {
        const jobs = await Promise.all(activeIds.split(",").map(id => getAdminMarketImport(Number(id))));
        if (!alive) return;
        if (jobs.some(job => !jobActive(job))) {
          const results = await readLists();
          if (!alive) return;
          applyLists(results);
        }
        setSources(current => current.map(source => ({ ...source,
          last_import: jobs.find(job => job.id === source.last_import?.id) ?? source.last_import,
          last_labeling_import: jobs.find(job => job.id === source.last_labeling_import?.id) ?? source.last_labeling_import,
        })));
        setActionError("");
      } catch (error) { if (alive) setActionError(actionErrorMessage(error, "불러오기 상태를 확인하지 못했습니다.")); }
      finally { if (alive) timer = window.setTimeout(() => void poll(), 1000); }
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [activeIds, reload]);

  const start = async (name: string, labelType?: "bbox" | "polygon") => {
    if (startingRef.current.has(name) || sources.some(source => source.name === name && importActive(source))) return;
    startingRef.current.add(name); setStarting(new Set(startingRef.current)); setActionError("");
    try {
      const job = await (labelType ? startAdminLabelingImport(name, labelType) : startAdminMarketImport(name));
      if (mounted.current) setSources(current => current.map(source => source.name === name ? { ...source, [labelType ? "last_labeling_import" : "last_import"]: job } : source));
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
    savingRef.current = true; setSaving(true); setSaveError("");
    const body = { title: editor.title.trim(), description: editor.description, status };
    try {
      let saved: MarketEntry;
      if (editor.kind === "dataset") {
        const result = await updateAdminMarketListing(editor.listing.id, { ...body, field: editor.field || null, price: amount });
        saved = result;
        if (mounted.current) setListings(current => current.map(item => item.id === result.id ? result : item));
      } else {
        const result = await updateAdminLabelingListing(editor.listing.id, body);
        saved = result;
        if (mounted.current) setLabelings(current => current.map(item => item.id === result.id ? result : item));
      }
      if (mounted.current) {
        setEditor(marketEdit(editor.kind, saved)); setPending(null);
        setSaveMessage(status === editor.listing.status ? "저장했습니다" : status === "published" ? "공개했습니다 — 이제 손님에게 보입니다" : "비공개로 바꿨습니다 — 초안으로 돌아갔습니다");
      }
    } catch (error) { if (mounted.current) setSaveError(actionErrorMessage(error, "상품을 저장하지 못했습니다.")); }
    finally { savingRef.current = false; if (mounted.current) setSaving(false); }
  };
  const edit = (key: "title" | "description" | "price" | "field", value: string) => {
    setEditor(current => current ? { ...current, [key]: value } : current); setSaveMessage(""); setSaveError("");
  };
  const openListing = (kind: ListingKind, listing: MarketEntry) => guard(() => {
    returnFocus.current = document.activeElement as HTMLElement | null;
    setEditor(marketEdit(kind, listing)); setFolderName(null); setTab(kind); setSaveError(""); setSaveMessage("");
  });
  const openFolder = (name: string) => guard(() => {
    returnFocus.current = document.activeElement as HTMLElement | null; setFolderName(name); setEditor(null);
  });
  const openDialog = (name: string) => { dialogFocus.current = document.activeElement as HTMLElement | null; setDialogName(name); };
  const rowKey = (event: ReactKeyboardEvent<HTMLTableRowElement>, open: () => void) => {
    if (event.target !== event.currentTarget || !["Enter", " "].includes(event.key)) return;
    event.preventDefault(); open();
  };
  const changeTab = (next: MarketTab) => guard(() => { closeSheet(); setTab(next); setFilter("all"); });
  const buttons = (source: MarketSource) => <>
    <button className="btn btn-secondary btn-sm" type="button" disabled={importActive(source) || starting.has(source.name)} onClick={event => { event.stopPropagation(); void start(source.name); }}>데이터셋 마켓으로 불러오기</button>
    <button className="btn btn-secondary btn-sm" type="button" disabled={importActive(source) || starting.has(source.name)} onClick={event => { event.stopPropagation(); openDialog(source.name); }}>라벨링 스튜디오로 올리기</button>
  </>;
  const folderEntries = (name: string): { kind: ListingKind; item: MarketEntry }[] => [
    ...listings.filter(item => item.source_folder === name).map(item => ({ kind: "dataset" as const, item })),
    ...labelings.filter(item => item.source_folder === name).map(item => ({ kind: "labeling" as const, item })),
  ];
  const currentState = (items: MarketEntry[], labeling = false) => items.length ? <div className="admin-market-state">
    <div>{items.map((item, i) => <Fragment key={item.id}>{i ? " · " : ""}{marketKind(item.label_type)} <b className="mono">{marketNumber(item.image_count)}</b>장</Fragment>)}</div>
    <span>{items.map(item => item.status === "published" ? "공개" : "초안").join(" · ")}{labeling ? " · 라벨 종류 고정" : ""}</span>
  </div> : <span className="is-faint">없음</span>;
  const folder = sources.find(source => source.name === folderName);
  const dialog = sources.find(source => source.name === dialogName);
  const folderItems = folder ? folderEntries(folder.name) : [];
  const rows: MarketEntry[] = tab === "dataset" ? listings : labelings;
  const filtered = rows.filter(item => filter === "all" || item.status === filter);
  // 오픈 데이터셋은 아직 올리는 기능이 없다 — 탭만 있고 늘 비어 있다.
  const lengths = { sources: sources.length, dataset: listings.length, labeling: labelings.length, open: 0 };
  const empty = { sources: ["NAS 에 원본 폴더가 없습니다", "마켓 원본 폴더에 그림 폴더를 넣은 뒤 새로고침을 눌러 주세요."],
    dataset: ["아직 데이터셋 상품이 없습니다", "원본 폴더 탭에서 “데이터셋 마켓으로 불러오기”를 누르면 초안 상품이 생깁니다."],
    labeling: ["아직 라벨링 항목이 없습니다", "원본 폴더 탭에서 “라벨링 스튜디오로 올리기”를 누르면 초안 항목이 생깁니다."],
    open: ["아직 오픈 데이터셋이 없습니다", "오픈 데이터셋으로 올리는 기능은 아직 없습니다."] };
  return <>
    <AppShell active="admin-market" breadcrumb="마켓 관리" mainClassName="admin-market">
      <div className="page-heading-row"><div className="admin-market-title"><h1>마켓 관리</h1><p>NAS 원본 폴더로 마켓 상품을 만들고, 손님에게 보일지 정합니다.</p></div>
        <button className="btn btn-secondary btn-sm" type="button" onClick={() => setReload(value => value + 1)}><Icon name="refresh" size={14} />새로고침</button></div>
      <div className="admin-market-tabs" role="tablist" aria-label="마켓 관리 보기">{MARKET_TABS.map((item, index) => <button className="admin-market-tab" type="button" role="tab" id={`amk-tab-${item.id}`} aria-controls="amk-panel" aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} key={item.id}
        onClick={() => changeTab(item.id)} onKeyDown={event => {
          const count = MARKET_TABS.length;
          const next = event.key === "ArrowRight" ? (index + 1) % count : event.key === "ArrowLeft" ? (index + count - 1) % count : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : null;
          if (next !== null) { event.preventDefault(); guard(() => { closeSheet(); setTab(MARKET_TABS[next].id); setFilter("all"); document.getElementById?.(`amk-tab-${MARKET_TABS[next].id}`)?.focus(); }); }
        }}>{item.title} <span className="admin-market-count">{loading || errors[item.id] ? "–" : lengths[item.id]}</span></button>)}</div>
      {actionError ? <div className="banner-danger" role="alert">{actionError}</div> : null}
      <section role="tabpanel" id="amk-panel" aria-labelledby={`amk-tab-${tab}`}>
        {loading ? <><span className="sr-only" role="status">불러오는 중…</span><table className="table admin-market-table" aria-busy="true"><tbody>{[0, 1, 2, 3].map(i => <tr className="admin-market-skeleton" key={i}>{[0, 1, 2, 3, 4].map(j => <td key={j}><i /></td>)}</tr>)}</tbody></table></>
        : errors[tab] ? <div className="banner-danger" role="alert">{errors[tab]} <button className="btn btn-ghost btn-sm" type="button" onClick={() => setReload(value => value + 1)}>다시 시도</button></div>
        : tab === "open" || lengths[tab] === 0 ? <div className="empty admin-market-empty"><b>{empty[tab][0]}</b><span>{empty[tab][1]}</span></div>
        : tab === "sources" ? <table className="table admin-market-table" aria-label="원본 폴더 목록">
          <colgroup>{[190, 200, 170, 130].map(width => <col key={width} style={{ width }} />)}<col /></colgroup>
          <thead><tr><th>폴더</th><th>데이터셋 마켓 (지금)</th><th>라벨링 스튜디오 (지금)</th><th>마지막 불러오기</th><th style={{ textAlign: "right" }}>마켓으로 보내기</th></tr></thead>
          <tbody>{sources.map(source => {
            const entries = folderEntries(source.name), last = source.last_import ?? source.last_labeling_import;
            const run = jobActive(source.last_import) ? source.last_import : jobActive(source.last_labeling_import) ? source.last_labeling_import : null;
            return <tr key={source.name} tabIndex={0} aria-selected={folderName === source.name} onClick={() => openFolder(source.name)} onKeyDown={event => rowKey(event, () => openFolder(source.name))}>
              <td><strong className="admin-market-folder">{source.name}</strong><span className="admin-market-sub">{entries.length ? `마켓 상품 ${entries.length}개` : "아직 마켓에 없음"}</span></td>
              <td>{currentState(entries.filter(entry => entry.kind === "dataset").map(entry => entry.item))}</td><td>{currentState(entries.filter(entry => entry.kind === "labeling").map(entry => entry.item), true)}</td>
              <td>{!last ? <span className="is-faint">불러온 적 없음</span> : jobActive(last) ? <span className="tag tag-info"><span className="dot dot-pulse" />진행 중</span>
                : last.state === "failed" ? <><span className="tag tag-danger"><span className="dot" />실패</span><span className="admin-market-sub">{marketDate(last.created_at)}</span></>
                : <div className="admin-market-state"><div>{marketDate(last.created_at)}</div><span>{last.report?.excluded.length ? `제외 ${marketNumber(last.report.excluded.length)}장` : "제외 없음"}</span></div>}</td>
              <td>{run ? <MarketProgress job={run} /> : starting.has(source.name) ? <div className="admin-market-progress" role="status">불러오기를 시작하는 중…</div> : <div className="admin-market-actions-cell">{buttons(source)}</div>}</td>
            </tr>;
          })}</tbody></table>
        : <><div className="admin-market-toolbar" role="group" aria-label="상태">{(["all", "draft", "published"] as const).map(value => <button className="chip" type="button" key={value} aria-pressed={filter === value} onClick={() => guard(() => { closeSheet(); setFilter(value); })}>
          {value === "all" ? "전체" : value === "draft" ? "초안" : "공개"} <span className="mono">{value === "all" ? rows.length : rows.filter(item => item.status === value).length}</span></button>)}<p className="hint">초안은 손님에게 보이지 않습니다. 줄을 눌러 다듬고 공개하세요.</p></div>
          <table className="table admin-market-table" aria-label={`${tab === "dataset" ? "데이터셋 상품" : "라벨링 항목"} 목록`}>
            <colgroup><col />{[90, 110, ...(tab === "dataset" ? [110] : []), 96, 150, 100].map((width, i) => <col key={i} style={{ width }} />)}</colgroup>
            <thead><tr><th>{tab === "dataset" ? "상품" : "항목"}</th><th>종류</th><th className="num">장수</th>{tab === "dataset" ? <th className="num">가격</th> : null}<th>상태</th><th>출처 폴더</th><th className="num">수정</th></tr></thead>
            <tbody>{filtered.map(item => <tr key={item.id} tabIndex={0} aria-selected={editor?.kind === tab && editor.listing.id === item.id} onClick={() => openListing(tab, item)} onKeyDown={event => rowKey(event, () => openListing(tab, item))}>
              <td><div className="admin-market-item">{item.preview_count ? <MarketPreview kind={tab} id={item.id} className="admin-market-thumb" /> : <div className="admin-market-thumb" aria-hidden="true" />}<div style={{ minWidth: 0 }}><strong>{item.title || "제목 없음"}</strong><span className="admin-market-sub">{tab === "labeling" ? "라벨 없는 그림" : "field" in item ? item.field || "분야 미지정" : "분야 미지정"}</span></div></div></td>
              <td>{marketKind(item.label_type)}</td><td className="num">{marketNumber(item.image_count)}장</td>{tab === "dataset" ? <td className="num">{"price" in item && item.price !== null ? marketPrice(item.price) : <span className="is-faint">미정</span>}</td> : null}
              <td><MarketTag status={item.status} /></td><td><span className="admin-market-folder">{item.source_folder}</span></td><td className="num">{marketDate(item.updated_at)}</td>
            </tr>)}{!filtered.length ? <tr><td colSpan={tab === "dataset" ? 7 : 6} style={{ textAlign: "center", color: "var(--color-muted)" }}>이 상태의 {tab === "dataset" ? "상품" : "항목"}이 없습니다</td></tr> : null}</tbody></table></>}
      </section>
    </AppShell>
    {folder ? <aside className="admin-market-sheet" aria-labelledby="amk-sheet-title">
      <MarketSheetHead tag={<span className={`tag tag-${importActive(folder) ? "info" : folder.last_import?.state === "failed" ? "danger" : "neutral"}`}>{importActive(folder) ? <><span className="dot dot-pulse" />진행 중</> : folder.last_import?.state === "failed" ? "마지막 불러오기 실패" : folderItems.length ? "마켓에 있음" : "아직 마켓에 없음"}</span>} title={folder.name} sub="NAS 원본 폴더 · 읽기 전용 — 이 폴더의 그림을 마켓으로 복사합니다" onClose={() => guard(closeSheet)} />
      <div className="admin-market-sheet-body"><section className="admin-market-section"><h3>지금 마켓에 있는 것</h3><div className="admin-market-links">
        {folderItems.length ? folderItems.map(({ kind, item }) => <button className="admin-market-link" type="button" key={`${kind}:${item.id}`} onClick={() => { setFilter("all"); openListing(kind, item); }}><span><strong>{item.title}</strong><span className="admin-market-sub">{kind === "dataset" ? "데이터셋" : "라벨링"} · {marketKind(item.label_type)} · {marketNumber(item.image_count)}장</span></span><MarketTag status={item.status} /><Icon name="chevron-right" /></button>) : <p className="hint">아직 이 폴더로 만든 상품이 없습니다.</p>}
      </div></section><section className="admin-market-section"><h3>마지막 데이터셋 불러오기{folder.last_import ? ` · ${marketDate(folder.last_import.created_at, true)}` : ""}</h3><MarketJobReport job={folder.last_import} /></section>
        <section className="admin-market-section"><h3>마지막 라벨링 올리기{folder.last_labeling_import ? ` · ${marketDate(folder.last_labeling_import.created_at, true)}` : ""}</h3><MarketJobReport job={folder.last_labeling_import} labeling /></section></div>
      <footer className="admin-market-sheet-foot"><p className="hint">다시 불러오면 새 그림만 더해집니다.</p>{buttons(folder)}</footer>
    </aside> : null}
    {editor ? <aside className="admin-market-sheet" aria-labelledby="amk-sheet-title">
      <MarketSheetHead tag={<MarketTag status={editor.listing.status} />} title={editor.listing.title || "제목 없음"} sub={`${editor.kind === "dataset" ? "데이터셋 상품" : "라벨링 항목"} · ${editor.listing.source_folder} · ${marketKind(editor.listing.label_type)} · ${marketNumber(editor.listing.image_count)}장`} onClose={() => guard(closeSheet)} />
      <div className="admin-market-sheet-body"><section className="admin-market-section"><h3>미리보기 사진 {editor.listing.preview_count}장</h3><div className="admin-market-previews">
        {editor.listing.preview_count ? Array.from({ length: Math.min(6, editor.listing.preview_count) }, (_, n) => <MarketPreview key={`${editor.kind}:${editor.listing.id}:${n}`} kind={editor.kind} id={editor.listing.id} n={n} />) : <div className="admin-market-previews-none">미리볼 그림이 없습니다</div>}
      </div></section><section className="admin-market-section"><h3>{editor.kind === "dataset" ? "상품 정보" : "항목 정보"}</h3>
        <form className="admin-market-form" noValidate onSubmit={event => { event.preventDefault(); if (dirty) void save(editor.listing.status); }}>
          <div className="field is-wide"><label htmlFor="amk-title">제목</label><input id="amk-title" className="input" maxLength={255} value={editor.title} disabled={saving} onChange={event => edit("title", event.currentTarget.value)} /></div>
          {editor.kind === "dataset" ? <><div className="field"><label htmlFor="amk-field">분야</label><select className="select" id="amk-field" value={editor.field} disabled={saving} onChange={event => edit("field", event.currentTarget.value)}><option value="">미지정</option>{MARKET_FIELDS.map(field => <option key={field} value={field}>{field}</option>)}</select></div>
            <div className="field"><label htmlFor="amk-price">가격 (원)</label><input className="input mono" id="amk-price" inputMode="numeric" placeholder="공개하려면 필요" value={editor.price} disabled={saving} onChange={event => edit("price", event.currentTarget.value)} /></div></> : null}
          <div className="field"><span className="field-label">라벨 종류</span><div className="admin-market-locked"><MarketLock />{marketKind(editor.listing.label_type)} · {editor.kind === "dataset" ? "원본 라벨 그대로" : "올릴 때 정해짐"}</div></div>
          <div className="field is-wide"><label htmlFor="amk-description">설명</label><textarea className="input" id="amk-description" maxLength={20000} placeholder="손님이 카드 아래에서 읽는 소개 글" value={editor.description} disabled={saving} onChange={event => edit("description", event.currentTarget.value)} /></div>
        </form></section>
        <section className="admin-market-section"><h3>손님에게 이렇게 보입니다 · {editor.kind === "dataset" ? "데이터셋 마켓" : "라벨링 스튜디오"}</h3><div className="admin-market-customer"><article className="card market-item">
          {editor.listing.preview_count ? <MarketPreview kind={editor.kind} id={editor.listing.id} className="market-thumb" /> : <div className="market-thumb" aria-hidden="true" />}
          <div className="market-item-body"><h3>{editor.title || "제목 없음"}</h3><p className="market-item-meta"><span>{marketNumber(editor.listing.image_count)}장 · {marketKind(editor.listing.label_type)}</span>{editor.kind === "dataset" ? <b className="mono">{marketPrice(editor.price.trim() === "" ? null : Number(editor.price))}</b> : null}</p>
            <p className="market-seller">{editor.listing.seller_name}</p>{editor.kind === "labeling" && editor.description ? <p className="labeling-market-description">{editor.description}</p> : null}</div>
        </article></div></section>
      </div>
      <footer className="admin-market-sheet-foot" hidden={!!pending}>
        <p className={saveError ? "error-text" : `hint ${dirty ? "save-pending" : saveMessage ? "save-ok" : ""}`} role={saveError ? "alert" : undefined}>{saveError || (dirty ? "저장하지 않은 변경이 있습니다" : saveMessage || (editor.listing.status === "published" ? "공개 중 — 저장하면 손님 화면에 바로 반영됩니다." : "초안 — 저장해도 손님에게는 보이지 않습니다."))}</p>
        {editor.listing.status === "published" ? <><button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={() => void save("draft")}>비공개로 전환</button><button className="btn btn-primary btn-sm" type="button" disabled={saving || !dirty} onClick={() => void save("published")}>저장</button></>
          : <><button className="btn btn-secondary btn-sm" type="button" disabled={saving || !dirty} onClick={() => void save("draft")}>저장</button><button className="btn btn-primary btn-sm" type="button" disabled={saving} onClick={() => void save("published")}>저장하고 공개</button></>}
      </footer>
      {pending ? <div className="admin-market-discard" role="alert"><span>저장하지 않은 변경이 있습니다.</span><button className="btn btn-ghost btn-sm" type="button" onClick={() => setPending(null)}>계속 편집</button><button className="btn btn-secondary btn-sm" type="button" onClick={() => { setPending(null); pending(); }}>버리고 닫기</button></div> : null}
    </aside> : null}
    {dialog ? <LabelingImportDialog key={dialog.name} source={dialog} fixed={dialog.labeling_label_type ?? labelings.find(item => item.source_folder === dialog.name)?.label_type ?? null} onClose={closeDialog} onConfirm={kind => { closeDialog(); void start(dialog.name, kind); }} /> : null}
  </>;
}
