import { useWorkspace } from "../store/workspace";
import { Fragment, useEffect, useRef, useState } from "react";

import { ApiError, invalidateStorageQuotaCache } from "../api/client";
import {
  deleteRun,
  deleteRunArtifacts,
  getRuns,
  type RunGroup,
  type RunState,
  type RunSummary,
} from "../api/training";
import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { appHref, followAppLink } from "../navigation";

const PAGE_SIZE = 50;
const ACTIVE_STATES = new Set<RunState>(["queued", "running", "canceling"]);

function RunStateTag({ state }: { state: RunState }) {
  if (state === "failed") return <span className="tag tag-danger"><span className="dot" />실패</span>;
  if (state === "canceled") return <span className="tag tag-neutral">취소됨</span>;
  if (state === "done") return <span className="tag tag-ok"><span className="dot" />완료</span>;
  if (state === "canceling") return <span className="tag tag-warn"><span className="dot" />취소 중</span>;
  return <span className="tag tag-accent"><span className="dot dot-pulse" />{state === "queued" ? "대기" : "실행 중"}</span>;
}

function duration(run: RunSummary) {
  if (!run.started_at) return "—";
  const end = run.finished_at ? new Date(run.finished_at).getTime() : Date.now();
  const minutes = Math.max(0, Math.round((end - new Date(run.started_at).getTime()) / 60000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

interface DeleteRunsDialogProps {
  runs: RunSummary[];
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

function DeleteRunsDialog({
  runs,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteRunsDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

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
        aria-labelledby="delete-runs-title"
        aria-describedby="delete-runs-warning"
      >
        <button
          className="btn btn-ghost btn-sm dialog-close"
          type="button"
          aria-label="닫기"
          disabled={busy}
          onClick={onClose}
        ><Icon name="x" size={16} /></button>
        <h2 className="dialog-title" id="delete-runs-title">run 삭제</h2>
        <div className="project-delete-warning" id="delete-runs-warning">
          <Icon name="warning" size={18} />
          <div>
            <strong>이 작업은 되돌릴 수 없습니다.</strong>
            <p>선택한 run 기록과 산출물이 모두 삭제됩니다.</p>
          </div>
        </div>
        <p className="project-delete-copy">
          원본 데이터셋은 유지됩니다. 삭제 후 학습 설정, 지표, 로그와 모델 파일은 다시 확인할 수 없습니다.
        </p>
        <div className="project-delete-list" aria-label="삭제 대상 run">
          <strong>삭제 대상 run {runs.length}개</strong>
          <ul>
            {runs.map((run) => (
              <li key={run.id}>run {run.id} · {run.dataset_name}</li>
            ))}
          </ul>
        </div>
        {error ? <div className="error-text project-dialog-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button className="btn btn-secondary" type="button" disabled={busy} ref={cancelRef} onClick={onClose}>취소</button>
          <button className="btn btn-danger" type="button" disabled={busy} onClick={onConfirm}>
            {busy ? "삭제 중…" : "run 삭제"}
          </button>
        </div>
      </section>
    </div>
  );
}

export function RunsPage() {
  const { active } = useWorkspace();
  const canManage = active?.role === "admin" || active?.role === "owner";
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [chip, setChip] = useState<RunGroup>("running");
  const [page, setPage] = useState(0);
  const [counts, setCounts] = useState({ running: 0, ended: 0 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const listRequest = useRef<AbortController | null>(null);
  const mutating = useRef(false);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<RunSummary[] | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const previousCounts = useRef<typeof counts | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    listRequest.current = controller;
    const { signal } = controller;
    let timer: number | undefined;
    let delay = 2500;
    const scheduleRefresh = () => {
      timer = window.setTimeout(() => void refresh(), delay);
    };
    const refresh = async () => {
      if (signal.aborted) return;
      try {
        const response = await getRuns(chip, page * PAGE_SIZE, PAGE_SIZE, signal);
        if (signal.aborted) return;
        const running = chip === "running" ? response.total : response.other_total;
        const ended = chip === "ended" ? response.total : response.other_total;
        const previous = previousCounts.current;
        if (previous && (running < previous.running || ended > previous.ended)) invalidateStorageQuotaCache();
        previousCounts.current = { running, ended };
        setCounts({ running, ended });
        setLoadError(null);
        const lastPage = Math.max(0, Math.ceil(response.total / PAGE_SIZE) - 1);
        if (page > lastPage) {
          setRuns([]);
          setSelected(new Set());
          setExpandedId(null);
          setPage(lastPage);
          return;
        }
        setRuns(response.items);
        const ids = new Set(response.items.map(run => run.id));
        setSelected(current => new Set([...current].filter(id => ids.has(id))));
        delay = chip === "running" ? 2500 : 10000;
        if (running > 0 || (chip === "running" && response.items.length > 0)) scheduleRefresh();
      } catch (reason: unknown) {
        if (signal.aborted) return;
        setLoadError(reason instanceof Error ? reason.message : "run 목록을 불러오지 못했습니다.");
        if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500
          && reason.status !== 408 && reason.status !== 429) return;
        scheduleRefresh();
        delay = Math.min(delay * 2, 30000);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [chip, page, revision]);

  const showPage = (group: RunGroup, index: number) => {
    if (mutating.current || (group === chip && index === page)) return;
    listRequest.current?.abort();
    setChip(group);
    setPage(index);
    setExpandedId(null);
    setSelected(new Set());
    setRuns([]);
    setLoading(true);
    setLoadError(null);
  };

  const finishMutation = (completedIds: Set<number>, remove: boolean) => {
    mutating.current = false;
    if (completedIds.size > 0) invalidateStorageQuotaCache();
    if (!mountedRef.current) return;
    const cleanedAt = new Date().toISOString();
    setRuns(current => remove
      ? current.filter(run => !completedIds.has(run.id))
      : current.map(run => completedIds.has(run.id) ? { ...run, artifacts_deleted_at: cleanedAt } : run));
    if (remove) setCounts(current => ({ ...current, ended: Math.max(0, current.ended - completedIds.size) }));
    setSelected(current => {
      const next = new Set(current);
      for (const id of completedIds) next.delete(id);
      return next;
    });
    setRevision(value => value + 1);
  };

  const toggleSelected = (id: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const selectedRuns = runs.filter((run) => selected.has(run.id));
  const hasActiveSelection = selectedRuns.some((run) => ACTIVE_STATES.has(run.state));
  const cleanable = selectedRuns.filter((run) => !ACTIVE_STATES.has(run.state) && run.artifacts_deleted_at === null);

  const cleanupSelected = async () => {
    if (!canManage || mutating.current) return;
    if (cleanable.length === 0 || cleaning || deleting) return;
    const targets = [...cleanable];
    const completedIds = new Set<number>();
    let cleanedCount = 0;
    mutating.current = true;
    listRequest.current?.abort();
    setCleaning(true);
    setError(null);
    setNotice(null);
    try {
      for (const run of targets) {
        if (!mountedRef.current) break;
        await deleteRunArtifacts(run.id);
        completedIds.add(run.id);
        cleanedCount += 1;
      }
      if (mountedRef.current) {
        setNotice(`${cleanedCount}개 run의 산출물을 정리했습니다.`);
      }
    } catch (reason: unknown) {
      const message = reason instanceof Error
        ? reason.message
        : "산출물을 정리하지 못했습니다.";
      if (mountedRef.current) {
        setError(cleanedCount > 0
          ? `${cleanedCount}개 run의 산출물은 정리했지만 나머지는 처리하지 못했습니다. ${message}`
          : message);
      }
    } finally {
      finishMutation(completedIds, false);
      if (mountedRef.current) setCleaning(false);
    }
  };

  const deleteSelectedRuns = async () => {
    if (!canManage || mutating.current) return;
    if (deleteTargets === null || deleteTargets.length === 0 || deleting) return;
    const targets = [...deleteTargets];
    const completedIds = new Set<number>();
    let deletedCount = 0;
    mutating.current = true;
    listRequest.current?.abort();
    setDeleting(true);
    setDeleteError(null);
    setError(null);
    setNotice(null);
    try {
      for (const run of targets) {
        if (!mountedRef.current) break;
        await deleteRun(run.id);
        completedIds.add(run.id);
        deletedCount += 1;
      }
      if (mountedRef.current) {
        setNotice(`${deletedCount}개 run을 삭제했습니다.`);
      }
    } catch (reason: unknown) {
      const message = reason instanceof Error
        ? reason.message
        : "run을 삭제하지 못했습니다.";
      if (mountedRef.current) {
        setDeleteError(deletedCount > 0
          ? `${deletedCount}개 run은 삭제했지만 나머지는 처리하지 못했습니다. ${message}`
          : message);
      }
    } finally {
      finishMutation(completedIds, true);
      if (mountedRef.current) setDeleting(false);
      const remaining = targets.filter((run) => !completedIds.has(run.id));
      if (mountedRef.current) setDeleteTargets(remaining.length > 0 ? remaining : null);
    }
  };

  return (
    <AppShell active="runs" breadcrumb="AI 학습">
      <div className="page-heading-row runs-heading">
        <div>
          <h1>AI 학습</h1>
          <div className="run-filter-chips">
            <button className="chip" type="button" aria-pressed={chip === "running"} disabled={cleaning || deleting} onClick={() => showPage("running", 0)}>실행중 <b>{counts.running}</b></button>
            <button className="chip" type="button" aria-pressed={chip === "ended"} disabled={cleaning || deleting} onClick={() => showPage("ended", 0)}>종료 <b>{counts.ended}</b></button>
          </div>
        </div>
        {canManage ? <div className="run-detail-actions">
          <button className="btn btn-danger btn-sm" type="button" disabled={cleanable.length === 0 || cleaning || deleting} onClick={() => void cleanupSelected()}><Icon name="trash" size={14} />{cleaning ? "정리 중…" : "선택한 산출물 정리"}</button>
          <button
            className="btn btn-danger btn-sm"
            type="button"
            disabled={selectedRuns.length === 0 || hasActiveSelection || cleaning || deleting}
            title={hasActiveSelection ? "대기 중이거나 실행 중인 run은 삭제할 수 없습니다." : undefined}
            onClick={() => {
              setDeleteError(null);
              setDeleteTargets([...selectedRuns]);
            }}
          ><Icon name="trash" size={14} />선택한 run 삭제</button>
        </div> : null}
      </div>
      {loadError ? <div className="training-error" role="alert">{loadError}
        <button className="btn btn-ghost btn-sm" type="button" disabled={cleaning || deleting}
          onClick={() => setRevision(value => value + 1)}>다시 시도</button>
      </div> : null}
      {error ? <p className="training-error" role="alert">{error}</p> : null}
      {notice ? <div className="run-notice" role="status">{notice}</div> : null}

      <section className="card runs-card">
        <table className="table runs-table">
          <thead><tr><th><span className="sr-only">선택</span></th><th>run</th><th>데이터셋</th><th>preset</th><th>진행</th><th className="num">소요</th></tr></thead>
          <tbody>
            {runs.map((run) => {
              const expanded = expandedId === run.id;
              const progress = run.epochs > 0 ? Math.min(100, Math.round(run.epoch / run.epochs * 100)) : 0;
              return <Fragment key={run.id}>
                <tr className={ACTIVE_STATES.has(run.state) ? "run-main-row" : undefined}>
                  <td>{canManage ? <button className={`checkbox${selected.has(run.id) ? " is-on" : ""}`} role="checkbox" aria-checked={selected.has(run.id)} type="button" disabled={cleaning || deleting} aria-label={`run ${run.id} 선택`} onClick={() => toggleSelected(run.id)}>{selected.has(run.id) ? <Icon name="check" size={10} /> : null}</button> : null}</td>
                  <td><button className="run-expand" type="button" aria-label={expanded ? "run 접기" : "run 펼치기"} aria-expanded={expanded} onClick={() => setExpandedId(expanded ? null : run.id)}><Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} /></button>{ACTIVE_STATES.has(run.state) ? <span className="running-dot" /> : null}<a className="mono run-link" onClick={followAppLink} href={appHref(`/runs/${run.id}`)}>run {run.id}</a></td>
                  <td>{run.dataset_name}</td><td className="mono">{run.weights.replace(".pt", "")}</td>
                  <td>{ACTIVE_STATES.has(run.state) ? <span className="run-progress"><span className="bar"><i style={{ width: `${progress}%` }} /></span><span className="mono">{run.epoch} / {run.epochs}</span></span> : <span className="run-state-tags"><RunStateTag state={run.state} />{run.artifacts_deleted_at !== null ? <span className="tag tag-neutral">산출물 정리됨</span> : null}</span>}</td>
                  <td className="num">{duration(run)}</td>
                </tr>
                {expanded ? <tr className="subrow"><td /><td colSpan={5}><span className="run-dataset-indent">{run.dataset_name} <span>— dataset {run.dataset_id ?? "삭제됨"} · {run.weights} · {run.state}</span></span></td></tr> : null}
              </Fragment>;
            })}
            {loading ? <tr><td colSpan={6} role="status">학습 기록을 불러오는 중…</td></tr> : !loadError && runs.length === 0 ? <tr><td colSpan={6}>표시할 run이 없습니다.</td></tr> : null}
          </tbody>
        </table>
        <div className="table-footer"><span className="mono">총 {counts[chip].toLocaleString()}개</span>
          {counts[chip] > PAGE_SIZE ? <div className="pagi">
            <button className="btn btn-ghost btn-sm" type="button" disabled={page === 0 || cleaning || deleting}
              onClick={() => showPage(chip, page - 1)}>이전</button>
            <span className="mono">{page + 1} / {Math.ceil(counts[chip] / PAGE_SIZE)}</span>
            <button className="btn btn-ghost btn-sm" type="button" disabled={(page + 1) * PAGE_SIZE >= counts[chip] || cleaning || deleting}
              onClick={() => showPage(chip, page + 1)}>다음</button>
          </div> : null}
        </div>
      </section>
      {canManage && deleteTargets ? (
        <DeleteRunsDialog
          runs={deleteTargets}
          busy={deleting}
          error={deleteError}
          onClose={() => {
            if (!deleting) {
              setDeleteTargets(null);
              setDeleteError(null);
            }
          }}
          onConfirm={() => void deleteSelectedRuns()}
        />
      ) : null}
    </AppShell>
  );
}
