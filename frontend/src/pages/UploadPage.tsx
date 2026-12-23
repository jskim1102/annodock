import { useWorkspace } from "../store/workspace";
import type { TransferStats } from "../api/uploadFlow";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  ApiError,
  captureWorkspaceId,
  getAllIssues,
  getJob,
  commitUploadDatasets,
  discardUploadDatasets,
  getProject,
  invalidateStorageQuotaCache,
  resolveJobClassConflicts,
  waitForUploadMerge,
  type ClassResolutionChoice,
  type ClassResolutionPlan,
  type IssueKind,
  type Job,
  type UploadProject,
  type UploadCommitResult,
} from "../api/client";
import {
  type CollectedFile,
  type PreparedUploadBatch,
  type PreparedUploadOperation,
  type ResumableUpload,
  listResumableUploads,
  beginUploadBatch,
  clearUploadDatasetTarget,
  completeUploadBatch,
  createDatasetForUpload,
  isResumableUploadError,
  pollUploadJob,
  prepareUploadBatch,
  rememberUploadDatasetTarget,
  resumeUploadDatasetTarget,
  transferUploadBatch,
  withUploadBatchRestart,
} from "../api/upload";
import { AppShell } from "../components/AppShell";
import { ClassConflictResolutionPanel } from "../components/ClassConflictResolutionPanel";
import { EditProjectClassesDialog } from "../components/EditProjectClassesDialog";
import { Icon } from "../components/Icon";
import { formatBytes } from "../utils/formatBytes";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import {
  choicesWithRememberedPreferences,
  rememberClassResolutions,
  rememberedPolygonConversion,
  resolutionsFromPreferences,
  type ClassResolutionPreferences,
} from "../utils/classResolutionPreferences";
import {
  getImportIssueSummary,
  groupImportIssueDetails,
  type ScopedIssueRow,
} from "../utils/importIssueSummary";
import {
  collectDroppedSources,
  toCollectedFile,
} from "../utils/dropCollection";
import {
  formatRemainingTime,
  measureUpload,
  transferSummary,
  uploadJobProcessingRatio,
  updateProgressEstimate,
  type ProgressEstimateState,
} from "../utils/uploadProgress";
import {
  coalesceDroppedSources,
  createUploadPlan,
  datasetNameAfterSourceChange,
  datasetNameWithSuffix,
  groupInputFiles,
  groupUploadSources,
  uploadPartitionPreview,
  type UploadSource,
  type UploadSourceDraft,
} from "../utils/uploadGrouping";

// v3 업로드 단계 — 지금 상태에서 읽기만 한다 (고르기 · 전송 · 서버 검사와 클래스 확인).
const UPLOAD_STEPS = ["데이터셋 정보", "파일 전송", "검사 및 클래스 설정"] as const;

// v3 놓는 칸 그림 (specs/design/deep-i-v3/render.cjs cloud) — 놓을 수 있을 때만 보인다.
function UploadArt() {
  return (
    <svg className="upload-art" viewBox="0 0 140 94" width="132" height="89" fill="none" strokeWidth={1.5}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path opacity=".32" d="M18 28h8m-4-4v8M117 21h7m-3-3v7M9 77h13m98 0h9" />
      <circle cx="112" cy="47" r="2" opacity=".4" />
      <path className="upload-art-weak" d="M33 72V18q0-5 6-5h18l10 11h31q6 0 6 6v42" />
      <rect className="upload-art-paper" x="50" y="13" width="42" height="51" rx="4" transform="rotate(11 71 39)" />
      <path d="m55 29 24 5m-26 3 16 4" />
      <path className="upload-art-paper" d="m28 40 5 32q1 6 7 6h57q6 0 7-6l6-32q0-3-5-3H32q-5 0-4 3Z" />
      <path className="upload-art-weak" d="m28 40 5 32q1 6 7 6h57q6 0 7-6l6-32q0-3-5-3H32q-5 0-4 3Z" />
      <path d="M69 67V48m-7 7 7-7 7 7" strokeWidth={2.4} />
    </svg>
  );
}

const ISSUE_LABELS: Record<IssueKind, string> = {
  image_without_label: "라벨 없는 이미지 파일",
  empty_label: "빈 라벨 파일",
  label_without_image: "이미지 없는 라벨 파일",
  broken_image: "깨진 이미지 파일",
  broken_label: "깨진 라벨 파일",
  label_type_mismatch: "프로젝트 라벨 유형과 다른 파일",
  duplicate_skipped: "중복 이미지",
  ignored_file: "사용하지 않은 파일",
  class_conflict: "클래스 오류",
  class_registered: "새 클래스 등록 안내",
  rejected_file: "거부된 파일",
  upload_lock_retry: "잠금 충돌로 재시도",
};

const ISSUE_ORDER = Object.keys(ISSUE_LABELS) as IssueKind[];

interface CompletedDataset {
  id: number;
  name: string;
}

interface UnitTransferState {
  operation: PreparedUploadOperation;
  files: readonly CollectedFile[];
  issues?: ScopedIssueRow[];
  pendingBatch?: {
    index: number;
    batch: PreparedUploadBatch;
  };
}

type LiveProgressStage = "idle" | "preparing" | "transferring" | "processing" | "finishing" | "done";

interface LiveProgress {
  stage: LiveProgressStage;
  imageProcessed: number;
  imageTotal: number;
  processingPercentage?: number;
  etaSeconds: number | null;
}

const EMPTY_LIVE_PROGRESS: LiveProgress = {
  stage: "idle",
  imageProcessed: 0,
  imageTotal: 0,
  etaSeconds: null,
};

const JOB_PHASE_LABELS: Record<string, string> = {
  queued: "서버 접수 대기",
  assembling: "업로드 파일 결합",
  lock_retry_exhausted: "잠금 재시도 실패 · 파일 임시 보관",
  uploading: "업로드 확인",
  collecting: "파일 목록 정리",
  parsing: "라벨 분석",
  storing: "이미지 처리 준비",
  deriving: "이미지 처리",
  thumbnailing: "마무리",
  done: "처리 완료",
};

// 클래스 이름 차이 없이 다각형 변환만 묻는 일시 중지는 "클래스 확인" 이라고 부르지 않는다 (2026-12-07)
function resolutionLabel(plan: ClassResolutionPlan) {
  return plan.mappings?.length || plan.conflicts.length ? "클래스 확인 필요" : "라벨 변환 확인 필요";
}

export function UploadPage() {
  const { active, viewCache } = useWorkspace();
  const canManage = active?.role === "owner";
  const canUpload = canManage || active?.role === "editor";
  const requestedProjectId = useMemo(() => {
    const raw = new URLSearchParams(window.location.search).get("project_id");
    const parsed = raw === null ? Number.NaN : Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }, []);
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  // 방금 고른 것을 바로 올릴 차례인지 — 고르거나 끌어 놓으면 자동으로 올린다 (2026-12-04 사용자)
  const autoStartRef = useRef(false);
  const sourceSequence = useRef(0);
  const progressEstimateRef = useRef<ProgressEstimateState | null>(null);
  // 유닛(=데이터셋)당 영속 매니페스트를 유지해 재시도도 같은 작업으로 수렴시킨다.
  const unitTransfersRef = useRef<Record<string, UnitTransferState>>({});
  const selectionLockedRef = useRef(false);
  const uploadingRef = useRef(false);
  const pauseRequested = useRef(false);
  const [pausing, setPausing] = useState(false);
  const [retryDelay, setRetryDelay] = useState(0);
  const [savedDrafts, setSavedDrafts] = useState<ResumableUpload[]>([]);
  const [transferStats, setTransferStats] = useState<TransferStats | null>(null);
  const submittingResolutionRef = useRef(false);
  const [failedUnitKey, setFailedUnitKey] = useState<string | null>(null);
  const uploadWorkspaceRef = useRef<number | null | undefined>(undefined);
  const datasetNameEditedRef = useRef(false);
  const classResolutionPreferencesRef = useRef<ClassResolutionPreferences>({});
  const [dragging, setDragging] = useState(false);
  // v3: 진행 상황은 펼친 채로 보인다 (접기는 그대로 — 전송 판 왼쪽 아래 · 진행 카드 머리)
  const [trayOpen, setTrayOpen] = useState(true);
  const [datasetName, setDatasetName] = useState("");
  const [sources, setSources] = useState<UploadSource[]>([]);
  const targetsRef = useRef<Record<string, number>>({});
  const committedRef = useRef<CompletedDataset[] | null>(null);
  // 합치기 예약 결과. 응답을 놓쳐도 같은 작업을 다시 기다린다.
  const mergeJobRef = useRef<UploadCommitResult | null>(null);
  const commitUncertainRef = useRef(false);
  const discardedRef = useRef(false);
  const finishingRef = useRef(false);
  const [finishing, setFinishing] = useState(false);
  const [uploadTargets, setUploadTargets] = useState<Record<string, number>>({});
  const [uploadDatasetResults, setUploadDatasetResults] = useState<Record<string, Job>>({});
  const [completedBatchCounts, setCompletedBatchCounts] = useState<Record<string, number>>({});
  const [completedDatasets, setCompletedDatasets] = useState<CompletedDataset[]>([]);
  const [issues, setIssues] = useState<ScopedIssueRow[]>([]);
  const [expandedIssueKind, setExpandedIssueKind] = useState<IssueKind | null>(null);
  const [issueLimit, setIssueLimit] = useState(100);
  const [stats, setStats] = useState({ images: 0, annotations: 0 });
  const [progress, setProgress] = useState({ processed: 0, total: 0, current: "" });
  const [liveProgress, setLiveProgress] = useState<LiveProgress>(EMPTY_LIVE_PROGRESS);
  const [collectionProgress, setCollectionProgress] = useState({
    treePercentage: 0,
    filePercentage: 0,
    filesProcessed: 0,
    filesTotal: 0,
    current: "폴더 트리 검색 시작",
  });
  const [collecting, setCollecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [confirmLabeling, setConfirmLabeling] = useState<boolean | null>(null);
  const askLabeling = done && canUpload && (
    stats.annotations > 0 || Object.values(uploadDatasetResults).some(job => job.has_label_source)
  );
  const needsLabelingChoice = askLabeling && confirmLabeling === null;
  const [error, setError] = useState<string | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [pendingClassResolution, setPendingClassResolution] = useState<ClassResolutionPlan | null>(null);
  const [pendingClassResolutionJobId, setPendingClassResolutionJobId] = useState<number | null>(null);
  // 여러 묶음 업로드에서 지금 클래스를 확인하는 묶음(key) — 미리보기가 이미 끝난 앞 묶음이 아니라 이 묶음을 보이게 한다
  const [pendingClassResolutionUnitKey, setPendingClassResolutionUnitKey] = useState<string | null>(null);
  const [classResolutionBusy, setClassResolutionBusy] = useState(false);
  const [classResolutionError, setClassResolutionError] = useState<string | null>(null);
  const [project, setProject] = useState<UploadProject | null>(null);
  const [projectLoading, setProjectLoading] = useState(true);

  // Normal navigation is blocked during an upload. A session change can
  // still unmount this page while chunks, polls or a merge are pending.
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    folderRef.current?.setAttribute("webkitdirectory", "");
    return () => controller.abort();
  }, []);

  const workspaceId = active?.id;
  useEffect(() => {
    if (!canUpload || !workspaceId) return;
    let active = true;
    if (requestedProjectId === null) {
      setProjectLoading(false);
      setError("프로젝트 목록에서 ‘데이터셋’ 버튼을 눌러 진입하세요.");
      return () => { active = false; };
    }
    const controller = new AbortController();
    void Promise.all([
      getProject(requestedProjectId, "upload-summary"),
      listResumableUploads(requestedProjectId, workspaceId, controller.signal),
    ]).then(([row, drafts]) => {
        if (!active) return;
        setSavedDrafts(drafts);
        setProject(row);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : "프로젝트를 불러오지 못했습니다.");
      })
      .finally(() => {
        if (active) setProjectLoading(false);
      });
    return () => { active = false; controller.abort(); };
  }, [requestedProjectId, workspaceId, canUpload]);

  const { fileCount, selectedImageCount } = useMemo(() => {
    let fileCount = 0;
    let selectedImageCount = 0;
    for (const source of sources) {
      fileCount += source.files.length;
      for (const file of source.files) if (file.kind === "image") selectedImageCount++;
    }
    return { fileCount, selectedImageCount };
  }, [sources]);
  const groups = useMemo(() => groupUploadSources(sources), [sources]);
  const uploadPlan = useMemo(
    () => createUploadPlan(
      groups,
      datasetName,
      project?.datasets.map((dataset) => dataset.name) ?? [],
    ),
    [datasetName, project, groups],
  );
  const uploadableSourceCount = groups.length;
  const partitionPreview = useMemo(
    () => uploadableSourceCount === 1
      ? uploadPartitionPreview(datasetName, selectedImageCount)
      : null,
    [datasetName, selectedImageCount, uploadableSourceCount],
  );
  const completedUploadItemCount = uploadPlan.reduce(
    (count, unit) => count + (uploadDatasetResults[unit.key] ? 1 : 0),
    0,
  );
  const datasetNameMissing = uploadableSourceCount > 0 && !datasetName.trim();
  const hasUploadTargets = Object.keys(uploadTargets).length > 0;
  // 버튼을 누르면 고르는 메뉴 대신 업로드가 시작되는 때 — 이미 고른 것이 있다
  const startsOnClick = hasUploadTargets || sources.length > 0;

  useEffect(() => {
    if (selectionLockedRef.current) return;
    setDatasetName((current) => datasetNameAfterSourceChange(
      current,
      sources,
      datasetNameEditedRef.current,
    ));
  }, [sources]);

  const addSources = (drafts: UploadSourceDraft[]) => {
    if (selectionLockedRef.current) return;
    const nonempty = coalesceDroppedSources(drafts).filter((draft) => draft.files.length > 0);
    if (nonempty.length === 0) return;
    autoStartRef.current = true;
    const nextSources = nonempty.map((draft) => ({
      ...draft,
      key: `${draft.kind}:${sourceSequence.current += 1}`,
    }));
    setSources((current) => {
      const merged = [...current];
      nextSources.forEach((source) => {
        if (source.kind !== "files") {
          merged.push(source);
          return;
        }
        const looseIndex = merged.findIndex((item) => item.kind === "files");
        if (looseIndex === -1) {
          merged.push(source);
          return;
        }
        const loose = merged[looseIndex];
        merged[looseIndex] = {
          ...loose,
          files: [...loose.files, ...source.files],
        };
      });
      return merged;
    });
    setUploadDatasetResults({});
    setTrayOpen(true);
    setDone(false);
    setProgress({ processed: 0, total: 0, current: "" });
    progressEstimateRef.current = null;
    setLiveProgress(EMPTY_LIVE_PROGRESS);
    setError(null);
  };

  const collectInput = (list: FileList | null, folder: boolean) => {
    if (!list) return;
    const collectedFiles = Array.from(list).map((file) => toCollectedFile(
      file,
      folder && file.webkitRelativePath ? file.webkitRelativePath : file.name,
    ));
    addSources(groupInputFiles(collectedFiles, folder ? "folder" : "files"));
  };

  const issueSummary = useMemo(() => getImportIssueSummary(issues), [issues]);
  const expandedIssues = useMemo(
    () => expandedIssueKind === null ? [] : groupImportIssueDetails(issues, expandedIssueKind),
    [issues, expandedIssueKind],
  );
  const completedDatasetNames = useMemo(
    () => new Map(completedDatasets.map((dataset) => [String(dataset.id), dataset.name])),
    [completedDatasets],
  );

  const clearResumeRecords = () => {
    if (project === null) return;
    uploadPlan.forEach((unit) => {
      const targetId = targetsRef.current[unit.key];
      if (targetId !== undefined) {
        clearUploadDatasetTarget(
          project.id,
          uploadPlan.length > 1 ? null : unit.name,
          targetId,
          unitTransfersRef.current[unit.key]?.files ?? unit.batches.flat(),
          uploadWorkspaceRef.current,
        );
      }
      delete unitTransfersRef.current[unit.key];
    });
  };

  useEffect(() => {
    if (!busy && !hasUploadTargets) return;
    const hasDrafts = () => committedRef.current === null && !discardedRef.current
      && mergeJobRef.current === null && !commitUncertainRef.current
      && Object.keys(targetsRef.current).length > 0;
    const onNavigate = (event: Event) => {
      if (discardedRef.current) return;
      if (busy || classResolutionBusy || finishingRef.current) {
        event.preventDefault();
        window.alert("업로드가 진행 중이에요. 일시 정지하거나 처리가 끝난 뒤 이동해 주세요.");
      } else if (hasDrafts() && !window.confirm("전송한 파일은 임시 보관됩니다. 돌아오면 같은 파일이나 폴더를 다시 선택해 주세요. 이동할까요?")) {
        event.preventDefault();
      }
    };
    const onUnload = (event: BeforeUnloadEvent) => {
      if (hasDrafts()) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener("annodock:before-navigate", onNavigate);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("annodock:before-navigate", onNavigate);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [busy, classResolutionBusy, hasUploadTargets]);

  const cancelUpload = async (draft?: ResumableUpload) => {
    if (busy || uploadingRef.current || discardedRef.current || finishingRef.current
      || mergeJobRef.current || commitUncertainRef.current || committedRef.current || classResolutionBusy) return;
    const ids = draft ? [draft.dataset_id] : Object.values(targetsRef.current);
    if (!ids.length || !window.confirm("업로드를 취소하고 서버에 임시 보관된 파일을 삭제할까요?")) return;
    discardedRef.current = true;
    setRetryDelay(0);
    setBusy(true);
    try {
      await discardUploadDatasets(ids, draft ? workspaceId : uploadWorkspaceRef.current);
      invalidateStorageQuotaCache();
      if (draft) {
        setSavedDrafts(rows => rows.filter(row => row.dataset_id !== draft.dataset_id));
        discardedRef.current = false;
      } else {
        clearResumeRecords();
        navigateWithinApp(appHref("/projects"));
      }
    } catch (reason) {
      discardedRef.current = false;
      setError(reason instanceof Error ? reason.message : "업로드를 취소하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  // 이미지만 올린 뒤 클래스를 정한다 — 프로젝트 목록의 "클래스 수정" 창을 그대로 쓴다 (2026-12-07 사용자)
  const [classSettingsProject, setClassSettingsProject] = useState<UploadProject | null>(null);
  const [classSettingsLoading, setClassSettingsLoading] = useState(false);
  const openClassSettings = async () => {
    if (!canManage || project === null || classSettingsLoading) return;
    setClassSettingsLoading(true);
    setError(null);
    try {
      // 올리는 동안 프로젝트가 바뀌었다. 저장은 지금의 updated_at 과 클래스 목록으로 해야 받아들여진다.
      // 화면의 project 는 바꾸지 않는다 — 바꾸면 올리던 화면의 클래스 기준까지 바뀐다.
      setClassSettingsProject(await getProject(project.id, "upload-summary"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "프로젝트를 불러오지 못했습니다.");
    } finally {
      setClassSettingsLoading(false);
    }
  };

  const finishUpload = async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    if (!done || needsLabelingChoice || finishingRef.current || discardedRef.current || committedRef.current !== null) return;
    finishingRef.current = true;
    setFinishing(true);
    setError(null);
    const workspaceId = uploadWorkspaceRef.current;
    try {
      // 묶음이 둘 이상이면 이름을 실어 보낸다 — 서버가 데이터셋 하나로 합친다.
      const name = uploadPlan.length > 1 ? datasetName.trim() : undefined;
      const reserved = mergeJobRef.current ?? await commitUploadDatasets(
        Object.values(targetsRef.current), workspaceId, name, askLabeling && confirmLabeling === true,
      );
      if (signal.aborted) return;
      commitUncertainRef.current = false;
      if (reserved.job_id !== null) {
        mergeJobRef.current = reserved;
        setProgress((current) => ({ ...current, current: `${uploadPlan.length.toLocaleString()}개 항목을 데이터셋 하나로 합치는 중` }));
        try {
          await waitForUploadMerge(reserved, workspaceId, signal);
          if (signal.aborted) return;
        } catch (reason) {
          if (reason instanceof ApiError && reason.detail && typeof reason.detail === "object"
            && "code" in reason.detail && reason.detail.code === "upload_merge_failed") {
            mergeJobRef.current = null;
          }
          throw reason;
        }
      }
      // 합치기가 끝난 뒤에만 채운다 — 그 전에는 초안이라 떠나면 지워져야 한다.
      committedRef.current = reserved.datasets;
      // The background merge may release source files after the upload poll ended.
      if (reserved.job_id !== null) invalidateStorageQuotaCache();
      clearResumeRecords();
      targetsRef.current = {};
      finishingRef.current = false;
      delete viewCache.projects;
      navigateWithinApp(appHref("/projects"));
    } catch (reason) {
      commitUncertainRef.current = isResumableUploadError(reason);
      const message = reason instanceof Error ? reason.message : "업로드에 실패했습니다.";
      setProgress((current) => ({ ...current, current: commitUncertainRef.current || mergeJobRef.current
        ? "업로드 완료 여부 확인 필요" : "업로드 완료 요청 실패" }));
      setError(commitUncertainRef.current || mergeJobRef.current
        ? `${message} 서버에서 처리가 계속될 수 있어요. 업로드 완료를 다시 눌러 확인해 주세요.` : message);
    } finally {
      finishingRef.current = false;
      setFinishing(false);
    }
  };

  const startUpload = async (retry = 0) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    if (!canUpload || uploadingRef.current || discardedRef.current || finishingRef.current) return;
    if (project === null) {
      setError("데이터셋을 추가할 프로젝트가 필요합니다.");
      return;
    }
    if (uploadPlan.length === 0) {
      setError(sources.length > 0
        ? "업로드할 수 있는 파일이 없습니다."
        : "업로드할 파일이나 폴더를 먼저 선택하세요.");
      return;
    }
    if (!datasetName.trim()) {
      setError("데이터셋 이름을 입력하세요.");
      return;
    }
    if (uploadPlan.length > 200) {
      setError("한 번에 올릴 수 있는 폴더·ZIP은 최대 200개입니다.");
      return;
    }
    uploadingRef.current = true;
    pauseRequested.current = false;
    setRetryDelay(0);
    selectionLockedRef.current = true;
    if (uploadWorkspaceRef.current === undefined) {
      uploadWorkspaceRef.current = captureWorkspaceId();
    }
    const workspaceId = uploadWorkspaceRef.current;
    const isResumingPreparedBatch = Object.values(unitTransfersRef.current).some(
      (state) => state.pendingBatch !== undefined,
    );
    setBusy(true);
    setDone(false);
    setConfirmLabeling(null);
    setError(null);
    setCanResume(false);
    setClassResolutionError(null);
    setExpandedIssueKind(null);
    setIssueLimit(100);
    setStats({ images: 0, annotations: 0 });
    setCompletedDatasets([]);
    progressEstimateRef.current = null;

    const targetIds = targetsRef.current;
    const datasetResultsByUnit = { ...uploadDatasetResults };
    const batchCounts = { ...completedBatchCounts };
    const reservedNames = new Set([
      ...project.datasets.map((dataset) => dataset.name),
      ...uploadPlan.map((unit) => unit.name),
    ]);
    const completed: CompletedDataset[] = [];
    const collectedIssues: ScopedIssueRow[] = [];
    const collectedStats = { images: 0, annotations: 0 };
    const { totalBytes, totalImages, batches } = measureUpload(uploadPlan);
    // Only acknowledged payload moves the transfer bar. Preparing sessions
    // and processing images on the server have their own units and clocks.
    let confirmedBytes = 0;
    let confirmedImages = 0;
    let completedBatches = 0;
    for (const unit of uploadPlan) {
      const completedCount = unit.key === failedUnitKey ? 0 : batchCounts[unit.key] ?? 0;
      for (const files of unit.batches.slice(0, completedCount)) {
        const count = batches.get(files)!;
        confirmedBytes += count.bytes;
        confirmedImages += count.images;
        completedBatches++;
      }
    }
    if (!isResumingPreparedBatch) {
      setProgress({ processed: confirmedBytes, total: totalBytes, current: "" });
    }
    setLiveProgress({ ...EMPTY_LIVE_PROGRESS, stage: "preparing" });

    try {
      for (const unit of uploadPlan) {
        signal.throwIfAborted();
        let unitResult = datasetResultsByUnit[unit.key] ?? null;
        const unitFiles = unitTransfersRef.current[unit.key]?.files ?? Object.freeze(unit.batches.flat());
        const resumeDatasetName = uploadPlan.length > 1 ? null : unit.name;
        // A terminal job may have committed part of the dataset. Only an
        // explicit retry may replace that draft, never append another manifest.
        if (failedUnitKey === unit.key) {
          const failedId = targetIds[unit.key];
          try {
            await discardUploadDatasets([failedId], workspaceId);
          } catch {
            throw new Error(`${unit.name} · 실패한 임시 항목을 정리하지 못했어요. 다시 시도해 주세요.`);
          }
          clearUploadDatasetTarget(project.id, resumeDatasetName, failedId, unitFiles, workspaceId);
          delete targetIds[unit.key];
          delete unitTransfersRef.current[unit.key];
          delete batchCounts[unit.key];
          setUploadTargets({ ...targetIds });
          setCompletedBatchCounts({ ...batchCounts });
          setFailedUnitKey(null);
        }
        let targetId = targetIds[unit.key];
        let targetWasResumed = false;
        const createTarget = async () => {
          let createdTargetId: number | undefined;
          let candidateName = unit.name;
          let suffixIndex = 2;
          let duplicateAttempts = 0;
          while (createdTargetId === undefined) {
            signal.throwIfAborted();
            try {
              const created = await createDatasetForUpload(candidateName, project.id, workspaceId);
              createdTargetId = created.id;
              reservedNames.add(created.name);
            } catch (reason: unknown) {
              if (!(reason instanceof ApiError && reason.status === 409
                && reason.detail === "이미 있는 이름입니다.")) throw reason;
              duplicateAttempts += 1;
              if (duplicateAttempts >= 100) {
                throw new Error(`${unit.name}: 중복되지 않는 데이터셋 이름을 만들지 못했습니다.`);
              }
              do {
                candidateName = datasetNameWithSuffix(unit.baseName, suffixIndex);
                suffixIndex += 1;
              } while (reservedNames.has(candidateName));
              reservedNames.add(candidateName);
            }
          }
          rememberUploadDatasetTarget(
            project.id,
            unit.name,
            createdTargetId,
            unitFiles,
            workspaceId,
          );
          targetIds[unit.key] = createdTargetId;
          setUploadTargets({ ...targetIds });
          return createdTargetId;
        };
        if (targetId === undefined) {
          const resumedTargetId = failedUnitKey === unit.key ? null : resumeUploadDatasetTarget(
            project.id,
            resumeDatasetName,
            unitFiles,
            Object.values(targetIds),
            workspaceId,
            savedDrafts,
          );
          if (resumedTargetId !== null) {
            targetId = resumedTargetId;
            targetWasResumed = true;
            targetIds[unit.key] = targetId;
            setUploadTargets({ ...targetIds });
          } else {
            if (failedUnitKey !== unit.key && savedDrafts.some(draft => draft.name === unit.name)
              && !window.confirm(`${unit.name}에 보관된 파일 목록과 다릅니다. 기존 업로드는 보관하고 새로 올릴까요?`)) {
              throw new Error("기존 업로드를 이어 가려면 처음 선택한 폴더나 파일을 다시 선택해 주세요.");
            }
            targetId = await createTarget();
          }
        }

        let transferState: UnitTransferState | undefined = unitTransfersRef.current[unit.key];
        if (unitResult === null) {
          await withUploadBatchRestart(() => targetId, async () => {
            if (transferState === undefined) {
              let operation: PreparedUploadOperation;
              try {
                operation = await beginUploadBatch(targetId, unitFiles, workspaceId, signal);
              } catch (reason: unknown) {
                if (!(
                  targetWasResumed
                  && reason instanceof ApiError
                  && reason.status === 404
                )) throw reason;
                clearUploadDatasetTarget(
                  project.id,
                  resumeDatasetName,
                  targetId,
                  unitFiles,
                  workspaceId,
                );
                targetId = await createTarget();
                operation = await beginUploadBatch(targetId, unitFiles, workspaceId, signal);
              }
              operation.shouldPause = () => pauseRequested.current;
              transferState = {
                operation,
                files: unitFiles,
              };
              unitTransfersRef.current[unit.key] = transferState;
            }
            const batchStartIndex = batchCounts[unit.key] ?? 0;
            // A replayed sealed manifest already has all of its files.
            if (transferState.operation.knownJobId !== null && batchStartIndex < unit.batches.length) {
              for (const files of unit.batches.slice(batchStartIndex)) {
                const count = batches.get(files)!;
                confirmedBytes += count.bytes;
                confirmedImages += count.images;
              }
              completedBatches += unit.batches.length - batchStartIndex;
              batchCounts[unit.key] = unit.batches.length;
              setCompletedBatchCounts({ ...batchCounts });
              setProgress({ processed: confirmedBytes, total: totalBytes, current: `${unit.name} · 서버 처리 확인 중` });
              setLiveProgress({ ...EMPTY_LIVE_PROGRESS, stage: "finishing" });
            }
            const pendingBatches = transferState.operation.knownJobId === null
              ? unit.batches.slice(batchStartIndex)
              : [];
            for (const [pendingIndex, batchFiles] of pendingBatches.entries()) {
              const batchIndex = batchStartIndex + pendingIndex;
              const pendingBatch = transferState.pendingBatch;
              if (pendingBatch && pendingBatch.index !== batchIndex) {
                throw new Error(`${unit.name}: 이어 올릴 전송 배치 순서가 일치하지 않습니다.`);
              }
              let batch = pendingBatch?.batch;
              if (batch === undefined) {
                batch = await prepareUploadBatch(targetId, batchFiles, transferState.operation, ({
                  preparedFiles,
                  totalFiles,
                }) => {
                  setProgress({
                    processed: confirmedBytes,
                    total: totalBytes,
                    current: `${unit.name} · 파일 ${preparedFiles.toLocaleString()} / ${totalFiles.toLocaleString()}개 준비 중`,
                  });
                  setLiveProgress({ ...EMPTY_LIVE_PROGRESS, stage: "preparing" });
                });
                transferState.pendingBatch = { index: batchIndex, batch };
              }
              const count = batches.get(batchFiles)!;
              const repeatedBytes = batch.totalBytes - count.bytes;
              await transferUploadBatch(batch, ({ uploadedBytes, uploadedImages, totalImages: batchImages, currentPath }) => {
                setProgress({
                  processed: confirmedBytes + Math.max(0, uploadedBytes - repeatedBytes),
                  total: totalBytes,
                  current: currentPath,
                });
                setLiveProgress({
                  stage: "transferring",
                  imageProcessed: confirmedImages + Math.max(0, uploadedImages - (batchImages - count.images)),
                  imageTotal: totalImages,
                  etaSeconds: null,
                });
              }, setTransferStats);
              setTransferStats(null);
              transferState.pendingBatch = undefined;
              confirmedBytes += count.bytes;
              confirmedImages += count.images;
              completedBatches += 1;
              batchCounts[unit.key] = (batchCounts[unit.key] ?? 0) + 1;
              setCompletedBatchCounts({ ...batchCounts });
              setProgress({
                processed: confirmedBytes,
                total: totalBytes,
                current: `${unit.name} · 전송 완료`,
              });
            }
            if (transferState.operation.knownJobId === null) {
              // Seal inside the same recovery boundary: a cached transfer can
              // resume directly here after the server has expired its batch.
              setLiveProgress({ ...EMPTY_LIVE_PROGRESS, stage: "finishing" });
              transferState.operation.knownJobId = await completeUploadBatch(transferState.operation);
            }
          }, () => {
            // A new manifest needs every file in this unit, including batches
            // transferred before a later page discovered an expired session.
            const transferredCount = batchCounts[unit.key] ?? 0;
            for (const files of unit.batches.slice(0, transferredCount)) {
              const count = batches.get(files)!;
              confirmedBytes -= count.bytes;
              confirmedImages -= count.images;
            }
            completedBatches -= transferredCount;
            batchCounts[unit.key] = 0;
            setCompletedBatchCounts({ ...batchCounts });
            delete unitTransfersRef.current[unit.key];
            transferState = undefined;
            progressEstimateRef.current = null;
            setProgress({
              processed: confirmedBytes,
              total: totalBytes,
              current: "이전 업로드 기록이 만료되어 새로 시작합니다",
            });
            setLiveProgress({ ...EMPTY_LIVE_PROGRESS, stage: "preparing" });
          });
        }

        if (unitResult === null) {
          if (transferState === undefined) {
            throw new Error(`${unit.name}: 업로드 배치를 복구하지 못했습니다.`);
          }
          const jobId = transferState.operation.knownJobId;
          if (jobId !== null) {
            const activeJobId = jobId;
            const updateJobProgress = (job: Job) => {
              const processingImages = job.phase === "storing" || job.phase === "deriving";
              const estimate = processingImages && job.image_total > 0
                ? updateProgressEstimate(progressEstimateRef.current, {
                  key: `processing:${activeJobId}`,
                  completed: job.image_processed,
                  total: job.image_total,
                  atMs: performance.now(),
                }) : null;
              progressEstimateRef.current = estimate?.state ?? null;
              setLiveProgress({
                stage: processingImages ? "processing" : "finishing",
                imageProcessed: job.image_processed,
                imageTotal: job.image_total,
                processingPercentage: estimate ? Math.floor(uploadJobProcessingRatio(job) * 1000) / 10 : undefined,
                etaSeconds: estimate && job.image_processed < job.image_total ? estimate.remainingSeconds : null,
              });
              setProgress({
                processed: confirmedBytes,
                total: totalBytes,
                current: `${unit.name} · ${JOB_PHASE_LABELS[job.phase] ?? job.phase}`,
              });
            };
            let terminal = await pollUploadJob(activeJobId, updateJobProgress, workspaceId, signal);
            const autoResolvedRevisions = new Set<string>();
            while (terminal.state === "awaiting_class_resolution") {
              if (!terminal.class_resolution) {
                throw new Error(`${unit.name}: 클래스 확인 정보를 불러오지 못했습니다.`);
              }
              const remembered = resolutionsFromPreferences(
                terminal.class_resolution,
                classResolutionPreferencesRef.current,
              );
              const revision = terminal.class_resolution.revision;
              if (remembered === null || autoResolvedRevisions.has(revision)) {
                const pauseLabel = resolutionLabel(terminal.class_resolution);
                setPendingClassResolution(terminal.class_resolution);
                setPendingClassResolutionJobId(activeJobId);
                setPendingClassResolutionUnitKey(unit.key);
                setProgress((current) => ({
                  ...current,
                  current: `${unit.name} · ${pauseLabel}`,
                }));
                progressEstimateRef.current = null;
                setLiveProgress((current) => ({
                  ...current,
                  stage: "finishing",
                  etaSeconds: null,
                }));
                return;
              }
              autoResolvedRevisions.add(revision);
              const actionLabel = terminal.class_resolution.version === undefined
                ? "클래스 목록 다시 확인 중"
                : "이전 선택 자동 적용";
              setProgress((current) => ({
                ...current,
                current: `${unit.name} · ${actionLabel}`,
              }));
              try {
                await resolveJobClassConflicts(activeJobId, { revision, resolutions: remembered }, workspaceId);
              } catch (reason) {
                if (!(reason instanceof ApiError && reason.status === 409)) throw reason;
                // If the same revision still needs input, let the user decide.
                setClassResolutionError(reason.message);
              }
              terminal = await pollUploadJob(activeJobId, updateJobProgress, workspaceId, signal);
            }
            if (terminal.state === "failed" || terminal.datasets.some((detail) => detail.status === "failed")) {
              setFailedUnitKey(unit.key);
              // A finished import with unusable parts still has a file report.
              if (terminal.state === "done") {
                const rejected = await getAllIssues(targetId, workspaceId, signal).catch(() => []);
                for (const issue of rejected) collectedIssues.push({ ...issue, summaryScope: String(targetId) });
              }
              const failure = terminal.phase === "lock_retry_exhausted"
                ? "서버에서 다른 작업과 충돌해 처리가 중단됐어요."
                : "서버에서 데이터셋 처리를 완료하지 못했어요.";
              throw new Error(`${unit.name} · ${failure} 다시 올리면 이 항목의 임시 데이터만 지우고 처음부터 전송합니다.`);
            }
            if (terminal.state !== "done" || !terminal.datasets.length
              || terminal.datasets.some((detail) => detail.status !== "ready")) {
              throw new Error(`${unit.name} · 데이터셋 처리 결과를 확인하지 못했어요. 다시 시도해 주세요.`);
            }
            unitResult = terminal;
            datasetResultsByUnit[unit.key] = terminal;
            setUploadDatasetResults({ ...datasetResultsByUnit });
          }
          setProgress({
            processed: confirmedBytes,
            total: totalBytes,
            current: `${unit.name} · 처리 완료`,
          });
          setLiveProgress({ ...EMPTY_LIVE_PROGRESS, stage: "finishing" });
        }

        const details = unitResult?.datasets ?? [];
        if (!transferState || !details.length) throw new Error(`${unit.name} · 처리 결과가 없습니다.`);
        // A class decision or later unit failure can re-enter this loop.
        // Only fetch issue pages once for each successfully processed unit.
        if (!transferState.issues) {
          const issueRows = await getAllIssues(targetId, workspaceId, signal);
          transferState.issues = issueRows.map((issue) => ({ ...issue, summaryScope: String(targetId) }));
        }
        for (const issue of transferState.issues) collectedIssues.push(issue);
        for (const detail of details) {
          collectedStats.images += detail.image_count;
          collectedStats.annotations += detail.annotation_count;
          completed.push({ id: detail.id, name: detail.name });
        }
        setStats({ ...collectedStats });
        setCompletedDatasets([...completed]);
      }

      setProgress({ processed: totalBytes, total: totalBytes, current: "처리 완료" });
      setLiveProgress((current) => ({
        ...current,
        stage: "done",
        etaSeconds: 0,
      }));
      setDone(true);
    } catch (reason: unknown) {
      setTransferStats(null);
      const resumable = isResumableUploadError(reason);
      setCanResume(resumable);
      if (resumable && !pauseRequested.current && !signal.aborted && Object.keys(targetIds).length > 0) {
        setRetryDelay(Math.min(30, retry ? retry * 2 : 3));
      }
      progressEstimateRef.current = null;
      setLiveProgress((current) => ({
        ...current,
        stage: "idle",
        etaSeconds: null,
      }));
      setProgress((current) => resumable ? ({
        ...current,
        current: "업로드 일시 중지 · 이어 올리기 가능",
      }) : ({
        ...current,
        current: "업로드 중단 · 오류를 확인해 주세요",
      }));
      const message = reason instanceof TypeError && reason.message === "Failed to fetch"
        ? "서버와 연결이 끊어졌습니다."
        : reason instanceof Error ? reason.message : "업로드에 실패했습니다.";
      const completedUnits = Object.keys(datasetResultsByUnit).length;
      const partial = completedUnits > 0
        ? `${completedUnits}개 항목은 완료되었습니다. `
        : resumable && completedBatches > 0
          ? `${completedBatches}개 전송 배치는 서버에 보존되었습니다. 재시도하면 이어서 진행합니다. `
          : "";
      setError(pauseRequested.current && resumable ? null : `${partial}${message}`);
    } finally {
      uploadingRef.current = false;
      setPausing(false);
      setIssues(collectedIssues);
      invalidateStorageQuotaCache();
      if (Object.keys(targetIds).length === 0) {
        selectionLockedRef.current = false;
        uploadWorkspaceRef.current = undefined;
      }
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!retryDelay || busy || !canResume || !hasUploadTargets) return;
    const reconnect = () => {
      if (!pauseRequested.current && (typeof navigator === "undefined" || navigator.onLine !== false)) {
        void startUpload(retryDelay);
      }
    };
    window.addEventListener("online", reconnect);
    const timer = window.setTimeout(reconnect, retryDelay * 1000);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", reconnect);
    };
  }, [retryDelay, busy, canResume, hasUploadTargets]);

  const continueUploadAfterClassResolution = async (
    resolutions: ClassResolutionChoice[],
  ) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    if (pendingClassResolution === null || pendingClassResolutionJobId === null
      || submittingResolutionRef.current || uploadingRef.current || discardedRef.current) return;
    submittingResolutionRef.current = true;
    setClassResolutionBusy(true);
    setClassResolutionError(null);
    try {
      const workspaceId = uploadWorkspaceRef.current;
      try {
        await resolveJobClassConflicts(pendingClassResolutionJobId, {
          revision: pendingClassResolution.revision,
          resolutions,
        }, workspaceId);
        classResolutionPreferencesRef.current = rememberClassResolutions(
          classResolutionPreferencesRef.current, pendingClassResolution, resolutions,
        );
      } catch (reason) {
        if (!(reason instanceof ApiError && reason.status === 409) && !isResumableUploadError(reason)) throw reason;
        // The POST can succeed even when its response never arrives. Re-read
        // the job before asking for the same choices or persisting preferences.
        const current = await getJob(pendingClassResolutionJobId, workspaceId, signal);
        if (current.state === "awaiting_class_resolution") {
          if (!current.class_resolution || current.class_resolution.revision === pendingClassResolution.revision) throw reason;
          setPendingClassResolution(current.class_resolution);
          setClassResolutionError("클래스 정보가 바뀌었어요. 새 목록에서 다시 선택해 주세요.");
          return;
        }
      }
      setPendingClassResolution(null);
      setPendingClassResolutionJobId(null);
      setPendingClassResolutionUnitKey(null);
      setProgress((current) => ({
        ...current,
        current: "선택 적용 완료 · 처리 재개",
      }));
      progressEstimateRef.current = null;
      void startUpload();
    } catch (reason: unknown) {
      setClassResolutionError(
        reason instanceof Error
          ? reason.message
          : "선택을 적용하지 못했습니다.",
      );
    } finally {
      submittingResolutionRef.current = false;
      setClassResolutionBusy(false);
    }
  };

  const commitUnconfirmed = mergeJobRef.current !== null || commitUncertainRef.current;
  const transfer = liveProgress.stage === "transferring" ? transferStats : null;
  const speed = transfer?.bytesPerSecond;
  const summary = transferSummary(progress.processed, progress.total, transfer?.etaBytesPerSecond);
  const percentage = done ? 100 : summary.percentage;
  const percentageLabel = !done && summary.complete ? "전송 완료" : `${percentage}%`;
  const activeProgressLabel = progress.current || (done ? "처리 완료" : "업로드 준비 중…");
  const receivedLabel = hasUploadTargets && !done && progress.total > 0
    ? `서버 수신 확인 ${formatBytes(progress.processed)} / ${formatBytes(progress.total)}`
    : null;
  const processing = liveProgress.stage === "processing";
  const imageProgressLabel = liveProgress.imageTotal > 0 && (processing || liveProgress.stage === "transferring")
    ? `이미지 ${liveProgress.imageTotal.toLocaleString()}장 중 ${liveProgress.imageProcessed.toLocaleString()}장 ${processing ? "처리" : "전송"}`
    : processing ? "서버에서 이미지 수 확인 중…" : null;
  const processingPercentage = processing ? liveProgress.processingPercentage : undefined;
  const transferNotice = !transfer ? null : transfer.retryInSeconds > 0
    ? `${transfer.retryInSeconds}초 후 다시 시도합니다.`
    : transfer.stalled ? "전송 확인이 지연되고 있습니다. 30초간 진행이 없으면 자동으로 재시도합니다." : null;
  const rateLabel = !transfer || transferNotice || summary.complete || pausing ? null
    : !speed ? "속도 측정 중" : speed < 1024 ? `${Math.ceil(speed)} B/s`
    : speed < 1024 * 100 ? `${(speed / 1024).toFixed(1)} KB/s` : `${(speed / 1024 ** 2).toFixed(2)} MB/s`;
  const etaLabel = transferNotice || pausing ? null
    : transfer && !summary.complete ? `전송 남은 시간 ${formatRemainingTime(summary.etaSeconds)}`
    : processing && liveProgress.etaSeconds !== null ? `서버 처리 남은 시간 ${formatRemainingTime(liveProgress.etaSeconds)}`
    : null;
  const trayTitle = pendingClassResolution ? resolutionLabel(pendingClassResolution)
    : done ? "업로드 완료" : retryDelay > 0 ? "자동 재시도 대기 중"
    : canResume ? "일시 정지" : !busy ? "업로드 준비"
    : processing || liveProgress.stage === "finishing" ? "서버 처리 중"
    : pausing ? "일시 정지 중" : transfer ? "파일 전송 중" : "전송 준비 중";
  // v3 단계: 0 고르기 · 1 전송 · 2 서버 검사 · 클래스 확인 · 끝 — 상태에서 읽기만 한다
  const uploadStep = done || pendingClassResolution !== null || processing || liveProgress.stage === "finishing" ? 2
    : busy || collecting || hasUploadTargets ? 1 : 0;
  // 올릴 곳이 정해진 뒤의 전송(멈춤 · 재시도 대기 포함)은 왼쪽 카드 전체가 v3 05 전송 판이다
  const transferring = uploadStep === 1 && hasUploadTargets && !collecting;
  const nameLocked = project === null
    || busy || finishing || commitUnconfirmed
    || pendingClassResolution !== null
    || (hasUploadTargets && uploadableSourceCount <= 1);
  // v3 05 세 칸 — 지금 계산하는 값을 수치와 단위로 나눠 보인다 (계산 중이면 지금 글)
  const rateParts = rateLabel && /^\d/.test(rateLabel) ? rateLabel.split(" ") : null;
  const transferEta = transferNotice || pausing ? null
    : transfer && !summary.complete ? formatRemainingTime(summary.etaSeconds) : null;
  const transferNote = transferNotice
    ?? (retryDelay > 0 ? "연결이 복구되면 자동으로 이어 올립니다."
      : busy ? "업로드가 진행 중이에요. 일시 정지하거나 처리가 끝난 뒤 이동해 주세요." : null);
  // 끌어다 놓으라는 말 · 화살표는 놓은 것을 받을 수 있을 때만 보인다 (2026-12-04 사용자 — 올리는 중 · 끝난 뒤에는 이상하다)
  const acceptsDrop = !collecting && pendingClassResolution === null && !busy && !done && !hasUploadTargets;
  // 전송 판은 자기 제목이 있고, 3단계 상태 줄은 위 결과 카드가 말한다 — 같은 말을 두 번 쓰지 않는다
  const dropTitle = transferring || uploadStep === 2 ? null : acceptsDrop
    ? "파일 · 폴더 · zip 을 끌어다 놓으세요"
    : collecting
      ? "파일을 읽는 중"
      : pendingClassResolution
        ? resolutionLabel(pendingClassResolution)
        : busy || done
          // 올리는 중 · 끝난 뒤에는 아래 버튼("처리 중…" · "업로드 완료")이 말해 준다 — 제목을 또 쓰지 않는다 (2026-12-04 사용자)
          ? null
          : retryDelay > 0 ? "자동 재시도 대기 중" : canResume ? "업로드 일시 정지" : "업로드 중단";

  // 고른 것이 들어오면 바로 올린다. 이름이 비면(항목이 여럿) 사용자가 채운 뒤 버튼으로 시작한다.
  useEffect(() => {
    if (!autoStartRef.current || collecting) return;
    // 이름 자동 채움이 끝난 다음 차례에 시작한다
    if (datasetNameAfterSourceChange(datasetName, sources, datasetNameEditedRef.current) !== datasetName) return;
    autoStartRef.current = false;
    if (uploadPlan.length === 0 || uploadPlan.length > 200) {
      // 올릴 수 없는 선택은 비워서 다시 고를 수 있게 한다
      setSources([]);
      setError(uploadPlan.length === 0
        ? "업로드할 수 있는 파일이 없습니다."
        : "한 번에 올릴 수 있는 폴더·ZIP은 최대 200개입니다.");
      return;
    }
    if (datasetName.trim()) void startUpload();
  }, [sources, datasetName, collecting]);

  const pendingUnit = pendingClassResolution
    ? uploadPlan.find((unit) => unit.key === pendingClassResolutionUnitKey) ?? null : null;
  const pendingUnitFiles = useMemo(() => pendingUnit?.batches.flat() ?? null, [pendingUnit]);
  // 전송 판 · 미리보기의 그림 — 고른 첫 이미지 파일을 이 탭 안에서만 보인다 (서버에 묻지 않는다).
  // 클래스 확인 중에는 그 묶음의 파일에서만 고른다.
  const previewFile = useMemo(
    () => (pendingUnitFiles ?? sources.flatMap((source) => source.files)).find((file) => file.kind === "image")?.file ?? null,
    [sources, pendingUnitFiles],
  );
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!previewFile) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(previewFile);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [previewFile]);

  if (!canUpload) return <AppShell active="projects" breadcrumb="데이터셋 추가"><p className="banner-info">업로드 권한을 확인해 주세요.</p></AppShell>;

  // 이름을 고칠 수 없는 전송 · 검사 단계에서는 입력 칸을 접는다
  const fieldsShown = !((transferring || uploadStep === 2) && nameLocked);
  // 검사 결과 카드는 올리기 시작한 뒤부터 (v3 04 는 고르는 칸만 있다)
  const showResult = uploadStep === 2 || issueSummary.total > 0 || stats.images > 0;

  // 놓는 칸 — 고르기 · 모으기 · 전송 판 · 진행 · 단추 줄. 3단계에서는 검사 결과 카드 맨 아래 상태 줄이 된다 (v3 06)
  const dropZone = (
    <>
          <div
            className={`drop-zone${dragging ? " is-dragging" : ""}${collecting ? " is-collecting" : ""}${busy || done ? " is-progressing" : ""}${transferring ? " is-transfer" : ""}`}
            onDragEnter={(event) => { event.preventDefault(); setDragging(true); }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (busy || collecting || hasUploadTargets) return;
              if (project === null) {
                setError(projectLoading
                  ? "프로젝트를 불러오는 중입니다. 잠시 후 다시 놓아 주세요."
                  : "데이터셋을 추가할 프로젝트가 필요합니다.");
                return;
              }
              setCollecting(true);
              setDone(false);
              setCollectionProgress({
                treePercentage: 0,
                filePercentage: 0,
                filesProcessed: 0,
                filesTotal: 0,
                current: "폴더 트리 검색 시작",
              });
              setError(null);
              void collectDroppedSources(event.dataTransfer, setCollectionProgress)
                .then(addSources)
                .catch((reason: unknown) => {
                  setError(reason instanceof Error ? reason.message : "파일을 읽지 못했습니다.");
                })
                .finally(() => setCollecting(false));
            }}
          >
            {acceptsDrop ? <UploadArt /> : null}
            {dropTitle ? <strong>{dropTitle}</strong> : null}
            {acceptsDrop ? <p className="drop-zone-sub">이미지와 라벨 파일을 함께 올릴 수 있습니다.</p> : null}
            {transferring ? (
              // v3 05 전송 판 — 값은 지금 계산하는 것만 쓴다
              <div className="upload-transfer">
                <div className="upload-transfer-head">
                  <div>
                    <p className="kicker" aria-hidden="true">File transfer</p>
                    <h2 id="upload-transfer-title">{trayTitle}</h2>
                  </div>
                  <strong className="upload-transfer-percent">
                    {!done && summary.complete ? percentageLabel : <>{percentage}<small>%</small></>}
                  </strong>
                </div>
                <span className="bar upload-transfer-bar" role="progressbar" aria-label="파일 전송률"
                  aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}>
                  <i style={{ width: `${percentage}%` }} />
                </span>
                <div className="upload-transfer-received">
                  <span>서버 수신 확인</span>
                  <span><b>{formatBytes(progress.processed)}</b> / {formatBytes(progress.total)}</span>
                </div>
                {trayOpen ? (
                  <div className="upload-transfer-details" id="upload-transfer-details">
                    <dl className="upload-transfer-metrics">
                      <div>
                        <dt>전송한 이미지</dt>
                        <dd>{liveProgress.imageTotal > 0
                          ? <>{liveProgress.imageProcessed.toLocaleString()}<small> / {liveProgress.imageTotal.toLocaleString()}장</small></>
                          : "—"}</dd>
                      </div>
                      <div>
                        <dt>전송 속도</dt>
                        <dd>{rateParts ? <>{rateParts[0]}<small> {rateParts[1]}</small></> : rateLabel ?? "—"}</dd>
                      </div>
                      {/* 준비 · 멈춤 · 지연 중에는 시계를 보이지 않는다 (지금 규칙) */}
                      {transferEta ? (
                        <div>
                          <dt>전송 남은 시간</dt>
                          <dd className="is-accent">{transferEta}</dd>
                        </div>
                      ) : null}
                    </dl>
                    <div className="upload-transfer-dataset">
                      {previewUrl ? <img src={previewUrl} alt="" /> : <span className="icon-tile"><Icon name="folder" size={22} /></span>}
                      <div>
                        <strong>{datasetName || "—"}</strong>
                        <span>{project ? `${project.name} / ` : ""}{uploadableSourceCount.toLocaleString()}개 항목 · {fileCount.toLocaleString()}개 파일</span>
                      </div>
                    </div>
                    {transferNote ? <p className="note" role="status"><Icon name="info" size={18} />{transferNote}</p> : null}
                  </div>
                ) : null}
              </div>
            ) : collecting ? (
              <div className="drop-live-progress">
                <div className="drop-progress-stage">
                  <div className="drop-live-progress-copy">
                    <span>폴더 트리 검색</span>
                    <strong className="mono">{collectionProgress.treePercentage}%</strong>
                  </div>
                  <span
                    className="bar"
                    role="progressbar"
                    aria-label="폴더 트리 검색 진행률"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={collectionProgress.treePercentage}
                  >
                    <i style={{ width: `${collectionProgress.treePercentage}%` }} />
                  </span>
                </div>
                <div className="drop-progress-stage">
                  <div className="drop-live-progress-copy">
                    <span>실제 파일 읽기</span>
                    <strong className="mono">{collectionProgress.filePercentage}%</strong>
                  </div>
                  <span
                    className="bar"
                    role="progressbar"
                    aria-label="실제 파일 읽기 진행률"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={collectionProgress.filePercentage}
                  >
                    <i style={{ width: `${collectionProgress.filePercentage}%` }} />
                  </span>
                </div>
                <span className="drop-live-progress-current">
                  {collectionProgress.current}
                  {collectionProgress.filesTotal > 0
                    ? ` · ${collectionProgress.filesProcessed.toLocaleString()}/${collectionProgress.filesTotal.toLocaleString()}개`
                    : ""}
                </span>
              </div>
            ) : busy || done ? (
              <div className="drop-live-progress">
                <div className="drop-live-progress-copy">
                  <span>{done ? activeProgressLabel : receivedLabel ?? "파일 전송"}</span>
                  <strong className="mono">{percentageLabel}</strong>
                </div>
                <span
                  className="bar"
                  role="progressbar"
                  aria-label={done ? "업로드 진행률" : "파일 전송률"}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percentage}
                >
                  <i style={{ width: `${percentage}%` }} />
                </span>
                {!done && (
                  <div className="upload-progress-detail">
                    <span title={activeProgressLabel}>{activeProgressLabel}</span>
                    {rateLabel && transfer ? (
                      <strong className="mono" title={`동시 요청 ${transfer.active}개 · 현재 한도 ${transfer.limit}개`}>{rateLabel}</strong>
                    ) : processingPercentage !== undefined ? <strong className="mono">{processingPercentage}%</strong> : null}
                  </div>
                )}
                {processingPercentage !== undefined && (
                  <span className="bar" role="progressbar" aria-label="서버 이미지 처리율"
                    aria-valuemin={0} aria-valuemax={100} aria-valuenow={processingPercentage}>
                    <i style={{ width: `${processingPercentage}%` }} />
                  </span>
                )}
                {imageProgressLabel || etaLabel ? (
                  <div className="upload-progress-detail" aria-live="polite">
                    <span>{imageProgressLabel}</span>
                    <strong>{etaLabel}</strong>
                  </div>
                ) : null}
              </div>
            ) : (
              <span>
                {project ? `${project.label_type === "polygon" ? "YOLO / COCO / LabelMe" : "YOLO / COCO / VOC / LabelMe"} 자동 감지 · ` : ""}{uploadableSourceCount.toLocaleString()}개 항목 · {fileCount.toLocaleString()}개 파일 선택됨
              </span>
            )}
            {!transferring && !busy && receivedLabel ? <span className="hint">{receivedLabel}</span> : null}
            {!transferring && transferNotice ? <span role="status">{transferNotice}</span> : null}
            {!transferring && retryDelay > 0 ? <span role="status">연결이 복구되면 자동으로 이어 올립니다.</span> : null}
            {askLabeling ? (
              <div className="upload-labeling-choice">
                <span id="upload-labeling-question">
                  {uploadPlan.length === 1 && completedDatasets.length > 1
                    ? `데이터셋 ${completedDatasets.length.toLocaleString()}개 모두 라벨링이 끝났나요?`
                    : "라벨링이 끝났나요?"}
                </span>
                <div className="seg" role="group" aria-labelledby="upload-labeling-question">
                  <button type="button" className="seg-opt" disabled={finishing || commitUnconfirmed}
                    aria-pressed={confirmLabeling === false} onClick={() => setConfirmLabeling(false)}>진행 중</button>
                  <button type="button" className="seg-opt" disabled={finishing || commitUnconfirmed}
                    aria-pressed={confirmLabeling === true} onClick={() => setConfirmLabeling(true)}>완료</button>
                </div>
              </div>
            ) : null}
            {/* 다 올린 뒤에는 "업로드 완료" 가 된다 — 누르면 프로젝트로 돌아간다 (2026-12-04 사용자) */}
            <div className="drop-actions">
              {transferring ? (
                <button className="upload-transfer-toggle" type="button" aria-expanded={trayOpen}
                  aria-controls="upload-transfer-details" onClick={() => setTrayOpen((current) => !current)}>
                  {trayOpen ? "진행 창 접기" : "진행 창 펼치기"}
                  <Icon name={trayOpen ? "chevron-down" : "chevron-up"} size={16} />
                </button>
              ) : null}
              {hasUploadTargets && (retryDelay > 0 || (busy && ["preparing", "transferring"].includes(liveProgress.stage))) ? (
                <button type="button" className="btn btn-secondary" disabled={pausing} onClick={() => {
                  pauseRequested.current = true;
                  setPausing(busy);
                  setRetryDelay(0);
                }}>{pausing ? "전송 중인 요청 마치는 중…" : retryDelay > 0 ? "자동 재시도 중지" : "일시 정지"}</button>
              ) : null}
              {hasUploadTargets && !done && !busy && !finishing && !commitUnconfirmed && !classResolutionBusy ? (
                <button type="button" className="btn btn-danger" onClick={() => void cancelUpload()}>업로드 취소</button>
              ) : null}
              {done ? (
                <>
                  {/* 끝난 뒤에도 공개 전에는 올린 것을 지울 수 있다 — 같은 단추 줄 왼쪽 (v3 에는 없는 지금 동작) */}
                  {!busy && !finishing && !commitUnconfirmed && !classSettingsLoading && !classSettingsProject ? (
                    <button type="button" className="btn btn-secondary drop-action-start" onClick={() => void cancelUpload()}>업로드 취소</button>
                  ) : null}
                  {/* 라벨이 함께 올라온 업로드는 클래스가 이미 정해져 있다. */}
                  {canManage && stats.annotations === 0 ? (
                    <button className="btn btn-secondary" type="button" disabled={finishing || commitUnconfirmed || classSettingsLoading} aria-busy={classSettingsLoading} onClick={() => void openClassSettings()}>클래스 설정</button>
                  ) : null}
                  {/* 클래스를 정하는 동안에는 공개하지 않는다 — 창 뒤의 버튼도 키보드로는 눌린다 */}
                  <button className="btn btn-primary" type="button" disabled={needsLabelingChoice || finishing || classSettingsLoading || classSettingsProject !== null} aria-busy={finishing} onClick={() => void finishUpload()}>업로드 완료</button>
                </>
              ) : !startsOnClick ? (
                // 브라우저의 파일 창은 파일과 폴더를 한 번에 고르게 하지 못해서 둘로 나눈다 — 고르면 바로 올린다 (2026-12-04 사용자 · v3 두 단추)
                <>
                  <button className="btn btn-primary" type="button" disabled={project === null || busy || collecting}
                    onClick={() => fileRef.current?.click()}>
                    <Icon name="upload" size={18} />파일 · ZIP 선택
                  </button>
                  <button className="btn btn-secondary" type="button" disabled={project === null || busy || collecting}
                    onClick={() => folderRef.current?.click()}>
                    <Icon name="folder-up" size={18} />폴더 선택
                  </button>
                </>
              ) : pendingClassResolution ? null : (
                // 여럿을 고르고 이름을 기다릴 때 시작 · 멈춘 전송을 이어 가기 · 올리는 동안은 꺼진 "처리 중…"
                // (클래스 확인 중에는 위 클래스 표의 단추가 이어 간다 — 꺼진 단추를 또 두지 않는다)
                <button
                  className="btn btn-primary"
                  type="button"
                  disabled={
                    project === null
                    || busy
                    || collecting
                    || pendingClassResolution !== null
                  }
                  onClick={() => void startUpload()}
                >
                  {busy
                    ? "처리 중…"
                    : hasUploadTargets
                      ? failedUnitKey !== null ? "실패 항목 다시 올리기" : canResume ? "이어 올리기" : "다시 시도"
                      : "업로드 시작"}
                </button>
              )}
            </div>
          </div>
    </>
  );
  const errorLine = error ? <p className="class-rename-error" role="alert">{error}</p> : null;

  // 3단계(검사 · 클래스 확인)에서는 검사 결과가 먼저 온다 (v3 06)
  // 집계는 서버가 이미지 · 라벨을 넣은 뒤에 정해진다 — 아직 하나도 안 끝났으면(클래스 확인 대기 등) 0 대신 "—"
  // 클래스 확인 중인 묶음은 아직 하나도 넣지 않았다 — 앞 묶음들의 합계를 이 묶음 수치처럼 보이지 않는다
  const countsPending = uploadStep === 2 && !done && (stats.images === 0 || pendingClassResolution !== null);
  const resultCard = showResult ? (
<section className="card card-pad upload-result-card" aria-labelledby="upload-result-title">
          <div className="sec">
            <span className="sec-num">01</span><h2 id="upload-result-title">검사 결과</h2>
            {done ? <span className="tag tag-ok"><span className="dot" />검사 완료</span> : null}
          </div>
          <div className="upload-stats">
            <div><span>유효 이미지</span><strong className={countsPending ? "is-pending" : undefined}>{countsPending ? "—" : <>{stats.images.toLocaleString()}<small>장</small></>}</strong></div>
            <div><span>라벨</span><strong className={countsPending ? "is-pending" : undefined}>{countsPending ? "—" : <>{stats.annotations.toLocaleString()}<small>개</small></>}</strong></div>
            <div><span>확인 필요</span><strong className={countsPending ? "is-pending" : `issue-total${issueSummary.total === 0 ? " is-clear" : ""}`}>{countsPending ? "—" : <>{issueSummary.total.toLocaleString()}<small>건</small></>}</strong></div>
          </div>
          {/* 검사 문제는 01 검사 결과에 딸린다 — 집계 전에는 "없습니다" 를 미리 말하지 않는다 */}
          {countsPending ? null : (
          <div className="issue-list">
            {/* 건수가 있는 종류만 보인다 — 12가지를 늘 0 으로 늘어놓지 않는다 (2026-12-18 사용자) */}
            {issueSummary.counts.size === 0 ? <p className="issue-empty">확인할 항목이 없습니다.</p> : null}
            {ISSUE_ORDER.filter((kind) => issueSummary.counts.has(kind)).map((kind) => {
              const expanded = expandedIssueKind === kind && expandedIssues.length > 0;
              const triggerId = `upload-issue-trigger-${kind}`;
              const detailsId = `upload-issue-details-${kind}`;
              return (
                <div className={`issue-group${expanded ? " is-expanded" : ""}`} key={kind}>
                  <button
                    className="issue-row"
                    type="button"
                    id={triggerId}
                    aria-expanded={expanded}
                    aria-controls={detailsId}
                    onClick={() => {
                      setIssueLimit(100);
                      setExpandedIssueKind(expanded ? null : kind);
                    }}
                  >
                    <span>{ISSUE_LABELS[kind]}</span>
                    <span className="mono">{issueSummary.counts.get(kind) ?? 0}</span>
                    <Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
                  </button>
                  <div
                    className="issue-details"
                    id={detailsId}
                    role="region"
                    aria-labelledby={triggerId}
                    hidden={!expanded}
                  >
                    {expanded && expandedIssues.slice(0, issueLimit).map((group) => {
                      const scopedDatasetName = group.summaryScope
                        ? completedDatasetNames.get(group.summaryScope)
                        : undefined;
                      return (
                        <div className="issue-detail-group" key={group.key}>
                          <div className="issue-detail-heading">
                            {completedDatasets.length > 1 && scopedDatasetName ? (
                              <span className="tag tag-neutral">항목 {scopedDatasetName}</span>
                            ) : null}
                            <span className="issue-detail-caption">파일 경로</span>
                            <span className="issue-detail-path mono">{group.path}</span>
                          </div>
                          <ul className="issue-detail-reasons">
                            {group.details.map((detail) => (
                              <li key={`${group.key}\u0000${detail}`}>{detail}</li>
                            ))}
                          </ul>
                        </div>
                      );
                    })}
                    {expanded && expandedIssues.length > issueLimit ? (
                      <button className="btn btn-ghost btn-sm" type="button" onClick={() => setIssueLimit((limit) => limit + 100)}>
                        더 보기 ({issueLimit.toLocaleString()} / {expandedIssues.length.toLocaleString()})
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          )}
          {pendingClassResolution && pendingClassResolutionJobId !== null ? <>
            <div className="sec upload-class-sec">
              <span className="sec-num">02</span><h2>클래스 설정</h2>
              {pendingClassResolution.uploaded_classes ? <span className="upload-sec-note">업로드 클래스 {pendingClassResolution.uploaded_classes.length.toLocaleString()}개</span> : null}
            </div>
            <ClassConflictResolutionPanel
              key={pendingClassResolution.revision}
              jobId={pendingClassResolutionJobId}
              plan={pendingClassResolution}
              initialChoices={choicesWithRememberedPreferences(
                pendingClassResolution,
                classResolutionPreferencesRef.current,
              )}
              initialPolygonChoice={rememberedPolygonConversion(
                classResolutionPreferencesRef.current,
              )}
              busy={classResolutionBusy}
              error={classResolutionError}
              actionsStart={hasUploadTargets && !busy && !finishing && !commitUnconfirmed && !classResolutionBusy ? (
                <button type="button" className="btn btn-danger" onClick={() => void cancelUpload()}>업로드 취소</button>
              ) : null}
              onSubmit={(resolutions) => void continueUploadAfterClassResolution(resolutions)}
            />
          </> : null}
          {/* 3단계 상태 줄 — 클래스 확인 중에는 위 클래스 표의 단추 줄이 대신한다 (단추 줄은 하나) */}
          {uploadStep === 2 ? pendingClassResolution ? errorLine : <div className="upload-result-footer">{dropZone}{errorLine}</div> : null}
        </section>
  ) : null;

  return (
    <>
      <AppShell active="projects" mainClassName="upload-page">
        <header className="page-head">
          <div>
            <p className="kicker" aria-hidden="true">Dataset upload</p>
            <h1>데이터셋 추가</h1>
          </div>
          <div className="page-head-actions">
            <a className="btn btn-ghost" onClick={followAppLink} href={appHref("/projects")}>
              <Icon name="chevron-left" size={18} />프로젝트로 돌아가기
            </a>
          </div>
        </header>
        <ol className="card upload-steps" aria-label="업로드 단계">
          {UPLOAD_STEPS.map((label, index) => (
            <li key={label} className={index < uploadStep ? "is-done" : index === uploadStep ? "is-current" : undefined}
              aria-current={index === uploadStep ? "step" : undefined}>
              <span className="upload-step-mark" aria-hidden="true">
                {index < uploadStep ? <Icon name="check" size={14} strokeWidth={2.6} /> : index + 1}
              </span>
              {label}
            </li>
          ))}
        </ol>
        <div className="upload-layout">
        <div className="upload-main">
        {/* 파일 · 폴더 창 — 단계와 상관없이 늘 이 자리 (폴더 창 속성은 처음 한 번만 붙는다) */}
        {/* 숨은 입력은 Tab 에서 뺀다 — 두 고르기 단추가 연다 */}
        <input ref={fileRef} className="sr-only" type="file" multiple tabIndex={-1} disabled={busy || collecting || hasUploadTargets} accept="image/*,.zip,.txt,.json,.xml,.yaml,.yml" onChange={(event) => { collectInput(event.target.files, false); event.target.value = ""; }} />
        <input ref={folderRef} className="sr-only" type="file" multiple tabIndex={-1} disabled={busy || collecting || hasUploadTargets} onChange={(event) => { collectInput(event.target.files, true); event.target.value = ""; }} />
        {uploadStep === 2 ? resultCard : null}
        {!hasUploadTargets && !busy && savedDrafts.length > 0 ? (
          <section className="card upload-drafts">
            <strong>이어 올릴 수 있는 업로드</strong>
            <span>아래에서 처음과 같은 폴더나 파일을 선택하면 서버에 저장된 부분을 확인하고 이어 올립니다.</span>
            {savedDrafts.map(draft => (
              <div key={draft.batch_id}>
                <span><b>{draft.name}</b> · {formatBytes(draft.received_bytes)} / {formatBytes(draft.total_size)}
                  {" · "}{draft.file_count.toLocaleString()}개 파일 · {new Date(draft.expires_at).toLocaleString("ko-KR")} 만료 예정</span>
                <button type="button" className="btn btn-secondary" disabled={collecting} onClick={() => void cancelUpload(draft)}>임시 파일 삭제</button>
              </div>
            ))}
          </section>
        ) : null}
        {/* 전송 중에는 카드가 전송 판이 되고(v3 05), 3단계에서는 결과 카드 하나만 남는다(v3 06).
            이름을 고칠 수 있을 때(여럿을 올리다 멈춤 등)만 입력 칸이 남는다 */}
        {uploadStep === 2 && !fieldsShown ? null : (
        <section className={`card card-pad upload-source-card${transferring ? " is-transfer" : ""}`}
          aria-labelledby={transferring ? "upload-transfer-title" : "upload-info-title"}>
          {fieldsShown ? <>
          <div className="sec"><span className="sec-num">01</span><h2 id="upload-info-title">데이터셋 정보</h2></div>
          <div className="two-field-grid">
            <div className="field">
              <label htmlFor="project-name">프로젝트</label>
              <div className="upload-project-input">
                <Icon name="folder" size={17} />
                <input
                  className="input"
                  id="project-name"
                  value={projectLoading ? "불러오는 중…" : project?.name ?? ""}
                  disabled
                  readOnly
                />
                <Icon name="lock" size={17} />
              </div>
              <span className="hint">현재 프로젝트 · 변경할 수 없습니다.</span>
            </div>
            <div className="field">
              <label htmlFor="dataset-name">데이터셋 이름</label>
              <input
                className={`input${datasetNameMissing ? " is-error" : ""}`}
                id="dataset-name"
                value={datasetName}
                maxLength={255}
                aria-invalid={datasetNameMissing}
                aria-describedby="dataset-name-hint"
                disabled={nameLocked}
                placeholder="데이터셋 이름 입력"
                onChange={(event) => {
                  datasetNameEditedRef.current = true;
                  setDatasetName(event.target.value);
                  setError((current) => (
                    current === "데이터셋 이름을 입력하세요." ? null : current
                  ));
                }}
              />
              <span
                className={datasetNameMissing ? "error-text" : "hint"}
                id="dataset-name-hint"
              >
                {datasetNameMissing
                  ? "데이터셋 이름을 입력해야 업로드를 시작할 수 있습니다."
                  : uploadableSourceCount > 200
                  ? "한 번에 올릴 수 있는 항목은 최대 200개입니다."
                  : uploadableSourceCount > 1
                    ? `${uploadableSourceCount.toLocaleString()}개 항목을 데이터셋 하나로 올립니다.`
                    : "선택한 항목을 이 데이터셋으로 업로드합니다."}
              </span>
              {uploadableSourceCount > 1 ? null : (
                <span className="hint upload-partition-hint">
                  데이터셋당 최대 5,000장 · 5,000장 초과 시 자동 분할
                  {partitionPreview
                    ? ` · ${partitionPreview.imageCount.toLocaleString()}장을 ${partitionPreview.partCount.toLocaleString()}개 데이터셋으로 자동 분할 (${partitionPreview.sizes.map((size, index) => `${partitionPreview.names[index]} ${size.toLocaleString()}장`).join(" · ")})`
                    : " · ZIP은 서버에서 이미지 수를 확인한 뒤 분할합니다."}
                </span>
              )}
            </div>
          </div>
          <hr className="hr upload-divider" />
          <div className="sec">
            <span className="sec-num">02</span><h2>업로드 파일</h2>
            <span className="upload-sec-note">이미지 · 라벨 · ZIP</span>
          </div>
          </> : null}
          {uploadStep === 2 ? null : <>{dropZone}{errorLine}</>}
        </section>
        )}

        {uploadStep === 2 ? null : resultCard}
        </div>

        <div className="upload-side">
        {uploadStep === 0 ? (
          <section className="card card-pad upload-guide" aria-labelledby="upload-guide-title">
            <h2 className="upload-side-title" id="upload-guide-title">업로드 안내</h2>
            <ul className="upload-guide-list">
              <li><span className="icon-tile"><Icon name="folder" size={19} /></span>
                <div><h3>지원 형식</h3><p>이미지와 라벨 파일, ZIP 압축 파일을 지원합니다.</p></div></li>
              {/* 형식 목록은 프로젝트 라벨 유형을 안 뒤에만 말한다 (지금 규칙) */}
              {project ? <li><span className="icon-tile"><Icon name="box" size={19} /></span>
                <div><h3>라벨 자동 감지</h3><p>{project.label_type === "polygon" ? "YOLO, COCO, LabelMe" : "YOLO, COCO, VOC, LabelMe"} 형식을 자동으로 구분합니다.</p></div></li> : null}
              <li><span className="icon-tile"><Icon name="layers" size={19} /></span>
                <div><h3>대용량 데이터셋</h3><p>이미지가 5,000장을 넘으면 여러 데이터셋으로 나누어 저장합니다.</p></div></li>
            </ul>
          </section>
        ) : transferring ? (
          // v3 05 오른쪽: 전송 내역 + 다음 단계 (라벨 파일은 따로 세지 않아 이미지 파일만)
          <section className="card card-pad upload-history" aria-labelledby="upload-history-title">
            <h2 className="upload-side-title" id="upload-history-title">전송 내역</h2>
            <div className="upload-history-row">
              <div><span>이미지 파일</span><b>{liveProgress.imageTotal > 0
                ? `${liveProgress.imageProcessed.toLocaleString()} / ${liveProgress.imageTotal.toLocaleString()}장` : "—"}</b></div>
              <span className="bar"><i style={{ width: `${liveProgress.imageTotal > 0 ? Math.min(100, liveProgress.imageProcessed / liveProgress.imageTotal * 100) : 0}%` }} /></span>
            </div>
            {uploadPlan.length > 1 ? (
              <div className="upload-history-row">
                <div><span>항목</span><b>{completedUploadItemCount}/{uploadPlan.length}개 완료</b></div>
                <span className="bar"><i style={{ width: `${completedUploadItemCount / uploadPlan.length * 100}%` }} /></span>
              </div>
            ) : null}
            <p className="upload-history-file" title={progress.current}>{progress.current || sources[0]?.files[0]?.relPath || "—"}</p>
            <div className="upload-next">
              <h3>다음 단계</h3>
              <ul className="upload-guide-list">
                <li><span className="icon-tile"><Icon name="search" size={19} /></span>
                  <div><h4>파일 검사</h4><p>유효 이미지와 라벨을 확인합니다.</p></div></li>
                <li><span className="icon-tile"><Icon name="layers" size={19} /></span>
                  <div><h4>클래스 설정</h4><p>프로젝트 클래스와 연결합니다.</p></div></li>
              </ul>
            </div>
          </section>
        ) : (<>
        {uploadStep === 2 ? (
          // v3 06 오른쪽 데이터셋 미리보기 — 이 화면이 이미 가진 값만 (라벨 형식은 몰라서 뺀다)
          <section className="card card-pad upload-preview" aria-labelledby="upload-preview-title">
            <h2 className="upload-side-title" id="upload-preview-title">데이터셋 미리보기</h2>
            {previewUrl ? <img className="upload-preview-image" src={previewUrl} alt="" /> : null}
            <div className="upload-preview-name">
              <strong>{pendingUnit ? pendingUnit.name
                : completedDatasets.length > 1 ? completedDatasets.map((dataset) => dataset.name).join(" · ") : datasetName || completedDatasets[0]?.name || "—"}</strong>
              {project ? <span>{project.name} · {project.label_type === "polygon" ? "다각형 · 세그멘테이션" : "박스 · 객체 탐지"}</span> : null}
            </div>
            <dl className="upload-preview-facts">
              <div><dt>용량</dt><dd>{pendingUnitFiles ? formatBytes(pendingUnitFiles.reduce((sum, { file }) => sum + file.size, 0))
                : progress.total > 0 ? formatBytes(progress.total) : "—"}</dd></div>
              <div><dt>이미지</dt><dd>{countsPending ? "—" : `${stats.images.toLocaleString()}장`}</dd></div>
              <div><dt>라벨</dt><dd>{countsPending ? "—" : `${stats.annotations.toLocaleString()}개`}</dd></div>
              {pendingClassResolution?.uploaded_classes ? (
                <div><dt>업로드 클래스</dt><dd>{pendingClassResolution.uploaded_classes.length.toLocaleString()}개</dd></div>
              ) : project?.classes ? (
                <div><dt>프로젝트 클래스</dt><dd>{project.classes.length.toLocaleString()}개</dd></div>
              ) : null}
            </dl>
          </section>
        ) : null}
        {/* 진행 카드는 전송 전 · 서버 처리 중일 때만 — 클래스 확인 · 끝난 뒤에는 미리보기가 대신한다 */}
        {uploadStep === 2 && !busy ? null : (
        <aside className={`card card-pad upload-tray${trayOpen ? "" : " is-collapsed"}`} aria-label="업로드 진행률">
          <button className="upload-tray-head" type="button" aria-expanded={trayOpen}
            aria-label={`${trayTitle} · 진행 상황 ${trayOpen ? "접기" : "펼치기"}`} onClick={() => setTrayOpen((current) => !current)}>
            <span><strong>{trayTitle}</strong>{uploadPlan.length > 1 && <span className="mono">{completedUploadItemCount}/{uploadPlan.length}개 완료</span>}</span>
            <Icon name={trayOpen ? "chevron-up" : "chevron-down"} size={17} />
          </button>
          {trayOpen ? (
            <>
              <div className="tray-total"><span className="bar"><i style={{ width: `${percentage}%` }} /></span><span className="mono">{percentageLabel}</span></div>
              {receivedLabel && <div className="tray-progress-detail">{receivedLabel}</div>}
              {imageProgressLabel && <div className="tray-progress-detail">
                <span>{imageProgressLabel}</span>
                {processingPercentage !== undefined && <strong className="mono">{processingPercentage}%</strong>}
              </div>}
              {rateLabel && <div className="tray-progress-detail"><span>전송 속도</span><strong>{rateLabel}</strong></div>}
              {etaLabel && <div className="tray-progress-detail"><strong>{etaLabel}</strong></div>}
              <div className="tray-files">
                <div>
                  <span title={transferNotice || progress.current}>{transferNotice || progress.current || sources[0]?.files[0]?.relPath || "파일을 선택하세요"}</span>
                  {pendingClassResolution ? <span className="tag tag-warn">확인 필요</span> : null}
                </div>
              </div>
            </>
          ) : null}
          {uploadStep === 1 ? (
            <div className="upload-next">
              <h3>다음 단계</h3>
              <ul className="upload-guide-list">
                <li><span className="icon-tile"><Icon name="search" size={19} /></span>
                  <div><h4>파일 검사</h4><p>유효 이미지와 라벨을 확인합니다.</p></div></li>
                <li><span className="icon-tile"><Icon name="layers" size={19} /></span>
                  <div><h4>클래스 설정</h4><p>프로젝트 클래스와 연결합니다.</p></div></li>
              </ul>
            </div>
          ) : null}
        </aside>
        )}
        </>)}
        </div>
        </div>
      </AppShell>
      {canManage && classSettingsProject ? (
        <EditProjectClassesDialog
          project={classSettingsProject}
          onClose={() => setClassSettingsProject(null)}
          onSaved={() => setClassSettingsProject(null)}
        />
      ) : null}
    </>
  );
}
