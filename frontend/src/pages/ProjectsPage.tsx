import { useWorkspace } from "../store/workspace";
import { DatasetProgressBar, DatasetProgressCell, DatasetProgressPanel } from "../components/DatasetProgressPanel";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ApiError,
  createProject,
  deleteDataset,
  deleteProject,
  getActiveProjectJobs,
  getProjects,
  getProjectClassImageCounts,
  imageResourceUrl,
  invalidateStorageQuotaCache,
  mergeProjects,
  renameDataset,
  renameProject,
  type ProjectDeleteConfirmation,
  type ProjectDatasetRow,
  type ProjectMergeInput,
  type ProjectRow,
} from "../api/client";
import { AppShell } from "../components/AppShell";
import type { AutoLabelJob } from "../api/autoLabel";
import { autoLabelState, useAutoLabels } from "../hooks/useAutoLabels";
import { AuthenticatedImage } from "../components/AuthenticatedImage";
import { useDialog } from "../hooks/useDialog";
import { Icon } from "../components/Icon";
import { ClassColorPicker } from "../components/ClassColorPicker";
import { EditProjectClassesDialog } from "../components/EditProjectClassesDialog";
import { NewProjectDialog } from "../components/NewProjectDialog";
import { SelectMenu } from "../components/SelectMenu";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import {
  getProjectSelectionRows,
  toggleDatasetSelection,
  withoutDeletedDataset,
} from "../utils/datasetSelectionSummary";
import {
  getProjectLabelState,
  getProjectProgress,
  getProjectSummary,
  matchesProjectStatus,
  type ProjectStatus,
} from "../utils/projectSummary";
import { groupProjectClasses, type ProjectMergeDraftClass } from "../utils/groupProjectClasses";
import { sortProjects, type ProjectSortOrder } from "../utils/projectSort";
import { formatBytes } from "../utils/formatBytes";

const projectDate = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "2-digit", day: "2-digit",
});

function dateLabel(value: string) {
  return projectDate.format(new Date(value));
}

// 목록 구분 — 프로젝트 안 이미지의 라벨링 상태로 나눈다 (규칙 = utils/projectSummary).
// 줄 오른쪽의 상태 글자도 같은 이름을 쓴다.
const STATUS_LABELS: Record<ProjectStatus, string> = {
  total: "전체",
  needsLabeling: "라벨링 필요",
  working: "작업 중",
  done: "라벨 완료",
};
const STATUS_ORDER = Object.keys(STATUS_LABELS) as ProjectStatus[];

function deleteConfirmationFrom(error: unknown): ProjectDeleteConfirmation | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const detail = error.detail;
  if (!detail || typeof detail !== "object") return null;

  const candidate = detail as Partial<ProjectDeleteConfirmation>;
  if (
    candidate.code !== "project-delete-confirmation-required"
    || candidate.requires_confirmation !== true
    || typeof candidate.warning !== "string"
    || !Array.isArray(candidate.datasets)
    || !candidate.datasets.every((dataset) => (
      dataset
      && typeof dataset === "object"
      && typeof dataset.id === "number"
      && typeof dataset.name === "string"
    ))
  ) {
    return null;
  }
  return candidate as ProjectDeleteConfirmation;
}

interface DeleteDialogState extends ProjectDeleteConfirmation {
  project: ProjectRow;
}

type ProjectClassMergePolicy = "same_name" | "separate";

function uniqueProjectMergeClassName(base: string, usedNames: Set<string>) {
  const normalizedBase = base.slice(0, 255);
  if (!usedNames.has(normalizedBase)) {
    usedNames.add(normalizedBase);
    return normalizedBase;
  }
  let suffix = 2;
  while (suffix < 10_000) {
    const ending = ` (${suffix})`;
    const candidate = `${normalizedBase.slice(0, 255 - ending.length)}${ending}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    suffix += 1;
  }
  return `${normalizedBase.slice(0, 220)}-${crypto.randomUUID()}`.slice(0, 255);
}

function buildProjectMergeClasses(
  projects: ProjectRow[],
  policy: ProjectClassMergePolicy,
): ProjectMergeDraftClass[] {
  if (policy === "same_name") return groupProjectClasses(projects);

  const usedNames = new Set<string>();
  return projects.flatMap((project) => project.classes.map((projectClass) => ({
    key: `${project.id}:${projectClass.class_id}`,
    name: uniqueProjectMergeClassName(
      `${projectClass.name} · ${project.name}`,
      usedNames,
    ),
    color: projectClass.color,
    sources: [{
      project_id: project.id,
      project_name: project.name,
      class_id: projectClass.class_id,
      class_name: projectClass.name,
    }],
  })));
}

export function ProjectsPage({ initialDialogOpen = false }: { initialDialogOpen?: boolean }) {
  const { active } = useWorkspace();
  const canManage = active?.role === "admin" || active?.role === "owner";
  const { jobs: autoLabels, error: autoLabelError, refresh: refreshAutoLabels } = useAutoLabels(canManage);
  const autoLabelsByDataset = useMemo(() => new Map(autoLabels?.map(job => [job.dataset_id, job])), [autoLabels]);
  const canUpload = canManage || active?.role === "editor";
  const [progressDataset, setProgressDataset] = useState<{id: number; name: string} | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [search, setSearch] = useState("");
  const [filterOn, setFilterOn] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ProjectStatus>("total");
  const [sortOrder, setSortOrder] = useState<ProjectSortOrder>("recent");
  const [dialogOpen, setDialogOpen] = useState(initialDialogOpen);
  const [createdProject, setCreatedProject] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [projectMergeTarget, setProjectMergeTarget] = useState<ProjectRow[] | null>(null);
  const [projectMergeBusy, setProjectMergeBusy] = useState(false);
  const [projectMergeError, setProjectMergeError] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<ProjectRow | null>(null);
  const [classEditTarget, setClassEditTarget] = useState<ProjectRow | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<DeleteDialogState | null>(null);
  const [projectMutationError, setProjectMutationError] = useState<string | null>(null);
  const [mutatingProjectId, setMutatingProjectId] = useState<number | null>(null);
  const [deleteDatasetTarget, setDeleteDatasetTarget] = useState<ProjectDatasetRow | null>(null);
  const [renameDatasetTarget, setRenameDatasetTarget] = useState<ProjectDatasetRow | null>(null);
  const [renamingDatasetId, setRenamingDatasetId] = useState<number | null>(null);
  const [datasetMutationError, setDatasetMutationError] = useState<string | null>(null);
  const [deletingDatasetId, setDeletingDatasetId] = useState<number | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const resultsShown = useRef(false);
  useEffect(() => {
    if (resultsShown.current || !canManage || !projects.length) return;
    resultsShown.current = true;
    const query = new URLSearchParams(window.location.search);
    const passId = Number(query.get("auto_label_pass"));
    const failId = Number(query.get("auto_label_fail"));
    if (!passId || !failId || passId === failId) return;
    for (const project of projects) {
      const pass = project.datasets.find(row => row.id === passId && row.name.endsWith("_pass"));
      const fail = project.datasets.find(row => row.id === failId && row.name.endsWith("_fail"));
      if (pass && fail) {
        setExpanded(new Set([project.id]));
        setCreatedProject(`${pass.name} · ${fail.name}`);
        navigateWithinApp(appHref("/projects"), true);
        break;
      }
    }
  }, [canManage, projects]);
  const reloadProjects = useCallback(() => {
    listRequest.current?.abort();
    setLoadAttempt((current) => current + 1);
  }, []);

  // A snapshot requested before a successful write can undo the local change.
  const changeProjects = useCallback((change: (rows: ProjectRow[]) => ProjectRow[]) => {
    if (listRequest.current) reloadProjects();
    setProjects(change);
  }, [reloadProjects]);

  useEffect(() => {
    let timer: number | undefined;
    let delay = 2000;
    let pollDelay = 0;
    let lastSnapshot = 0;
    const activeJobs = new Map<number, string>();
    const controller = new AbortController();
    const { signal } = controller;
    const scheduleRefresh = () => {
      timer = window.setTimeout(() => void refresh(), delay);
    };
    const refresh = async () => {
      if (signal.aborted) return;
      listRequest.current = controller;
      try {
        if (activeJobs.size) {
          const states = await getActiveProjectJobs(signal);
          if (signal.aborted) return;
          let changed = false;
          let finished = false;
          for (const [id, state] of activeJobs) {
            if (states[id] !== state) changed = true;
            if (!states[id]) finished = true;
          }
          if (!changed && Date.now() - lastSnapshot < 30_000) {
            delay = pollDelay;
            setLoadError(null);
            scheduleRefresh();
            return;
          }
          if (finished) invalidateStorageQuotaCache();
          activeJobs.clear();
        }
        const response = await getProjects(signal);
        if (signal.aborted) return;
        lastSnapshot = Date.now();
        setProjects(response.items);
        const liveProjectIds = new Set(response.items.map((project) => project.id));
        const liveDatasetIds = new Set<number>();
        pollDelay = 0;
        const track = (row: Pick<ProjectDatasetRow, "id" | "active_job" | "status">) => {
          if (row.status === "ready") liveDatasetIds.add(row.id);
          if (!row.active_job) return;
          activeJobs.set(row.active_job.job_id, row.active_job.state);
          const interval = row.active_job.state === "awaiting_class_resolution" ? 30000 : 2000;
          pollDelay = Math.min(pollDelay || interval, interval);
        };
        for (const project of response.items) {
          for (const dataset of project.datasets) {
            track(dataset);
            dataset.source_datasets.forEach(track);
          }
        }
        setExpanded((current) => new Set([...current].filter((id) => liveProjectIds.has(id))));
        setSelected((current) => new Set([...current].filter((datasetId) => liveDatasetIds.has(datasetId))));
        setLoadError(null);
        delay = pollDelay || 2000;
        if (pollDelay) scheduleRefresh();
      } catch (reason: unknown) {
        if (signal.aborted) return;
        setLoadError(reason instanceof Error ? reason.message : "프로젝트 목록을 불러오지 못했습니다.");
        if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500
          && reason.status !== 408 && reason.status !== 429) return;
        scheduleRefresh();
        delay = Math.min(delay * 2, 30000);
      } finally {
        if (listRequest.current === controller) listRequest.current = null;
        if (!signal.aborted) setLoading(false);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      if (listRequest.current === controller) listRequest.current = null;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [loadAttempt]);

  useEffect(() => {
    if (!createdProject) return;
    const timer = window.setTimeout(() => setCreatedProject(null), 4000);
    return () => window.clearTimeout(timer);
  }, [createdProject]);

  const retryProjectLoad = () => {
    setLoadError(null);
    setLoading(projects.length === 0);
    reloadProjects();
  };

  const visibleProjects = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const filtered = projects.filter((project) => {
      const matchesName = needle.length === 0
        || project.name.toLowerCase().includes(needle)
        || project.datasets.some((dataset) => dataset.name.toLowerCase().includes(needle));
      if (!matchesName || !matchesProjectStatus(project, statusFilter)) return false;
      return !filterOn || project.datasets.some((dataset) => dataset.status === "ready");
    });
    return sortProjects(filtered, sortOrder);
  }, [filterOn, projects, search, sortOrder, statusFilter]);

  const { datasetCount, totalImages, totalAnnotations, remainingImages, summary } = useMemo(() => ({
    datasetCount: projects.reduce((sum, project) => sum + project.datasets.length, 0),
    totalImages: projects.reduce((sum, project) => sum + project.image_count, 0),
    totalAnnotations: projects.reduce((sum, project) => sum + project.annotation_count, 0),
    remainingImages: projects.reduce((sum, project) => {
      const { total, labeled } = getProjectProgress(project);
      return sum + total - labeled;
    }, 0),
    summary: getProjectSummary(projects),
  }), [projects]);

  const selectedByProject = useMemo(() => new Map(projects.map(project => [
    project.id,
    selected.size ? getProjectSelectionRows(project.datasets).filter(
      row => selected.has(row.id) && row.status === "ready",
    ) : [],
  ])), [projects, selected]);
  const selectedTypes = new Set(projects.filter(project => selectedByProject.get(project.id)?.length)
    .map(project => project.label_type));
  const trainingIds = [...selected];
  // 선택 바에 적는 이름 — 접힌 프로젝트에서 고른 것도 여기에 보인다.
  const selectedNames = projects.flatMap((project) => (
    selectedByProject.get(project.id) ?? []).map((dataset) => dataset.name));
  const selectedNamesLabel = selectedNames.slice(0, 3).join(" · ")
    + (selectedNames.length > 3 ? ` 외 ${selectedNames.length - 3}개` : "");
  const trainingDisabledReason = !trainingIds.length ? "새 작업에 쓸 데이터셋을 선택하세요"
    : trainingIds.length > MAX_SELECTED_DATASETS ? `데이터셋은 최대 ${MAX_SELECTED_DATASETS}개까지 함께 학습할 수 있습니다`
    : selectedTypes.size > 1 ? "박스와 다각형 데이터셋은 함께 학습할 수 없습니다"
    : null;
  const autoLabelDisabledReason = !trainingIds.length ? "오토 라벨링할 데이터셋을 선택하세요"
    : trainingIds.length > MAX_SELECTED_DATASETS ? `최대 ${MAX_SELECTED_DATASETS}개까지 선택할 수 있습니다.`
    : selectedTypes.has("polygon") ? "오토 라벨링은 박스 데이터셋만 지원합니다."
    : trainingIds.some(id => autoLabelsByDataset.has(id)) ? "진행 중인 오토 라벨링이 있습니다."
    : null;

  const updateSelected = (id: number, mutuallyExclusiveIds: readonly number[] = []) => {
    setSelected((current) => toggleDatasetSelection(current, id, mutuallyExclusiveIds));
  };

  const toggleProject = (projectId: number) => {
    // 여러 프로젝트를 함께 펼쳐 서로 다른 프로젝트의 데이터셋을 동시에 고를 수 있다.
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const allVisibleExpanded = visibleProjects.length > 0
    && visibleProjects.every((project) => expanded.has(project.id));

  // 통합은 프로젝트 메뉴에서 연다 — 연 프로젝트가 맨 앞, 나머지는 창에서 고를 후보다.
  const openProjectMergeDialog = (project: ProjectRow) => {
    setProjectMergeError(null);
    setProjectMergeTarget([project, ...projects.filter((candidate) => candidate.id !== project.id)]);
  };

  const submitProjectMerge = async (input: ProjectMergeInput) => {
    if (!projectMergeTarget || projectMergeBusy) return;
    setProjectMergeBusy(true);
    setProjectMergeError(null);
    try {
      const merged = await mergeProjects(input);
      const sourceIds = new Set(input.projects.map((project) => project.project_id));
      changeProjects((current) => [
        merged,
        ...current.filter((project) => project.id !== merged.id && !sourceIds.has(project.id)),
      ]);
      setSelected(new Set());
      setExpanded(new Set([merged.id]));
      setStatusFilter("total");
      setCreatedProject(merged.name);
      setProjectMergeTarget(null);
    } catch (reason: unknown) {
      setProjectMergeError(
        reason instanceof Error ? reason.message : "프로젝트를 통합하지 못했습니다.",
      );
    } finally {
      setProjectMergeBusy(false);
    }
  };

  const removeProjectFromView = (project: ProjectRow) => {
    const datasetIds = new Set(
      getProjectSelectionRows(project.datasets).map((dataset) => dataset.id),
    );
    changeProjects((current) => current.filter((candidate) => candidate.id !== project.id));
    setExpanded((current) => {
      const next = new Set(current);
      next.delete(project.id);
      return next;
    });
    setSelected((current) => new Set(
      [...current].filter((datasetId) => !datasetIds.has(datasetId)),
    ));
  };

  const submitRename = async (project: ProjectRow, name: string) => {
    if (mutatingProjectId !== null) return;
    setMutatingProjectId(project.id);
    setProjectMutationError(null);
    try {
      const renamed = await renameProject(project.id, name);
      changeProjects((current) => current.map((candidate) => (
        candidate.id === renamed.id ? { ...candidate, name: renamed.name, updated_at: renamed.updated_at } : candidate
      )));
      setRenameTarget(null);
    } catch (reason: unknown) {
      setProjectMutationError(
        reason instanceof Error ? reason.message : "프로젝트 이름을 변경하지 못했습니다.",
      );
    } finally {
      setMutatingProjectId(null);
    }
  };

  const requestProjectDelete = async (project: ProjectRow, confirmed = false) => {
    if (mutatingProjectId !== null) return;
    setMutatingProjectId(project.id);
    setProjectMutationError(null);
    setError(null);
    try {
      await deleteProject(project.id, confirmed);
      invalidateStorageQuotaCache();
      removeProjectFromView(project);
      setDeleteConfirmation(null);
    } catch (reason: unknown) {
      const confirmation = confirmed ? null : deleteConfirmationFrom(reason);
      if (confirmation) {
        setDeleteConfirmation({ project, ...confirmation });
        return;
      }
      const message = reason instanceof Error
        ? reason.message
        : "프로젝트를 삭제하지 못했습니다.";
      if (deleteConfirmation || confirmed) setProjectMutationError(message);
      else setError(message);
    } finally {
      setMutatingProjectId(null);
    }
  };

  const requestDatasetDelete = async (dataset: ProjectDatasetRow) => {
    if (deletingDatasetId !== null) return;
    setDeletingDatasetId(dataset.id);
    setDatasetMutationError(null);
    setError(null);
    try {
      await deleteDataset(dataset.id);
      invalidateStorageQuotaCache();

      setSelected((current) => {
        const next = new Set(current);
        next.delete(dataset.id);
        return next;
      });
      setDeleteDatasetTarget(null);

      setProjects(current => withoutDeletedDataset(current, dataset.id));
      reloadProjects();
    } catch (reason: unknown) {
      setDatasetMutationError(
        reason instanceof Error ? reason.message : "데이터셋을 삭제하지 못했습니다.",
      );
    } finally {
      setDeletingDatasetId(null);
    }
  };

  const updateDatasetRow = useCallback((
    datasetId: number,
    fields: Partial<Pick<ProjectDatasetRow, "name" | "progress">>,
  ) => {
    changeProjects((current) => current.map((project) => ({
      ...project,
      datasets: project.datasets.map((row) => {
        if (row.id === datasetId) return { ...row, ...fields };
        if (!row.source_datasets.some((source) => source.id === datasetId)) return row;
        return {
          ...row,
          source_datasets: row.source_datasets.map((source) =>
            source.id === datasetId ? { ...source, ...fields } : source),
        };
      }),
    })));
  }, [changeProjects]);

  const requestDatasetRename = async (dataset: ProjectDatasetRow, name: string) => {
    if (renamingDatasetId !== null) return;
    setRenamingDatasetId(dataset.id);
    setDatasetMutationError(null);
    try {
      const renamed = await renameDataset(dataset.id, name);
      updateDatasetRow(renamed.id, { name: renamed.name });
      setRenameDatasetTarget(null);
    } catch (reason: unknown) {
      setDatasetMutationError(
        reason instanceof Error ? reason.message : "데이터셋 이름을 변경하지 못했습니다.",
      );
    } finally {
      setRenamingDatasetId(null);
    }
  };

  const anyDialogOpen = canManage && (dialogOpen
    || projectMergeTarget !== null
    || renameTarget !== null
    || deleteConfirmation !== null
    || deleteDatasetTarget !== null
    || renameDatasetTarget !== null
    || classEditTarget !== null);

  return (
    <>
      <div aria-hidden={anyDialogOpen || undefined} className={`projects-page${anyDialogOpen ? " modal-background" : ""}`}>
        <AppShell active="projects">
          <header className="page-head">
            <div>
              <h1>프로젝트</h1>
              <p className="page-head-sub">
                데이터셋 <b>{datasetCount.toLocaleString()}</b> · 이미지 <b>{totalImages.toLocaleString()}</b> · 라벨 <b>{totalAnnotations.toLocaleString()}</b>
                {remainingImages > 0 ? <> · 남은 라벨링 <b>{remainingImages.toLocaleString()}</b>장</> : null}
                {autoLabels?.length ? <> · <a onClick={followAppLink} href={appHref("/auto-labeling")}>진행 중인 오토 라벨링 {autoLabels.length}개</a></> : null}
              </p>
            </div>
            {canManage ? <div className="page-head-actions">
              <button className="btn btn-secondary" type="button" onClick={() => setDialogOpen(true)}>
                <Icon name="plus" size={18} /> 새 프로젝트
              </button>
            </div> : null}
          </header>

          {createdProject ? <div className="created-toast" role="status"><span className="tag tag-ok"><span className="dot" />생성됨</span>{createdProject}</div> : null}
          {error ? <div className="created-toast" role="alert">{error}</div> : null}
          {autoLabelError && <div className="created-toast" role="alert">
            {autoLabelError}
            <button className="btn btn-ghost btn-sm" type="button" onClick={refreshAutoLabels}>다시 시도</button>
          </div>}
          {loadError && projects.length > 0 ? <div className="created-toast" role="alert">
            목록을 새로고침하지 못했습니다. {loadError}
            <button className="btn btn-ghost btn-sm" type="button" onClick={retryProjectLoad}>다시 시도</button>
          </div> : null}

          {loading ? (
            <section className="card project-loading-state" role="status">
              프로젝트를 불러오는 중…
            </section>
          ) : loadError && projects.length === 0 ? (
            <section className="card project-load-error-state" role="alert">
              <Icon name="warning" size={24} />
              <strong>프로젝트 목록을 불러오지 못했습니다.</strong>
              <span>{loadError}</span>
              <button className="btn btn-secondary" type="button" onClick={retryProjectLoad}>
                다시 시도
              </button>
            </section>
          ) : projects.length === 0 ? (
            <section className="card project-empty-state">
              <Icon name="folder" size={24} />
              <strong>프로젝트가 없습니다.</strong>
              <span>{canManage ? "새 프로젝트를 만들어 시작하세요." : "팀 관리자가 프로젝트를 만들면 여기에 보여요."}</span>
            </section>
          ) : (
            <section className="card project-list-card" aria-labelledby="project-list-title">
              <h2 className="sr-only" id="project-list-title">프로젝트 목록</h2>
              <div className="project-toolbar">
                <div
                  className="project-status-filter"
                  role="radiogroup"
                  aria-label="라벨링 상태로 보기"
                  onKeyDown={(event) => {
                    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
                      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
                    if (!step) return;
                    event.preventDefault();
                    const index = (STATUS_ORDER.indexOf(statusFilter) + step + STATUS_ORDER.length) % STATUS_ORDER.length;
                    setStatusFilter(STATUS_ORDER[index]);
                    (event.currentTarget.children[index] as HTMLElement).focus();
                  }}
                >
                  {STATUS_ORDER.map((status) => (
                    <button
                      type="button"
                      role="radio"
                      key={status}
                      aria-checked={statusFilter === status}
                      tabIndex={statusFilter === status ? 0 : -1}
                      onClick={() => setStatusFilter(status)}
                    >{STATUS_LABELS[status]}<b>{summary[status].toLocaleString()}</b></button>
                  ))}
                </div>
                <span className="project-status-help">
                  <button
                    type="button"
                    aria-label="구분 기준"
                    aria-describedby="project-status-help-tip"
                    onKeyDown={(event) => {
                      if (event.key === "Escape") event.currentTarget.blur();
                    }}
                  >
                    <Icon name="info" size={16} />
                  </button>
                  <span id="project-status-help-tip" role="tooltip">
                    프로젝트 안 이미지의 라벨링 상태로 나눕니다.
                    <span><b>{STATUS_LABELS.needsLabeling}</b>아직 시작하지 않은 이미지가 있음</span>
                    <span><b>{STATUS_LABELS.working}</b>남은 이미지를 모두 작업하는 중</span>
                    <span><b>{STATUS_LABELS.done}</b>모든 이미지 완료</span>
                    이미지가 없는 프로젝트는 전체에만 보입니다.
                  </span>
                </span>
                <div className="project-toolbar-end">
                  <label className="search-field">
                    <Icon name="search" size={17} />
                    <span className="sr-only">프로젝트 또는 데이터셋 이름 검색</span>
                    <input
                      ref={searchRef}
                      value={search}
                      placeholder="프로젝트 또는 데이터셋 검색"
                      onChange={(event) => setSearch(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && search) setSearch("");
                      }}
                    />
                    {search ? (
                      <button
                        className="search-clear"
                        type="button"
                        aria-label="검색어 지우기"
                        onClick={() => {
                          setSearch("");
                          searchRef.current?.focus();
                        }}
                      ><Icon name="x" size={14} /></button>
                    ) : null}
                  </label>
                  <button
                    className="project-ready-switch"
                    type="button"
                    role="switch"
                    aria-checked={filterOn}
                    title="처리가 끝난 데이터셋이 있는 프로젝트만 봅니다"
                    onClick={() => setFilterOn((current) => !current)}
                  ><i aria-hidden="true" />준비된 것만</button>
                  <SelectMenu className="sort-select" value={sortOrder} onChange={(value) => setSortOrder(value as ProjectSortOrder)} ariaLabel="정렬" options={[{ value: "recent", label: "최근 생성순" }, { value: "name", label: "이름순" }, { value: "remaining", label: "남은 라벨 많은 순" }]} />
                  <button
                    className="btn btn-ghost btn-sm"
                    type="button"
                    onClick={() => setExpanded(allVisibleExpanded
                      ? new Set()
                      : new Set(visibleProjects.map((project) => project.id)))}
                  >{allVisibleExpanded ? "모두 접기" : "모두 펼치기"}</button>
                </div>
              </div>
              <div className="project-card-list">
                {visibleProjects.map((project) => {
                  const isExpanded = expanded.has(project.id);
                  return (
                    <ProjectRows
                      canManage={canManage}
                      autoLabels={autoLabelsByDataset}
                      canUpload={canUpload}
                      onProgress={setProgressDataset}
                      key={project.id}
                      project={project}
                      expanded={isExpanded}
                      selected={selected}
                      selectedRows={selectedByProject.get(project.id) ?? []}
                      busy={mutatingProjectId === project.id}
                      onToggle={() => toggleProject(project.id)}
                      onMerge={projects.length > 1 ? () => openProjectMergeDialog(project) : undefined}
                      onSelect={updateSelected}
                      onSelectAll={(datasetIds, shouldSelect) => {
                        setSelected((current) => {
                          const next = new Set(current);
                          datasetIds.forEach((datasetId) => {
                            if (shouldSelect) next.add(datasetId);
                            else next.delete(datasetId);
                          });
                          return next;
                        });
                      }}
                      onRename={() => {
                        setProjectMutationError(null);
                        setRenameTarget(project);
                      }}
                      onEditClasses={() => {
                        setProjectMutationError(null);
                        setClassEditTarget(project);
                      }}
                      onDelete={() => void requestProjectDelete(project)}
                      deletingDatasetId={deletingDatasetId}
                      onDeleteDataset={(dataset) => {
                        setDatasetMutationError(null);
                        setDeleteDatasetTarget(dataset);
                      }}
                      onRenameDataset={(dataset) => {
                        setDatasetMutationError(null);
                        setRenameDatasetTarget(dataset);
                      }}
                    />
                  );
                })}
                {visibleProjects.length === 0 ? (
                  <div className="project-search-empty">검색 결과가 없습니다.</div>
                ) : null}
              </div>
              <span className="sr-only" role="status">총 {visibleProjects.length}개 프로젝트</span>
            </section>
          )}
          {/* 고른 데이터셋으로 할 수 있는 일 — 선택이 있을 때만, 화면 아래에 붙어 따라온다 */}
          {canManage && trainingIds.length > 0 ? (
            <section className="selection-bar" aria-label="선택한 데이터셋">
              <p id="training-selection" role="status">
                <strong>{trainingIds.length.toLocaleString()}개 데이터셋 선택</strong>
                <span className="selection-bar-names">{selectedNamesLabel}</span>
                {trainingDisabledReason || autoLabelDisabledReason ? (
                  <span className="selection-bar-reason">{trainingDisabledReason ?? autoLabelDisabledReason}</span>
                ) : null}
              </p>
              <div className="selection-bar-actions">
                <button className="btn btn-sm" type="button" onClick={() => setSelected(new Set())}>선택 해제</button>
                {autoLabelDisabledReason ? (
                  <button className="btn btn-sm" type="button" disabled title={autoLabelDisabledReason} aria-describedby="training-selection">
                    <Icon name="auto-label" size={16} /> 오토 라벨링
                  </button>
                ) : (
                  <a className="btn btn-sm auto-label-entry" onClick={followAppLink}
                    title="선택한 데이터셋으로 오토 라벨링 설정"
                    href={appHref(`/auto-labeling/new?dataset_ids=${trainingIds.join(",")}`)}>
                    <Icon name="auto-label" size={16} /> 오토 라벨링
                  </a>
                )}
                {trainingDisabledReason ? (
                  <button className="btn btn-sm" type="button" disabled title={trainingDisabledReason} aria-describedby="training-selection">
                    <Icon name="cpu" size={16} /> AI 학습
                  </button>
                ) : (
                  <a className="btn btn-sm is-primary" onClick={followAppLink} aria-describedby="training-selection"
                    href={appHref(`/datasets/${trainingIds[0]}/train${trainingIds.length > 1 ? `?with=${trainingIds.slice(1).join(",")}` : ""}`)}>
                    <Icon name="cpu" size={16} /> AI 학습
                  </a>
                )}
              </div>
            </section>
          ) : null}
        </AppShell>
      </div>

      {active && progressDataset ? <DatasetProgressPanel key={`${active.id}:${progressDataset.id}`} dataset={progressDataset}
        workspaceId={active.id} canManage={canManage} onClose={() => setProgressDataset(null)}
        onChanged={updateDatasetRow} /> : null}
      {canManage && dialogOpen ? <NewProjectDialog projects={projects} onClose={() => setDialogOpen(false)} onCreate={async (projectInput) => {
        const project = await createProject(projectInput);
        changeProjects(current => [project, ...current.filter(row => row.id !== project.id)]);
        setExpanded(new Set([project.id]));
        // 새 프로젝트는 데이터셋이 없어 '진행 중' · '완료' 에 들지 않는다 — 전체로 돌려 보이게 한다.
        setStatusFilter("total");
        setCreatedProject(project.name);
        setDialogOpen(false);
      }} /> : null}
      {canManage && projectMergeTarget ? (
        <MergeProjectsDialog
          projects={projectMergeTarget}
          busy={projectMergeBusy}
          error={projectMergeError}
          onClose={() => {
            if (projectMergeBusy) return;
            setProjectMergeTarget(null);
            setProjectMergeError(null);
          }}
          onSubmit={(input) => void submitProjectMerge(input)}
        />
      ) : null}
      {canManage && classEditTarget ? (
        <EditProjectClassesDialog
          project={classEditTarget}
          onClose={() => setClassEditTarget(null)}
          onSaved={() => {
            setClassEditTarget(null);
            reloadProjects();
          }}
        />
      ) : null}
      {canManage && renameTarget ? (
        <RenameProjectDialog
          project={renameTarget}
          busy={mutatingProjectId === renameTarget.id}
          error={projectMutationError}
          onClose={() => {
            if (mutatingProjectId === null) setRenameTarget(null);
          }}
          onRename={(name) => void submitRename(renameTarget, name)}
        />
      ) : null}
      {canManage && deleteConfirmation ? (
        <DeleteProjectDialog
          deleteConfirmation={deleteConfirmation}
          busy={mutatingProjectId === deleteConfirmation.project.id}
          error={projectMutationError}
          onClose={() => {
            if (mutatingProjectId === null) setDeleteConfirmation(null);
          }}
          onConfirm={() => void requestProjectDelete(deleteConfirmation.project, true)}
        />
      ) : null}
      {canManage && renameDatasetTarget ? (
        <RenameDatasetDialog
          dataset={renameDatasetTarget}
          busy={renamingDatasetId === renameDatasetTarget.id}
          error={datasetMutationError}
          onClose={() => {
            if (renamingDatasetId === null) setRenameDatasetTarget(null);
          }}
          onRename={(name) => void requestDatasetRename(renameDatasetTarget, name)}
        />
      ) : null}
      {canManage && deleteDatasetTarget ? (
        <DeleteDatasetDialog
          dataset={deleteDatasetTarget}
          busy={deletingDatasetId === deleteDatasetTarget.id}
          error={datasetMutationError}
          onClose={() => {
            if (deletingDatasetId === null) setDeleteDatasetTarget(null);
          }}
          onConfirm={() => void requestDatasetDelete(deleteDatasetTarget)}
        />
      ) : null}
    </>
  );
}

function AutoLabelRow({ job }: { job?: AutoLabelJob }) {
  if (!job) return null;
  const ready = job.status === "ready";
  return <tr className="auto-label-row">
    <td colSpan={5}>
      <a onClick={followAppLink} href={appHref(ready ? `/auto-labeling/${job.id}` : "/auto-labeling")}>
        <Icon name="branch" size={16} />
        <strong>{job.dataset_name} (오토 라벨링)</strong>
        <span>{autoLabelState(job)} · {(ready ? job.reviewed : job.processed).toLocaleString()} / {job.total.toLocaleString()}장</span>
        <Icon name="chevron-right" size={16} />
      </a>
    </td>
  </tr>;
}

interface ProjectRowsProps {
  autoLabels: ReadonlyMap<number, AutoLabelJob>;
  canManage: boolean;
  canUpload: boolean;
  onProgress: (dataset: {id: number; name: string}) => void;
  project: ProjectRow;
  expanded: boolean;
  selected: Set<number>;
  selectedRows: ProjectDatasetRow[];
  busy: boolean;
  onToggle: () => void;
  /** 통합할 다른 프로젝트가 있을 때만 온다. */
  onMerge?: () => void;
  onSelect: (datasetId: number, mutuallyExclusiveIds?: readonly number[]) => void;
  onSelectAll: (datasetIds: number[], shouldSelect: boolean) => void;
  onRename: () => void;
  onEditClasses: () => void;
  onDelete: () => void;
  deletingDatasetId: number | null;
  onDeleteDataset: (dataset: ProjectDatasetRow) => void;
  onRenameDataset: (dataset: ProjectDatasetRow) => void;
}

// Both the class-count API and training accept up to 200 datasets.
const MAX_SELECTED_DATASETS = 200;

interface ClassImageCountResult {
  datasetKey: string;
  counts: Map<number, number>;
  error: string | null;
}

function ProjectRows({
  canManage, canUpload, onProgress,
  autoLabels,
  project,
  expanded: isExpanded,
  selected,
  selectedRows,
  busy,
  onToggle,
  onMerge,
  onSelect,
  onSelectAll,
  onRename,
  onEditClasses,
  onDelete,
  deletingDatasetId,
  onDeleteDataset,
  onRenameDataset,
}: ProjectRowsProps) {
  const [expandedMergedDatasets, setExpandedMergedDatasets] = useState<Set<number>>(new Set());
  // 데이터셋을 고르면 클래스 이름 옆에 그 데이터셋들의 장수를 붙인다 — 안 고르면 이름만 (2026-12-18 사용자)
  const tooManySelected = selectedRows.length > MAX_SELECTED_DATASETS;
  const selectedDatasetKey = tooManySelected ? "" : selectedRows.map((dataset) => dataset.id).join(",");
  // 선택지가 하나면 펼칠 때 먼저 요청하고, 체크해도 같은 요청을 이어 쓴다.
  const onlyDataset = project.datasets.length === 1 ? project.datasets[0] : null;
  const [canPrefetch, setCanPrefetch] = useState(true);
  const prefetchKey = canPrefetch && project.classes.length > 0
    && onlyDataset?.status === "ready" && !onlyDataset.source_datasets.length
    ? String(onlyDataset.id) : "";
  const requestDatasetKey = selectedRows.length ? selectedDatasetKey : prefetchKey;
  const countKey = `${project.updated_at}:${requestDatasetKey}`;
  const [classImageCountResult, setClassImageCountResult] = useState<ClassImageCountResult | null>(null);
  const classImageCountsReady = selectedDatasetKey !== "" && classImageCountResult?.datasetKey === countKey;
  const classImageCountsError = tooManySelected
    ? `클래스 집계는 데이터셋을 최대 ${MAX_SELECTED_DATASETS}개까지 선택할 수 있습니다.`
    : classImageCountsReady ? classImageCountResult.error : null;
  const classImageCounts = classImageCountsReady && !classImageCountsError ? classImageCountResult.counts : null;
  const classImageCountsStatus = classImageCountsError
    ?? (classImageCounts
      ? `선택한 데이터셋의 클래스 이미지: ${project.classes.map((item) => `${item.name} ${classImageCounts.get(item.class_id) ?? 0}장`).join(", ")}`
      : "클래스 이미지 집계 중");

  useEffect(() => {
    if (!isExpanded) {
      setCanPrefetch(true);
    } else if (prefetchKey) {
      // 오래 열어 둔 카드는 체크할 때 최신 장수를 다시 조회한다.
      const timer = window.setTimeout(() => setCanPrefetch(false), 5000);
      return () => window.clearTimeout(timer);
    }
  }, [isExpanded, prefetchKey]);

  useEffect(() => {
    if (!isExpanded || !requestDatasetKey) {
      setClassImageCountResult(null);
      return;
    }
    const controller = new AbortController();
    const loadCounts = async () => {
      const datasetIds = requestDatasetKey.split(",").map(Number);
      try {
        const response = await getProjectClassImageCounts(project.id, datasetIds, controller.signal);
        if (!controller.signal.aborted) {
          setClassImageCountResult({
            datasetKey: countKey,
            counts: new Map(response.items.map((item) => [item.class_id, item.image_count])),
            error: null,
          });
        }
      } catch {
        if (!controller.signal.aborted) {
          setCanPrefetch(false);
          setClassImageCountResult({
            datasetKey: countKey, counts: new Map(), error: "클래스 이미지 수를 불러오지 못했습니다.",
          });
        }
      }
    };
    void loadCounts();
    return () => controller.abort();
  }, [isExpanded, project.id, countKey, requestDatasetKey]);

  // 병합 펼침 단추가 있는 프로젝트만 줄 앞 자리를 비워 썸네일 줄을 맞춘다.
  const hasMergeToggle = project.datasets.some((dataset) => dataset.is_merged && dataset.source_datasets.length > 0);
  const readyDatasetIds = (isExpanded ? project.datasets : [])
    .filter((dataset) => (
      dataset.status === "ready"
      && !dataset.source_datasets.some((source) => selected.has(source.id))
    ))
    .map((dataset) => dataset.id);
  const selectedReadyCount = readyDatasetIds.filter((datasetId) => selected.has(datasetId)).length;
  const allReadySelected = readyDatasetIds.length > 0 && selectedReadyCount === readyDatasetIds.length;
  const someReadySelected = selectedReadyCount > 0 && !allReadySelected;
  // 줄 앞 그림 = 이 프로젝트 데이터셋의 대표 이미지 (최대 3장). 없으면 폴더 표시.
  const mosaicImageIds = project.datasets
    .flatMap((dataset) => dataset.thumbnail_image_id != null ? [dataset.thumbnail_image_id] : [])
    .slice(0, 3);
  const progress = getProjectProgress(project);
  const labelState = getProjectLabelState(progress);
  // 접힌 줄에서는 줄 오른쪽(마우스 · 초점이 올 때), 펼치면 데이터셋 표 머리에 놓는다.
  const addDataset = canUpload ? (
    <a
      className="btn btn-ghost btn-sm"
      onClick={followAppLink}
      href={appHref(`/upload?project_id=${project.id}`)}
      aria-label={`${project.name}에 데이터셋 추가`}
    ><Icon name="plus" size={16} />데이터셋 추가</a>
  ) : null;

  return (
    <article
      className={`project-card${isExpanded ? " is-expanded" : ""}${project.datasets.length === 0 ? " is-empty" : ""}`}
      aria-labelledby={`project-title-${project.id}`}
    >
      <header className="project-card-header">
        <div className="project-title-lockup">
          <button
            className="project-expand"
            type="button"
            aria-expanded={isExpanded}
            aria-controls={`project-details-${project.id}`}
            aria-label={`${project.name} ${isExpanded ? "접기" : "펼치기"}`}
            onClick={onToggle}
          >
            <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={18} />
          </button>
          {mosaicImageIds.length > 0 ? (
            <span className="project-mosaic" aria-hidden="true">
              {mosaicImageIds.map((imageId) => (
                <AuthenticatedImage key={imageId} resourcePath={imageResourceUrl(imageId, "thumb")} loading="lazy" alt="" />
              ))}
            </span>
          ) : (
            <span className="project-folder-tile" aria-hidden="true">
              <Icon className="project-folder-icon" name="folder-solid" size={23} />
            </span>
          )}
          <div className="project-card-identity">
            <div className="project-card-title-line">
              <h3 className="project-card-title" id={`project-title-${project.id}`}>{project.name}</h3>
              {/* 접혀 있어도 이 프로젝트에서 고른 데이터셋 수가 보인다 */}
              {selectedRows.length > 0 ? (
                <span className="project-selected-count">선택 {selectedRows.length.toLocaleString()}</span>
              ) : null}
            </div>
            <p className="project-card-meta">
              <span>데이터셋 {project.dataset_count.toLocaleString()}</span>
              <span aria-hidden="true">·</span>
              <span>이미지 {project.image_count.toLocaleString()}</span>
              <span aria-hidden="true">·</span>
              <span><time dateTime={project.created_at}>{dateLabel(project.created_at)}</time></span>
            </p>
          </div>
        </div>
        {isExpanded ? null : <span className="dataset-actions">{addDataset}</span>}
        {/* 펼친 프로젝트의 클래스 이름 — 줄 오른쪽 (v3). 고른 데이터셋이 있으면 그 장수가 옆에 붙는다 */}
        {isExpanded ? (
          <div className="project-class-chips">
            {selectedRows.length > 0 ? (
              <span className="sr-only" role="status">{classImageCountsStatus}</span>
            ) : null}
            {project.classes.length > 0 || classImageCountsError ? (
              <div
                className="project-class-image-list"
                aria-label={selectedRows.length > 0 ? "선택한 데이터셋의 클래스 이미지 수" : `${project.name} 클래스`}
              >
                {project.classes.map((item) => (
                  <span className="class-image-count" key={item.class_id}>
                    <i aria-hidden="true" style={{ background: item.color }} />
                    <span>{item.name}</span>
                    {classImageCounts ? (
                      <strong>{(classImageCounts.get(item.class_id) ?? 0).toLocaleString()}장</strong>
                    ) : null}
                  </span>
                ))}
                {classImageCountsError ? (
                  <span className="project-class-image-message is-error">{classImageCountsError}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="project-progress">
          {labelState ? (
            <>
              <span className="project-progress-line">
                <span className={`project-state is-${labelState}`}>{STATUS_LABELS[labelState]}</span>
                <span><b>{progress.labeled.toLocaleString()}</b> / {progress.total.toLocaleString()}</span>
              </span>
              <DatasetProgressBar progress={progress} />
            </>
          ) : null}
        </div>
        {canManage ? <ProjectRowMenu
          projectId={project.id}
          projectName={project.name}
          busy={busy}
          onRename={onRename}
          onEditClasses={onEditClasses}
          onMerge={onMerge}
          onDelete={onDelete}
        /> : null}
      </header>
      {isExpanded ? (
        <div
          id={`project-details-${project.id}`}
          className="project-card-body"
          aria-labelledby={`project-title-${project.id}`}
        >
          {project.datasets.length === 0 ? (
            <div className="project-empty-child">데이터셋이 없습니다.{addDataset}</div>
          ) : (
            <table className="project-dataset-table">
              <caption className="sr-only">{project.name} 데이터셋 목록</caption>
              <colgroup>
                <col className="dataset-select-column" />
                <col />
                <col className="dataset-storage-column" />
                <col className="dataset-progress-column" />
                <col className="dataset-menu-column" />
              </colgroup>
              <thead>
                <tr>
                  <th className="dataset-select-cell" scope="col">
                    <button
                      className={`checkbox${allReadySelected ? " is-on" : someReadySelected ? " is-mixed" : ""}`}
                      type="button"
                      role="checkbox"
                      disabled={readyDatasetIds.length === 0}
                      aria-checked={someReadySelected ? "mixed" : allReadySelected}
                      aria-label={`${project.name} 데이터셋 전체 선택`}
                      onClick={() => onSelectAll(readyDatasetIds, !allReadySelected)}
                    >
                      {allReadySelected ? <Icon name="check" size={10} /> : someReadySelected ? <Icon name="minus" size={10} /> : null}
                    </button>
                  </th>
                  <th scope="col">데이터셋</th>
                  <th scope="col">용량</th>
                  <th scope="col">라벨링 진행</th>
                  <th scope="col" className="dataset-menu-cell"><span className="sr-only">작업</span>{addDataset}</th>
                </tr>
              </thead>
              <tbody>
                {project.datasets.map((dataset) => {
                  const ready = dataset.status === "ready";
                  const hasMergeSources = dataset.is_merged && dataset.source_datasets.length > 0;
                  const selectedSourceIds = dataset.source_datasets
                    .filter((source) => selected.has(source.id))
                    .map((source) => source.id);
                  const parentSelectionBlocked = selectedSourceIds.length > 0;
                  const parentSelectionReasonId = `merged-dataset-selection-reason-${dataset.id}`;
                  const mergeSourcesExpanded = hasMergeSources && expandedMergedDatasets.has(dataset.id);
                  const mergeSourcesId = `merged-dataset-sources-${dataset.id}`;
                  return (
                    <Fragment key={dataset.id}>
                      <tr className={`dataset-row${dataset.is_merged ? " is-merged" : ""}${selected.has(dataset.id) ? " is-selected" : ""}`}>
                        <td className="dataset-select-cell">
                          <span
                            className="dataset-selection-control"
                            title={parentSelectionBlocked ? "원본 데이터셋이 선택되어 병합 데이터셋을 선택할 수 없습니다." : undefined}
                          >
                            <button
                              className={`checkbox${selected.has(dataset.id) ? " is-on" : ""}`}
                              type="button"
                              role="checkbox"
                              disabled={!ready || parentSelectionBlocked}
                              aria-checked={selected.has(dataset.id)}
                              aria-describedby={parentSelectionBlocked ? parentSelectionReasonId : undefined}
                              aria-label={`${dataset.name} 선택`}
                              onClick={() => onSelect(
                                dataset.id,
                                dataset.source_datasets.map((source) => source.id),
                              )}
                            >
                              {selected.has(dataset.id) ? <Icon name="check" size={10} /> : null}
                            </button>
                          </span>
                          {parentSelectionBlocked ? (
                            <span className="sr-only" id={parentSelectionReasonId}>
                              원본 데이터셋이 선택되어 병합 데이터셋을 선택할 수 없습니다.
                            </span>
                          ) : null}
                        </td>
                        <td>
                          <div className="dataset-identity">
                            {hasMergeSources ? (
                              <button
                                className="merged-dataset-toggle"
                                id={`merged-dataset-toggle-${dataset.id}`}
                                type="button"
                                aria-expanded={mergeSourcesExpanded}
                                aria-controls={mergeSourcesId}
                                aria-label={`${dataset.name} 원본 데이터셋 ${mergeSourcesExpanded ? "접기" : "펼치기"}`}
                                onClick={() => setExpandedMergedDatasets((current) => {
                                  const next = new Set(current);
                                  if (next.has(dataset.id)) next.delete(dataset.id);
                                  else next.add(dataset.id);
                                  return next;
                                })}
                              >
                                <Icon name={mergeSourcesExpanded ? "chevron-down" : "chevron-right"} size={16} />
                              </button>
                            ) : hasMergeToggle ? <span className="merged-dataset-toggle-spacer" aria-hidden="true">−</span> : null}
                            {ready ? (
                              <a className="dataset-thumb" tabIndex={-1} aria-hidden="true" onClick={followAppLink} href={appHref(`/datasets/${dataset.id}/viewer`)}>
                                {dataset.thumbnail_image_id != null ? (
                                  <AuthenticatedImage resourcePath={imageResourceUrl(dataset.thumbnail_image_id, "thumb")} loading="lazy" alt="" />
                                ) : null}
                              </a>
                            ) : <span className="dataset-thumb" />}
                            {ready ? <a className="dataset-name" onClick={followAppLink} href={appHref(`/datasets/${dataset.id}/viewer`)}><strong>{dataset.name}{dataset.is_merged ? <span className="merged-dataset-badge">{dataset.merge_purpose === "train" ? "학습용" : "병합"}</span> : null}{dataset.is_purchased ? <span className="merged-dataset-badge">Market</span> : null}</strong><span>이미지 {dataset.image_count.toLocaleString()} · 라벨 {dataset.annotation_count.toLocaleString()}</span></a> : <span className="dataset-name"><strong>{dataset.name}{dataset.is_merged ? <span className="merged-dataset-badge">{dataset.merge_purpose === "train" ? "학습용" : "병합"}</span> : null}{dataset.is_purchased ? <span className="merged-dataset-badge">Market</span> : null}</strong><span>이미지 {dataset.image_count.toLocaleString()} · 라벨 {dataset.annotation_count.toLocaleString()}</span></span>}
                          </div>
                        </td>
                        <td>
                          <span
                            className="dataset-storage-usage"
                            title={`참조 ${formatBytes(dataset.storage_bytes)} · 실제 점유 ${formatBytes(dataset.physical_storage_bytes)}`}
                          >
                            <strong className="mono">{formatBytes(dataset.storage_bytes)}</strong>
                            {dataset.physical_storage_bytes !== dataset.storage_bytes ? (
                              <small>실제 점유 {formatBytes(dataset.physical_storage_bytes)}</small>
                            ) : null}
                          </span>
                        </td>
                        <td><DatasetProgressCell dataset={dataset} onOpen={() => onProgress(dataset)} /></td>
                        <td className="dataset-menu-cell">
                          {ready ? (
                            <a
                              className="btn btn-secondary btn-sm"
                              onClick={followAppLink}
                              href={appHref(`/datasets/${dataset.id}/viewer`)}
                              aria-label={`${dataset.name} ${canUpload ? "라벨링" : "보기"}`}
                            >{canUpload ? "라벨링" : "보기"}</a>
                          ) : null}
                          {canManage ? <DatasetRowMenu
                            datasetId={dataset.id}
                            datasetName={dataset.name}
                            busy={deletingDatasetId === dataset.id}
                            onRename={() => onRenameDataset(dataset)}
                            onDelete={() => onDeleteDataset(dataset)}
                          /> : null}
                        </td>
                      </tr>
                      <AutoLabelRow job={autoLabels.get(dataset.id)} />
                      {mergeSourcesExpanded ? (
                        <tr className="merged-source-row">
                          <td colSpan={5}>
                            <table
                              className="merged-source-table"
                              id={mergeSourcesId}
                              aria-labelledby={`merged-dataset-toggle-${dataset.id}`}
                            >
                              <caption className="sr-only">{dataset.name} 원본 데이터셋 목록</caption>
                              <colgroup>
                                <col className="merged-source-select-column" />
                                <col />
                                <col className="dataset-storage-column" />
                                <col className="dataset-progress-column" />
                                <col className="dataset-menu-column" />
                              </colgroup>
                              <tbody>
                                {dataset.source_datasets.map((source) => {
                                  const sourceSelectionBlocked = selected.has(dataset.id);
                                  const sourceSelectionReasonId = `source-dataset-selection-reason-${source.id}`;
                                  return (
                                  <Fragment key={source.id}>
                                  <tr key={source.id}>
                                    <td className="merged-source-select-cell">
                                      <span
                                        className="dataset-selection-control"
                                        title={sourceSelectionBlocked ? "병합 데이터셋이 선택되어 원본 데이터셋을 선택할 수 없습니다." : undefined}
                                      >
                                        <button
                                          className={`checkbox${selected.has(source.id) ? " is-on" : ""}`}
                                          type="button"
                                          role="checkbox"
                                          disabled={source.status !== "ready" || sourceSelectionBlocked}
                                          aria-checked={selected.has(source.id)}
                                          aria-describedby={sourceSelectionBlocked ? sourceSelectionReasonId : undefined}
                                          aria-label={`${source.name} 선택`}
                                          onClick={() => onSelect(source.id, [dataset.id])}
                                        >
                                          {selected.has(source.id) ? <Icon name="check" size={10} /> : null}
                                        </button>
                                      </span>
                                      {sourceSelectionBlocked ? (
                                        <span className="sr-only" id={sourceSelectionReasonId}>
                                          병합 데이터셋이 선택되어 원본 데이터셋을 선택할 수 없습니다.
                                        </span>
                                      ) : null}
                                    </td>
                                    <td>
                                      <a className="merged-source-name" onClick={followAppLink} href={appHref(`/datasets/${source.id}/viewer`)}>
                                        <strong>{source.name}</strong>
                                        <span>이미지 {source.image_count.toLocaleString()} · 라벨 {source.annotation_count.toLocaleString()}</span>
                                      </a>
                                    </td>
                                    <td>
                                      <span
                                        className="dataset-storage-usage"
                                        title={`참조 ${formatBytes(source.storage_bytes)} · 실제 점유 ${formatBytes(source.physical_storage_bytes)}`}
                                      >
                                        <strong className="mono">{formatBytes(source.storage_bytes)}</strong>
                                        {source.physical_storage_bytes !== source.storage_bytes ? (
                                          <small>실제 점유 {formatBytes(source.physical_storage_bytes)}</small>
                                        ) : null}
                                      </span>
                                    </td>
                                    <td>
                                      <DatasetProgressCell dataset={source} onOpen={() => onProgress(source)} />
                                    </td>
                                    <td className="dataset-menu-cell">
                                      {source.status === "ready" ? (
                                        <a
                                          className="btn btn-secondary btn-sm"
                                          onClick={followAppLink}
                                          href={appHref(`/datasets/${source.id}/viewer`)}
                                          aria-label={`${source.name} ${canUpload ? "라벨링" : "보기"}`}
                                        >{canUpload ? "라벨링" : "보기"}</a>
                                      ) : null}
                                      {canManage ? <DatasetRowMenu
                                        datasetId={source.id}
                                        datasetName={source.name}
                                        busy={deletingDatasetId === source.id}
                                        onRename={() => onRenameDataset({ ...source, source_datasets: [] })}
                                        onDelete={() => onDeleteDataset({ ...source, source_datasets: [] })}
                                      /> : null}
                                    </td>
                                  </tr>
                                  <AutoLabelRow job={autoLabels.get(source.id)} />
                                  </Fragment>
                                  );
                                })}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      ) : null}
    </article>
  );
}

interface ProjectRowMenuProps {
  projectId: number;
  projectName: string;
  busy: boolean;
  onRename: () => void;
  onEditClasses: () => void;
  onMerge?: () => void;
  onDelete: () => void;
}

function ProjectRowMenu({
  projectId,
  projectName,
  busy,
  onRename,
  onEditClasses,
  onMerge,
  onDelete,
}: ProjectRowMenuProps) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    firstItemRef.current?.focus();
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div className="project-row-menu" ref={menuRef}>
      <button
        className="btn btn-ghost btn-sm icon-button"
        type="button"
        aria-label={`${projectName} 메뉴`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={`project-row-menu-${projectId}`}
        disabled={busy}
        ref={triggerRef}
        onClick={() => setOpen((current) => !current)}
      >
        <Icon name="more" size={20} />
      </button>
      {open ? (
        <div
          className="project-row-menu-popover"
          id={`project-row-menu-${projectId}`}
          role="menu"
          aria-label={`${projectName} 프로젝트 작업`}
        >
          <button
            className="project-row-menu-item"
            type="button"
            role="menuitem"
            ref={firstItemRef}
            onClick={() => {
              setOpen(false);
              onRename();
            }}
          >이름 변경</button>
          <button
            className="project-row-menu-item"
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onEditClasses();
            }}
          >클래스 수정</button>
          {onMerge ? (
            <button
              className="project-row-menu-item"
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onMerge();
              }}
            >다른 프로젝트와 통합</button>
          ) : null}
          <button
            className="project-row-menu-item is-danger"
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >삭제</button>
        </div>
      ) : null}
    </div>
  );
}

interface DatasetRowMenuProps {
  onRename: () => void;
  datasetId: number;
  datasetName: string;
  busy: boolean;
  onDelete: () => void;
}

function DatasetRowMenu({
  datasetId,
  datasetName,
  busy,
  onRename,
  onDelete,
}: DatasetRowMenuProps) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    firstItemRef.current?.focus();
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div className="project-row-menu dataset-row-menu" ref={menuRef}>
      <button
        className="btn btn-ghost btn-sm icon-button"
        type="button"
        aria-label={`${datasetName} 메뉴`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={`dataset-row-menu-${datasetId}`}
        disabled={busy}
        ref={triggerRef}
        onClick={() => setOpen((current) => !current)}
      >
        <Icon name="more" size={20} />
      </button>
      {open ? (
        <div
          className="project-row-menu-popover"
          id={`dataset-row-menu-${datasetId}`}
          role="menu"
          aria-label={`${datasetName} 데이터셋 작업`}
        >
          <button
            className="project-row-menu-item"
            type="button"
            role="menuitem"
            ref={firstItemRef}
            onClick={() => {
              setOpen(false);
              onRename();
            }}
          >이름 변경</button>
          <button
            className="project-row-menu-item is-danger"
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >삭제</button>
        </div>
      ) : null}
    </div>
  );
}

interface MergeProjectsDialogProps {
  projects: ProjectRow[];
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: ProjectMergeInput) => void;
}

function MergeProjectsDialog({
  projects,
  busy,
  error,
  onClose,
  onSubmit,
}: MergeProjectsDialogProps) {
  // 맨 앞이 메뉴를 연 프로젝트, 나머지는 여기서 고르는 후보다.
  const [origin, ...candidates] = projects;
  const [pickedIds, setPickedIds] = useState<ReadonlySet<number>>(new Set());
  const targetsFor = (ids: ReadonlySet<number>) => [
    origin,
    ...candidates.filter((candidate) => ids.has(candidate.id)),
  ];
  const targets = targetsFor(pickedIds);
  const [name, setName] = useState(
    `${origin?.name ?? "새 프로젝트"} 통합`.slice(0, 255),
  );
  const [policy, setPolicy] = useState<ProjectClassMergePolicy>("same_name");
  const [rows, setRows] = useState(() => buildProjectMergeClasses([origin], "same_name"));
  const [colorClassKey, setColorClassKey] = useState<string | null>(null);
  const [draggedClassKey, setDraggedClassKey] = useState<string | null>(null);
  const [dragOverClassKey, setDragOverClassKey] = useState<string | null>(null);
  const draggedClassKeyRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const onBackdrop = useDialog(inputRef, busy, onClose);

  // 고른 프로젝트나 방식이 바뀌면 결과 클래스를 처음부터 다시 만든다.
  const rebuildRows = (ids: ReadonlySet<number>, nextPolicy: ProjectClassMergePolicy) => {
    setRows(buildProjectMergeClasses(targetsFor(ids), nextPolicy));
    setColorClassKey(null);
    setDraggedClassKey(null);
    setDragOverClassKey(null);
    draggedClassKeyRef.current = null;
  };

  const setMergePolicy = (nextPolicy: ProjectClassMergePolicy) => {
    setPolicy(nextPolicy);
    rebuildRows(pickedIds, nextPolicy);
  };

  const togglePicked = (projectId: number) => {
    const next = new Set(pickedIds);
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    setPickedIds(next);
    rebuildRows(next, policy);
  };

  const moveClassToIndex = (classKey: string, targetIndex: number) => {
    setRows((current) => {
      const sourceIndex = current.findIndex((row) => row.key === classKey);
      const boundedTargetIndex = Math.max(0, Math.min(current.length - 1, targetIndex));
      if (sourceIndex < 0 || sourceIndex === boundedTargetIndex) return current;
      const next = [...current];
      const [moved] = next.splice(sourceIndex, 1);
      next.splice(boundedTargetIndex, 0, moved);
      return next;
    });
    setColorClassKey(null);
  };

  const normalizedName = name.trim();
  const normalizedClassNames = rows.map((row) => row.name.trim());
  const hasBlankClassName = normalizedClassNames.some((className) => !className);
  const hasDuplicateClassName = (
    new Set(normalizedClassNames).size !== normalizedClassNames.length
  );
  const hasActiveUpload = targets.some((project) => (
    project.datasets.some((dataset) => dataset.active_job !== null)
  ));
  const overlapCount = rows.filter((row) => row.sources.length > 1).length;
  const validationMessage = targets.length > 50
    ? "한 번에 최대 50개 프로젝트를 통합할 수 있습니다."
    : rows.length > 200
      ? "결과 클래스는 최대 200개까지 만들 수 있습니다. 통합 방식을 바꾸거나 프로젝트 수를 줄여주세요."
      : hasBlankClassName
        ? "결과 클래스 이름을 모두 입력해주세요."
        : hasDuplicateClassName
          ? "결과 클래스 이름은 서로 달라야 합니다."
          : hasActiveUpload
            ? "업로드 처리 중인 프로젝트가 있습니다. 완료된 뒤 통합해주세요."
            : null;
  const canSubmit = (
    normalizedName.length > 0
    && validationMessage === null
    && targets.length >= 2
  );

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={onBackdrop}
    >
      <section
        className="dialog project-action-dialog project-merge-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-merge-title"
        aria-describedby="project-merge-description"
      >
        <button
          className="btn btn-ghost btn-sm dialog-close"
          type="button"
          aria-label="닫기"
          disabled={busy}
          onClick={onClose}
        ><Icon name="x" size={16} /></button>
        <h2 className="dialog-title" id="project-merge-title">프로젝트 통합</h2>
        <p className="merge-dataset-copy" id="project-merge-description">
          고른 프로젝트의 데이터셋과 학습 기록을 하나의 프로젝트로 옮깁니다.
          클래스 순서는 위에서부터 결과 클래스 인덱스 0, 1, 2…가 됩니다.
        </p>

        <div className="project-merge-warning">
          <Icon name="warning" size={18} />
          <div>
            <strong>이미지 파일은 복사하지 않습니다.</strong>
            <p>통합이 완료되면 원본 프로젝트는 사라집니다. 데이터셋과 기존 학습 기록은 그대로 유지됩니다.</p>
          </div>
        </div>

        <ul className="project-merge-source-list" aria-label="통합할 프로젝트">
          {projects.map((project) => {
            const picked = project === origin || pickedIds.has(project.id);
            return (
              <li key={project.id}>
                <button
                  className={`checkbox${picked ? " is-on" : ""}`}
                  type="button"
                  role="checkbox"
                  aria-checked={picked}
                  aria-label={`${project.name} 프로젝트 선택`}
                  disabled={busy || project === origin}
                  onClick={() => togglePicked(project.id)}
                >
                  {picked ? <Icon name="check" size={10} /> : null}
                </button>
                <span>{project.name}</span>
                <span className="mono">
                  데이터셋 {project.dataset_count.toLocaleString()} · 클래스 {project.class_count.toLocaleString()}
                </span>
              </li>
            );
          })}
        </ul>
        {targets.length < 2 ? (
          <p className="project-merge-pick-hint">함께 통합할 프로젝트를 하나 이상 고르세요.</p>
        ) : null}

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            onSubmit({
              name: normalizedName,
              projects: targets.map((project) => ({
                project_id: project.id,
                expected_updated_at: project.updated_at,
              })),
              classes: rows.map((row) => ({
                name: row.name.trim(),
                color: row.color,
                sources: row.sources.map((source) => ({
                  project_id: source.project_id,
                  class_id: source.class_id,
                })),
              })),
            });
          }}
        >
          <div className="field project-merge-name-field">
            <label htmlFor="project-merge-name">통합 프로젝트 이름</label>
            <input
              className={`input${error ? " is-error" : ""}`}
              id="project-merge-name"
              ref={inputRef}
              value={name}
              maxLength={255}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <fieldset className="project-merge-policy" disabled={busy}>
            <legend>겹치는 클래스 처리</legend>
            <div className="project-merge-policy-options">
              <label className="class-input-option">
                <input
                  type="radio"
                  name="project-class-merge-policy"
                  checked={policy === "same_name"}
                  onChange={() => setMergePolicy("same_name")}
                />
                <span>
                  <strong>동일한 이름끼리 통합</strong>
                  <small>이름이 정확히 같은 클래스는 하나로 합치고, 겹치지 않는 클래스는 그대로 둡니다.</small>
                </span>
              </label>
              <label className="class-input-option">
                <input
                  type="radio"
                  name="project-class-merge-policy"
                  checked={policy === "separate"}
                  onChange={() => setMergePolicy("separate")}
                />
                <span>
                  <strong>프로젝트별 분리</strong>
                  <small>같은 이름이어도 원본 프로젝트별로 별도 클래스를 만듭니다.</small>
                </span>
              </label>
            </div>
            <span className="project-merge-policy-summary" role="status">
              결과 클래스 {rows.length.toLocaleString()}개
              {policy === "same_name" && overlapCount > 0
                ? ` · 겹치는 클래스 ${overlapCount.toLocaleString()}개 통합`
                : ""}
            </span>
          </fieldset>

          <div className="project-merge-class-heading">
            <strong>결과 클래스</strong>
            <span>이름·색상을 수정하고 드래그해 인덱스를 정하세요.</span>
          </div>
          {rows.length === 0 ? (
            <div className="project-merge-empty-classes">
              고른 프로젝트에 클래스가 없습니다. 클래스 없는 프로젝트로 통합됩니다.
            </div>
          ) : (
            <div className="class-editor-list project-merge-class-list">
              {rows.map((row, index) => (
                <div
                  className={`class-editor-row project-merge-class-row${
                    dragOverClassKey === row.key && draggedClassKey !== row.key
                      ? " is-drag-over"
                      : ""
                  }`}
                  key={row.key}
                  onDragOver={(event) => {
                    const activeClassKey = draggedClassKeyRef.current;
                    if (activeClassKey === null || activeClassKey === row.key) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    setDragOverClassKey(row.key);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const activeClassKey = draggedClassKeyRef.current;
                    if (activeClassKey !== null) moveClassToIndex(activeClassKey, index);
                    draggedClassKeyRef.current = null;
                    setDraggedClassKey(null);
                    setDragOverClassKey(null);
                  }}
                >
                  <span
                    className="class-order-index mono"
                    aria-label={`결과 클래스 인덱스 ${index}`}
                  >{index}</span>
                  <div className="class-color-cell">
                    <button
                      className="class-swatch"
                      style={{ background: row.color }}
                      type="button"
                      aria-label={`${row.name || `${index}번`} 클래스 색 변경`}
                      aria-haspopup="dialog"
                      aria-expanded={colorClassKey === row.key}
                      disabled={busy}
                      onClick={() => setColorClassKey((current) => current === row.key ? null : row.key)}
                    />
                    {colorClassKey === row.key ? (
                      <ClassColorPicker
                        className={row.name || `${index}번 클래스`}
                        color={row.color}
                        top={34}
                        placement="start"
                        onChange={(color) => setRows((current) => current.map((candidate) => (
                          candidate.key === row.key ? { ...candidate, color } : candidate
                        )))}
                        onClose={() => setColorClassKey(null)}
                      />
                    ) : null}
                  </div>
                  <div className="project-merge-class-content">
                    <input
                      className="input"
                      value={row.name}
                      maxLength={255}
                      disabled={busy}
                      aria-label={`${index}번 결과 클래스 이름`}
                      onChange={(event) => setRows((current) => current.map((candidate) => (
                        candidate.key === row.key
                          ? { ...candidate, name: event.target.value }
                          : candidate
                      )))}
                    />
                    <span className="project-merge-class-sources">
                      {row.sources.map((source) => (
                        <span key={`${source.project_id}:${source.class_id}`}>
                          {source.project_name} · {source.class_name} #{source.class_id}
                        </span>
                      ))}
                    </span>
                  </div>
                  <button
                    className="btn btn-ghost btn-sm class-reorder-handle"
                    type="button"
                    draggable={!busy}
                    disabled={busy}
                    aria-label={`${row.name || `${index}번 클래스`} 순서 이동. 현재 인덱스 ${index}`}
                    title="드래그하거나 위아래 방향키로 이동"
                    onDragStart={(event) => {
                      draggedClassKeyRef.current = row.key;
                      setDraggedClassKey(row.key);
                      setDragOverClassKey(null);
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", row.key);
                    }}
                    onDragEnd={() => {
                      draggedClassKeyRef.current = null;
                      setDraggedClassKey(null);
                      setDragOverClassKey(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowUp") {
                        event.preventDefault();
                        moveClassToIndex(row.key, index - 1);
                      }
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        moveClassToIndex(row.key, index + 1);
                      }
                    }}
                  ><Icon name="list" size={16} /></button>
                </div>
              ))}
            </div>
          )}

          {validationMessage ? (
            <div className="error-text project-dialog-error" role="alert">{validationMessage}</div>
          ) : null}
          {error ? <div className="error-text project-dialog-error" role="alert">{error}</div> : null}
          <div className="dialog-actions">
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>취소</button>
            <button className="btn btn-primary" type="submit" disabled={busy || !canSubmit}>
              {busy ? "통합 중…" : `${targets.length}개 프로젝트 통합`}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

interface RenameProjectDialogProps {
  project: ProjectRow;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onRename: (name: string) => void;
}

function RenameProjectDialog({
  project,
  busy,
  error,
  onClose,
  onRename,
}: RenameProjectDialogProps) {
  const [name, setName] = useState(project.name);
  const inputRef = useRef<HTMLInputElement>(null);

  const onBackdrop = useDialog(inputRef, busy, onClose);

  const normalizedName = name.trim();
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
        aria-labelledby="rename-project-title"
      >
        <button
          className="btn btn-ghost btn-sm dialog-close"
          type="button"
          aria-label="닫기"
          disabled={busy}
          onClick={onClose}
        ><Icon name="x" size={16} /></button>
        <h2 className="dialog-title" id="rename-project-title">프로젝트 이름 변경</h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (normalizedName && normalizedName !== project.name) onRename(normalizedName);
          }}
        >
          <div className="field">
            <label htmlFor="rename-project-name">프로젝트명</label>
            <input
              className={`input${error ? " is-error" : ""}`}
              id="rename-project-name"
              ref={inputRef}
              value={name}
              maxLength={255}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
            {error ? <div className="error-text" role="alert">{error}</div> : null}
          </div>
          <div className="dialog-actions">
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>취소</button>
            <button className="btn btn-primary" type="submit" disabled={busy || !normalizedName || normalizedName === project.name}>
              {busy ? "변경 중…" : "변경"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

interface DeleteProjectDialogProps {
  deleteConfirmation: DeleteDialogState;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

function DeleteProjectDialog({
  deleteConfirmation,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteProjectDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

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
        aria-labelledby="delete-project-title"
        aria-describedby="delete-project-warning"
      >
        <button
          className="btn btn-ghost btn-sm dialog-close"
          type="button"
          aria-label="닫기"
          disabled={busy}
          onClick={onClose}
        ><Icon name="x" size={16} /></button>
        <h2 className="dialog-title" id="delete-project-title">프로젝트 삭제</h2>
        <div className="project-delete-warning" id="delete-project-warning">
          <Icon name="warning" size={18} />
          <strong>{deleteConfirmation.warning || "이 작업은 되돌릴 수 없습니다."}</strong>
        </div>
        <p className="project-delete-copy">
          <strong>{deleteConfirmation.project.name}</strong> 프로젝트와 다음 데이터셋의 원본·라벨·학습 산출물이 모두 삭제됩니다.
        </p>
        <div className="project-delete-list" aria-label="삭제 대상 데이터셋">
          <strong>삭제 대상 데이터셋 {deleteConfirmation.datasets.length}개</strong>
          <ul>
            {deleteConfirmation.datasets.map((dataset) => (
              <li key={dataset.id}>{dataset.name}</li>
            ))}
          </ul>
        </div>
        {error ? <div className="error-text project-dialog-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button className="btn btn-secondary" type="button" disabled={busy} ref={cancelRef} onClick={onClose}>취소</button>
          <button className="btn btn-danger" type="button" disabled={busy} onClick={onConfirm}>
            {busy ? "삭제 중…" : "프로젝트 삭제"}
          </button>
        </div>
      </section>
    </div>
  );
}

interface RenameDatasetDialogProps {
  dataset: ProjectDatasetRow;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onRename: (name: string) => void;
}

function RenameDatasetDialog({
  dataset,
  busy,
  error,
  onClose,
  onRename,
}: RenameDatasetDialogProps) {
  const [name, setName] = useState(dataset.name);
  const inputRef = useRef<HTMLInputElement>(null);

  const onBackdrop = useDialog(inputRef, busy, onClose);

  const normalizedName = name.trim();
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
        aria-labelledby="rename-dataset-title"
      >
        <button
          className="btn btn-ghost btn-sm dialog-close"
          type="button"
          aria-label="닫기"
          disabled={busy}
          onClick={onClose}
        ><Icon name="x" size={16} /></button>
        <h2 className="dialog-title" id="rename-dataset-title">데이터셋 이름 변경</h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (normalizedName && normalizedName !== dataset.name) onRename(normalizedName);
          }}
        >
          <div className="field">
            <label htmlFor="rename-dataset-name">데이터셋명</label>
            <input
              className={`input${error ? " is-error" : ""}`}
              id="rename-dataset-name"
              ref={inputRef}
              value={name}
              maxLength={255}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
            {error ? <div className="error-text" role="alert">{error}</div> : null}
          </div>
          <div className="dialog-actions">
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>취소</button>
            <button className="btn btn-primary" type="submit" disabled={busy || !normalizedName || normalizedName === dataset.name}>
              {busy ? "변경 중…" : "변경"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

interface DeleteDatasetDialogProps {
  dataset: ProjectDatasetRow;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

function DeleteDatasetDialog({
  dataset,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteDatasetDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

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
        aria-labelledby="delete-dataset-title"
        aria-describedby="delete-dataset-warning"
      >
        <button
          className="btn btn-ghost btn-sm dialog-close"
          type="button"
          aria-label="닫기"
          disabled={busy}
          onClick={onClose}
        ><Icon name="x" size={16} /></button>
        <h2 className="dialog-title" id="delete-dataset-title">데이터셋 삭제</h2>
        <div className="project-delete-warning" id="delete-dataset-warning">
          <Icon name="warning" size={18} />
          <div>
            <strong>이 작업은 되돌릴 수 없습니다.</strong>
            <p>선택한 데이터셋의 이미지와 라벨이 삭제됩니다.</p>
          </div>
        </div>
        <p className="project-delete-copy">
          <strong>{dataset.name}</strong> 데이터셋을 삭제하시겠습니까?
        </p>
        {dataset.is_merged && dataset.source_datasets.length > 0 ? (
          <p className="project-delete-copy">
            병합에 사용한 원본 데이터셋 {dataset.source_datasets.length}개는 유지됩니다.
          </p>
        ) : null}
        <p className="project-delete-copy">
          완료된 학습 기록과 산출물은 유지되지만, 이 데이터셋과의 연결은 해제됩니다.
        </p>
        {error ? <div className="error-text project-dialog-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button className="btn btn-secondary" type="button" disabled={busy} ref={cancelRef} onClick={onClose}>취소</button>
          <button className="btn btn-danger" type="button" disabled={busy} onClick={onConfirm}>
            {busy ? "삭제 중…" : "데이터셋 삭제"}
          </button>
        </div>
      </section>
    </div>
  );
}
