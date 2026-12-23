import { useEffect, useRef, useState } from "react";

import { ApiError } from "../api/client";
import { deleteWorkspace, enableDefaultInvite, getWorkspaceInvites, getWorkspaceMembers,
  leaveWorkspace, removeWorkspaceMember, renameWorkspace, revokeWorkspaceInvite,
  workspaceErrorCode, workspaceErrorMessage,
  type WorkspaceInviteRow, type WorkspaceMemberRow, type WorkspaceNotEmpty } from "../api/workspaces";
import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { WorkspaceDialog } from "../components/WorkspaceDialog";
import { NewWorkspaceDialog } from "../components/NewWorkspaceDialog";
import { navigateWithinApp } from "../navigation";
import { getWorkspaceSnapshot, reloadWorkspaces, useWorkspace, WORKSPACE_ROLE_LABELS,
  type TeamViewCache, type WorkspaceRow } from "../store/workspace";

type Confirmation = { kind: "remove"; member: WorkspaceMemberRow } | { kind: "leave" | "delete" }
  | { kind: "revoke"; inviteId: number };
const memberName = (member: WorkspaceMemberRow) => member.username || member.email || "이름 없음";
const accessDenied = (reason: unknown) => reason instanceof ApiError && [401, 403, 404].includes(reason.status);
const date = (value: string) => new Date(value).toLocaleDateString("ko-KR");
function remaining(value: string) {
  const expiry = new Date(value), today = new Date();
  expiry.setHours(0, 0, 0, 0); today.setHours(0, 0, 0, 0);
  const days = Math.round((expiry.getTime() - today.getTime()) / 86_400_000);
  return days <= 0 ? "오늘" : days === 1 ? "내일" : `${days}일 남음`;
}

export function InviteAddress({ path }: { path: string }) {
  const link = `${window.location.origin}${path}`;
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => {
    try { await navigator.clipboard.writeText(link); setCopied(true); }
    catch { setCopied(false); }
  };
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <>
    <div className="invite-copy-row">
      <code className="invite-address">{link}</code>
      <button type="button" className="btn btn-primary" onClick={() => void copy()}>
        <Icon name={copied ? "check" : "copy"} size={16} /><span aria-live="polite">{copied ? "복사됨" : "복사"}</span>
      </button>
    </div>
    {copied === false && <p className="error-text" role="alert">복사하지 못했어요. 링크를 선택해 직접 복사해 주세요.</p>}
  </>;
}

export function MembersPage() {
  const { active, items } = useWorkspace();
  const [selected, setSelected] = useState<number | null>(null);
  const teams = items.filter(item => item.kind === "team");
  const team = teams.find(item => item.id === selected) ?? teams.find(item => item.id === active?.id) ?? teams[0];
  return <AppShell active="members" mainClassName="workspace-list members-page">
    {active ? <TeamSpace key={`${team?.id}:${team?.role}`} team={team} teams={teams}
      onSelect={setSelected} focusSelection={selected === team?.id} /> : <p role="status">워크스페이스를 불러오는 중…</p>}
  </AppShell>;
}

function TeamSpace({ team, teams, onSelect, focusSelection }: {
  team?: WorkspaceRow; teams: WorkspaceRow[]; onSelect: (id: number) => void; focusSelection: boolean;
}) {
  const { userId, viewCache: workspaceCache } = useWorkspace();
  const [viewCache] = useState<TeamViewCache>(() => {
    const cached = team && workspaceCache.teamViews?.[team.id];
    return cached && cached.role === team?.role ? cached : { role: team?.role ?? "editor" };
  });
  const [members, setMembers] = useState<WorkspaceMemberRow[]>(viewCache.members ?? []);
  const [invites, setInvites] = useState<WorkspaceInviteRow[] | undefined>(viewCache.invites);
  const [loading, setLoading] = useState(!viewCache.members);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const [menuUser, setMenuUser] = useState<number | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [blockedResources, setBlockedResources] = useState<WorkspaceNotEmpty | null>(null);
  const [name, setName] = useState("");
  const isOwner = team?.role === "owner";
  const defaultInvite = invites?.find(invite => invite.expires_at === null && invite.role === "editor" && invite.max_uses === null);

  const saveMembers = (rows: WorkspaceMemberRow[]) => {
    viewCache.members = rows;
    setMembers(rows);
  };
  const saveInvites = (update: (rows: WorkspaceInviteRow[]) => WorkspaceInviteRow[]) => {
    // 초대 주소는 권한을 확인한 현재 화면에서만 쓴다.
    viewCache.invites = update(viewCache.invites ?? []).map(({ id, role, expires_at, max_uses, uses, created_by, created_at }) =>
      ({ id, role, expires_at, max_uses, uses, created_by, created_at }));
    setInvites(rows => update(rows ?? []));
  };
  const clearInvites = () => {
    delete viewCache.invites;
    setInvites(undefined);
  };

  useEffect(() => {
    let alive = true;
    // A write may finish while a cached list is refreshing.
    const previousMembers = viewCache.members, previousInvites = viewCache.invites;
    setMembers(previousMembers ?? []);
    if (!isOwner) clearInvites();
    else setInvites(previousInvites);
    setMemberError(null); setError(null); setNotFound(false);
    setMenuUser(null); setConfirmation(null); setBlockedResources(null); setSettingsOpen(false);
    if (!team) return;
    (workspaceCache.teamViews ??= {})[team.id] = viewCache;
    setLoading(!previousMembers);
    void getWorkspaceMembers(team.id).then(({ items }) => {
      if (alive && viewCache.members === previousMembers) saveMembers(items);
    }).catch((reason: unknown) => {
      if (!alive) return;
      if (accessDenied(reason)) {
        alive = false;
        delete viewCache.members;
        clearInvites();
        setMembers([]); setLoading(false);
        if (reason instanceof ApiError && reason.status === 404) setNotFound(true);
      }
      setMemberError("멤버 정보를 불러오지 못했어요 — 잠시 뒤 다시 시도");
    }).finally(() => { if (alive) setLoading(false); });
    if (isOwner) void getWorkspaceInvites(team.id).then((rows) => {
      if (!alive) return;
      if (viewCache.invites === previousInvites) saveInvites(() => rows);
      else if (viewCache.invites) {
        // 조회 중 철회한 링크를 제외하고 남은 행의 주소만 채운다.
        const byId = new Map(rows.map(row => [row.id, row]));
        setInvites(current => current?.map(row => byId.get(row.id) ?? row));
      }
    }).catch((reason: unknown) => {
      if (!alive) return;
      clearInvites();
      setError(workspaceErrorMessage(reason));
    });
    return () => { alive = false; };
  }, [team?.id, isOwner, version, viewCache, workspaceCache]);

  const run = async (operation: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(null); setBlockedResources(null);
    try { await operation(); }
    catch (reason: unknown) {
      setError(workspaceErrorMessage(reason));
      if (accessDenied(reason)) clearInvites();
      if (reason instanceof ApiError && reason.status === 404) {
        delete viewCache.members;
        setNotFound(true);
      }
      if (workspaceErrorCode(reason) === "workspace_not_empty" && reason instanceof ApiError) {
        setBlockedResources(reason.detail as WorkspaceNotEmpty);
      }
    } finally { busyRef.current = false; setBusy(false); }
  };
  const confirm = () => {
    if (!team || !confirmation) return;
    const workspaceId = team.id, action = confirmation;
    void run(async () => {
      if (action.kind === "remove") {
        await removeWorkspaceMember(workspaceId, action.member.user_id);
        saveMembers((viewCache.members ?? []).filter((row) => row.user_id !== action.member.user_id));
        // 서버가 초대 링크를 새 주소로 바꾸므로 이전 주소를 지우고 다시 읽는다.
        clearInvites();
        setVersion(value => value + 1);
      } else if (action.kind === "revoke") {
        try { await revokeWorkspaceInvite(workspaceId, action.inviteId); }
        catch (reason: unknown) { if (!(reason instanceof ApiError && reason.status === 404)) throw reason; }
        if (viewCache.invites) saveInvites(rows => rows.filter(row => row.id !== action.inviteId));
      } else {
        if (action.kind === "leave") await leaveWorkspace(workspaceId);
        else await deleteWorkspace(workspaceId);
        setConfirmation(null);
        const leavingCurrent = getWorkspaceSnapshot().active?.id === workspaceId;
        await reloadWorkspaces();
        if (leavingCurrent && window.location.pathname === "/members") navigateWithinApp("/members", true);
      }
      setConfirmation(null);
    });
  };
  const openConfirmation = (value: Confirmation) => {
    setSettingsOpen(false); setMenuUser(null); setError(null); setBlockedResources(null); setConfirmation(value);
  };

  return <>
    <header className="page-head">
      <div>
        <p className="kicker" aria-hidden="true">Team space</p>
        <h1>팀 스페이스</h1>
        <p className="page-head-sub">
          {teams.length > 1 ? <span className="seg members-teams" role="group" aria-label="소속 팀">
            {teams.map(item => <button key={item.id} type="button" className="seg-opt" title={item.name}
              aria-pressed={item.id === team?.id} autoFocus={focusSelection && item.id === team?.id}
              disabled={busy} onClick={() => onSelect(item.id)}>{item.name}</button>)}
          </span> : team?.name ?? "소속 팀 0개"}
          {team && !notFound && <span>{teams.length === 1 && " · "}멤버 <b>{loading || memberError ? "—" : members.length.toLocaleString()}</b>명</span>}
        </p>
      </div>
      <div className="page-head-actions">
        {team && !notFound && isOwner && <button type="button" className="btn btn-secondary"
          disabled={busy} onClick={() => {
            setName(team.name); setMenuUser(null); setError(null); setSettingsOpen(true);
          }}><Icon name="tune" size={17} />팀 설정</button>}
        <button type="button" className="btn btn-secondary" onClick={() => setNewTeamOpen(true)}><Icon name="plus" size={18} />새 팀</button>
      </div>
    </header>
    {!team ? <div className="card members-empty-state">
      <Icon name="users" size={24} />
      <strong>아직 소속된 팀이 없어요</strong>
      <span>새 팀을 만들거나 초대 링크로 참여하세요.</span>
    </div> : notFound ? <div className="card members-empty-state" role="alert">
      <strong>페이지를 찾을 수 없습니다</strong><span>접근할 수 없는 워크스페이스입니다.</span>
    </div> : <>
      {error && !confirmation && !settingsOpen ? <p className="banner-danger members-banner" role="alert">{error}</p> : null}
      <section className="card members-card" aria-label="멤버 목록">
        {isOwner ? <section className="members-invites" aria-label="초대 링크">
          {invites?.length ? invites.map(invite => <div className="members-card-head" key={invite.id}>
            <div className="invite-label">
              <h2>초대 링크</h2>
              <span>{WORKSPACE_ROLE_LABELS[invite.role]} · {invite.expires_at ? `${date(invite.expires_at)} 만료 (${remaining(invite.expires_at)})` : "만료 없음"}
                {invite.max_uses !== null && ` · ${invite.uses}/${invite.max_uses}회`}</span>
            </div>
            {invite.accept_url ? <InviteAddress path={invite.accept_url} />
              : <span className="invite-empty">{invite.accept_url === null ? "주소를 불러올 수 없어요" : "주소를 불러오는 중…"}</span>}
            {invite !== defaultInvite && <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
              onClick={() => openConfirmation({ kind: "revoke", inviteId: invite.id })}>철회</button>}
          </div>) : <div className="members-card-head">
            <h2>초대 링크{invites && <span className="invite-empty"> 꺼짐</span>}</h2>
          </div>}
        </section> : <header className="members-card-head"><h2>멤버 목록</h2></header>}
        {loading ? <p className="members-status" role="status">멤버를 불러오는 중…</p> : memberError ? <div className="empty" role="alert">
          <p>{memberError}</p><button type="button" className="btn btn-secondary" onClick={() => setVersion((value) => value + 1)}>다시 시도</button>
        </div> : <div className="members-table-wrap"><table className="table members-table"><thead><tr>
          <th>멤버</th><th>역할</th><th>참여일</th><th><span className="sr-only">멤버 관리</span></th>
        </tr></thead><tbody>{members.map((member) => <tr key={member.user_id}>
          <td><div className="member-identity"><span className={`member-avatar${member.user_id === userId ? " is-me" : ""}`} aria-hidden="true">{memberName(member).slice(0, 1).toUpperCase()}</span>
            <span className="member-name" title={member.email ?? memberName(member)}><span className="member-name-line"><strong>{memberName(member)}</strong>
              {member.user_id === userId ? <span className="tag tag-accent">나</span> : null}</span>
              {member.email && member.username && member.email.toLowerCase() !== member.username.trim().toLowerCase() &&
                <span className="member-email">{member.email}</span>}</span></div></td>
          <td><span className={`member-role${member.role === "owner" ? " is-owner" : ""}`}>{WORKSPACE_ROLE_LABELS[member.role]}</span></td>
          <td className="member-joined">{date(member.joined_at)}</td>
          <td className="member-actions">{member.user_id === userId && member.role !== "owner" ? <button type="button" className="btn btn-secondary btn-sm"
            disabled={busy} onClick={() => openConfirmation({ kind: "leave" })}>탈퇴</button>
            : isOwner && member.role !== "owner" && member.user_id !== userId ? <>
              <button type="button" className="btn btn-ghost btn-sm icon-button" aria-label={`${memberName(member)} 메뉴`}
                aria-expanded={menuUser === member.user_id} aria-haspopup="menu" disabled={busy}
                onClick={() => setMenuUser((current) => current === member.user_id ? null : member.user_id)}><Icon name="more" size={19} /></button>
              {menuUser === member.user_id ? <div className="member-menu" role="menu">
                <button type="button" role="menuitem" className="btn btn-ghost btn-sm" onClick={() => openConfirmation({ kind: "remove", member })}>내보내기</button>
              </div> : null}
            </> : null}</td>
        </tr>)}</tbody></table></div>}
      </section>
      {settingsOpen && isOwner && <WorkspaceDialog title="팀 설정" busy={busy} onClose={() => setSettingsOpen(false)}>
        <form className="management-row" onSubmit={(event) => {
          event.preventDefault();
          if (!name.trim() || name.trim() === team.name || name.trim().length > 255) return;
          void run(async () => { await renameWorkspace(team.id, name.trim()); await reloadWorkspaces(); setSettingsOpen(false); });
        }}>
          <label htmlFor="workspace-team-name">팀 이름</label>
          <input className="input" id="workspace-team-name" value={name} maxLength={255} disabled={busy} onChange={(event) => setName(event.target.value)} />
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !name.trim() || name.trim() === team.name}>저장</button>
        </form>
        {invites && <div className="management-row">
          <span>기본 초대 링크</span>
          <span className="card-meta">{defaultInvite ? "사용 중" : "꺼짐"}</span>
          {defaultInvite ? <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
            onClick={() => openConfirmation({ kind: "revoke", inviteId: defaultInvite.id })}>끄기</button>
            : <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void run(async () => {
              await enableDefaultInvite(team.id);
              setVersion(value => value + 1);
            })}>켜기</button>}
        </div>}
        {error && <p className="banner-danger" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-danger" disabled={busy}
            onClick={() => openConfirmation({ kind: "delete" })}><Icon name="trash" size={16} />팀 삭제</button>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setSettingsOpen(false)}>닫기</button>
        </div>
      </WorkspaceDialog>}
    </>}
    {newTeamOpen ? <NewWorkspaceDialog onCreated={onSelect} onClose={() => setNewTeamOpen(false)} /> : null}
    {confirmation && !notFound ? <WorkspaceDialog title={{
      remove: "멤버 내보내기", revoke: "초대 링크 끄기", leave: "팀 탈퇴", delete: "팀 삭제",
    }[confirmation.kind]}
      busy={busy} onClose={() => setConfirmation(null)}>
      <p>{confirmation.kind === "remove" ? `${memberName(confirmation.member)} 님을 내보낼까요? 작업 중이던 이미지는 다시 미배정이 돼요.${invites?.length ? " 지금 초대 링크로는 더 이상 들어올 수 없어요." : ""}`
        : confirmation.kind === "revoke" ? "이 주소로는 더 이상 팀에 참여할 수 없어요. 초대 링크를 끌까요?"
          : confirmation.kind === "leave" ? "이 팀에서 탈퇴할까요? 다시 들어오려면 초대 링크가 필요해요." : `${team?.name ?? "팀"}을 삭제할까요? 이 작업은 되돌릴 수 없어요.`}</p>
      {error ? <p className="banner-danger" role="alert">{error}</p> : null}
      {blockedResources ? <ul>
        {blockedResources.projects?.map((project) => <li key={`project-${project.id}`}>{project.name}</li>)}
        {blockedResources.runs?.map((run) => <li key={`run-${run.id}`}>학습 #{run.id} · {run.dataset_name ?? "이름 없음"}</li>)}
      </ul> : null}
      <div className="dialog-actions"><button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setConfirmation(null)}>취소</button>
        <button type="button" className="btn btn-danger" disabled={busy} onClick={confirm}>{busy ? "처리 중…" : "확인"}</button></div>
    </WorkspaceDialog> : null}
  </>;
}
