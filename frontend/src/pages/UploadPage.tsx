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
  type JobDataset,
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
import { AppShell, BreadcrumbLink } from "../components/AppShell";
import { ClassConflictResolutionPanel } from "../components/ClassConflictResolutionPanel";
import { EditProjectClassesDialog } from "../components/EditProjectClassesDialog";
import { Icon } from "../components/Icon";
import { formatBytes } from "../utils/formatBytes";
import { appHref, navigateWithinApp } from "../navigation";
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

function uploadableBytes(files: readonly CollectedFile[]) {
  return files.reduce(
    (total, file) => total + (file.kind === "other" ? 0 : file.file.size),
    0,
  );
}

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
  return plan.conflicts.length > 0 ? "클래스 확인 필요" : "라벨 변환 확인 필요";
}

export function UploadPage() {
  const { active } = useWorkspace();
  const canManage = active?.role === "admin" || active?.role === "owner";
  const canUpload = canManage || active?.role === "editor";
  const requestedProjectId = useMemo(() => {
    const raw = new URLSearchParams(window.location.search).get("project_id");
    const parsed = raw === null ? Number.NaN : Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }, []);
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const pickRef = useRef<HTMLDivElement>(null);
  const firstPickRef = useRef<HTMLButtonElement>(null);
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
  const [confirmed, setConfirmed] = useState({ bytes: 0, total: 0 });
  const [transferStats, setTransferStats] = useState<TransferStats | null>(null);
  const submittingResolutionRef = useRef(false);
  const [failedUnitKey, setFailedUnitKey] = useState<string | null>(null);
  const uploadWorkspaceRef = useRef<number | null | undefined>(undefined);
  const datasetNameEditedRef = useRef(false);
  const classResolutionPreferencesRef = useRef<ClassResolutionPreferences>({});
  const [dragging, setDragging] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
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
  const [uploadDatasetResults, setUploadDatasetResults] = useState<Record<string, JobDataset[]>>({});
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
  const [error, setError] = useState<string | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [pendingClassResolution, setPendingClassResolution] = useState<ClassResolutionPlan | null>(null);
  const [pendingClassResolutionJobId, setPendingClassResolutionJobId] = useState<number | null>(null);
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

  useEffect(() => {
    if (!pickOpen) return;
    firstPickRef.current?.focus();
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!pickRef.current?.contains(event.target as Node)) setPickOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPickOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [pickOpen]);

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
    if (project === null || classSettingsLoading) return;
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
    if (!done || finishingRef.current || discardedRef.current || committedRef.current !== null) return;
    finishingRef.current = true;
    setFinishing(true);
    setError(null);
    const workspaceId = uploadWorkspaceRef.current;
    try {
      // 묶음이 둘 이상이면 이름을 실어 보낸다 — 서버가 데이터셋 하나로 합친다.
      const name = uploadPlan.length > 1 ? datasetName.trim() : undefined;
      const reserved = mergeJobRef.current ?? await commitUploadDatasets(Object.values(targetsRef.current), workspaceId, name);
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
    setError(null);
    setCanResume(false);
    setClassResolutionError(null);
    setExpandedIssueKind(null);
    setIssueLimit(100);
    setStats({ images: 0, annotations: 0 });
    setCompletedDatasets([]);
    progressEstimateRef.current = null;
    if (!isResumingPreparedBatch) setLiveProgress(EMPTY_LIVE_PROGRESS);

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
    const totalBytes = uploadPlan.reduce(
      (unitTotal, unit) => unitTotal + unit.batches.reduce(
        (batchTotal, batchFiles) => batchTotal + uploadableBytes(batchFiles),
        0,
      ),
      0,
    );
    const totalWork = totalBytes * 3;
    let confirmedBytes = 0;
    let completedWork = uploadPlan.reduce((unitTotal, unit) => {
      const completedCount = Math.min(
        unit.key === failedUnitKey ? 0 : completedBatchCounts[unit.key] ?? 0,
        unit.batches.length,
      );
      const transferredBytes = unit.batches.slice(0, completedCount).reduce(
        (batchTotal, batchFiles) => batchTotal + uploadableBytes(batchFiles),
        0,
      );
      // 전송(준비+업로드)까지 끝난 배치는 2/3, 서버 처리까지 끝난 유닛은 3/3.
      confirmedBytes += transferredBytes;
      const processedBytes = datasetResultsByUnit[unit.key] !== undefined
        ? transferredBytes
        : 0;
      return unitTotal + transferredBytes * 2 + processedBytes;
    }, 0);
    let completedBatches = uploadPlan.reduce(
      (total, unit) => total + Math.min(
        unit.key === failedUnitKey ? 0 : completedBatchCounts[unit.key] ?? 0,
        unit.batches.length,
      ),
      0,
    );
    // The backend owns durable, monotonic progress for each submitted job.
    // This page alone also knows every not-yet-submitted ZIP, so the ETA clock
    // must stay here and consume both browser and server progress as one job.
    const updateOverallEstimate = (processedWork: number) => {
      const estimate = updateProgressEstimate(progressEstimateRef.current, {
        key: "overall-upload",
        completed: processedWork,
        total: totalWork,
        atMs: performance.now(),
      });
      progressEstimateRef.current = estimate.state;
      return estimate.remainingSeconds;
    };
    setConfirmed({ bytes: confirmedBytes, total: totalBytes });
    const initialEtaSeconds = updateOverallEstimate(completedWork);
    if (!isResumingPreparedBatch) {
      setProgress({ processed: completedWork, total: totalWork, current: "" });
    }
    setLiveProgress({
      stage: "preparing",
      imageProcessed: 0,
      imageTotal: 0,
      etaSeconds: initialEtaSeconds,
    });

    try {
      for (const unit of uploadPlan) {
        signal.throwIfAborted();
        let unitDatasetResults = datasetResultsByUnit[unit.key] ?? null;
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

        const unitBytes = unit.batches.reduce(
          (total, batchFiles) => total + uploadableBytes(batchFiles),
          0,
        );
        let transferState: UnitTransferState | undefined = unitTransfersRef.current[unit.key];
        if (unitDatasetResults === null) {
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
              const sealedBytes = unit.batches.slice(batchStartIndex).reduce(
                (sum, files) => sum + uploadableBytes(files), 0,
              );
              confirmedBytes += sealedBytes;
              setConfirmed({ bytes: confirmedBytes, total: totalBytes });
              completedWork += sealedBytes * 2;
              completedBatches += unit.batches.length - batchStartIndex;
              batchCounts[unit.key] = unit.batches.length;
              setCompletedBatchCounts({ ...batchCounts });
              setProgress({ processed: completedWork, total: totalWork, current: `${unit.name} · 서버 처리 확인 중` });
            }
            const pendingBatches = transferState.operation.knownJobId === null
              ? unit.batches.slice(batchStartIndex)
              : [];
            for (const [pendingIndex, batchFiles] of pendingBatches.entries()) {
              const batchIndex = batchStartIndex + pendingIndex;
              const batchStart = completedWork;
              const batchBytes = uploadableBytes(batchFiles);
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
                  const preparationWork = (
                    batchStart + batchBytes * preparedFiles / totalFiles
                  );
                  const etaSeconds = updateOverallEstimate(preparationWork);
                  setProgress({
                    processed: preparationWork,
                    total: totalWork,
                    current: `${unit.name} · ${preparedFiles.toLocaleString()} / ${totalFiles.toLocaleString()} 준비 중`,
                  });
                  setLiveProgress({
                    stage: "preparing",
                    imageProcessed: 0,
                    imageTotal: 0,
                    etaSeconds,
                  });
                });
                transferState.pendingBatch = { index: batchIndex, batch };
              }
              const transferStart = batchStart + batch.totalBytes;
              await transferUploadBatch(batch, ({
                uploadedBytes,
                uploadedImages,
                totalImages,
                currentPath,
              }) => {
                setConfirmed({ bytes: confirmedBytes + uploadedBytes, total: totalBytes });
                const etaSeconds = updateOverallEstimate(transferStart + uploadedBytes);
                setProgress({
                  processed: transferStart + uploadedBytes,
                  total: totalWork,
                  current: `${unit.name} · ${currentPath}`,
                });
                setLiveProgress({
                  stage: "transferring",
                  imageProcessed: uploadedImages,
                  imageTotal: totalImages,
                  etaSeconds,
                });
              }, setTransferStats);
              setTransferStats(null);
              transferState.pendingBatch = undefined;
              confirmedBytes += batch.totalBytes;
              completedWork += batch.totalBytes * 2;
              const etaSeconds = updateOverallEstimate(completedWork);
              completedBatches += 1;
              batchCounts[unit.key] = (batchCounts[unit.key] ?? 0) + 1;
              setCompletedBatchCounts({ ...batchCounts });
              setProgress({
                processed: completedWork,
                total: totalWork,
                current: `${unit.name} · 전송 완료`,
              });
              setLiveProgress((current) => ({
                ...current,
                etaSeconds,
              }));
            }
            if (transferState.operation.knownJobId === null) {
              // Seal inside the same recovery boundary: a cached transfer can
              // resume directly here after the server has expired its batch.
              setLiveProgress(current => ({ ...current, stage: "finishing", etaSeconds: null }));
              transferState.operation.knownJobId = await completeUploadBatch(transferState.operation);
            }
          }, () => {
            // A new manifest needs every file in this unit, including batches
            // transferred before a later page discovered an expired session.
            const transferredCount = batchCounts[unit.key] ?? 0;
            const expiredBytes = unit.batches.slice(0, transferredCount).reduce(
              (total, batchFiles) => total + uploadableBytes(batchFiles), 0,
            );
            confirmedBytes -= expiredBytes;
            completedWork -= expiredBytes * 2;
            completedBatches -= transferredCount;
            batchCounts[unit.key] = 0;
            setCompletedBatchCounts({ ...batchCounts });
            delete unitTransfersRef.current[unit.key];
            transferState = undefined;
            progressEstimateRef.current = null;
            setProgress({
              processed: completedWork,
              total: totalWork,
              current: "이전 업로드 기록이 만료되어 새로 시작합니다",
            });
            setLiveProgress({ ...EMPTY_LIVE_PROGRESS, stage: "preparing" });
          });
        }

        if (unitDatasetResults === null) {
          if (transferState === undefined) {
            throw new Error(`${unit.name}: 업로드 배치를 복구하지 못했습니다.`);
          }
          const jobId = transferState.operation.knownJobId;
          if (jobId !== null) {
            const activeJobId = jobId;
            const unitProcessStart = completedWork;
            const updateJobProgress = (job: Job) => {
              const ratio = uploadJobProcessingRatio(job);
              const processingImages = job.phase === "storing" || job.phase === "deriving";
              const etaSeconds = updateOverallEstimate(
                unitProcessStart + unitBytes * ratio,
              );
              setLiveProgress({
                stage: processingImages ? "processing" : "finishing",
                imageProcessed: job.image_processed,
                imageTotal: job.image_total,
                etaSeconds,
              });
              setProgress({
                processed: unitProcessStart + unitBytes * ratio,
                total: totalWork,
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
                const pauseLabel = terminal.class_resolution.conflicts.length > 0
                  ? "클래스 명칭 확인 필요"
                  : "다각형 라벨 변환 확인 필요";
                setPendingClassResolution(terminal.class_resolution);
                setPendingClassResolutionJobId(activeJobId);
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
              setProgress((current) => ({
                ...current,
                current: `${unit.name} · 이전 선택 자동 적용`,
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
            unitDatasetResults = terminal.datasets;
            datasetResultsByUnit[unit.key] = terminal.datasets;
            setUploadDatasetResults({ ...datasetResultsByUnit });
          }
          completedWork += unitBytes;
          const etaSeconds = updateOverallEstimate(completedWork);
          setProgress({
            processed: completedWork,
            total: totalWork,
            current: `${unit.name} · 처리 완료`,
          });
          setLiveProgress((current) => ({
            ...current,
            stage: "finishing",
            etaSeconds,
          }));
        }

        const details = unitDatasetResults ?? [];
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

      setProgress({ processed: totalWork, total: totalWork, current: "처리 완료" });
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
  const measuredPercentage = progress.total > 0
    ? Math.min(100, progress.processed / progress.total * 100)
    : 0;
  const percentage = done
    ? 100
    : Math.min(99.9, measuredPercentage);
  const percentageLabel = Math.floor(percentage * 10) / 10;
  const activeProgressLabel = progress.current || (done ? "처리 완료" : "업로드 준비 중…");
  const imageProgressLabel = liveProgress.imageTotal > 0 && liveProgress.stage !== "done" && liveProgress.stage !== "idle"
    ? `이미지 ${liveProgress.imageTotal.toLocaleString()}장 중 ${liveProgress.imageProcessed.toLocaleString()}장 ${liveProgress.stage === "transferring" ? "전송" : "처리"}`
    : liveProgress.stage === "processing"
      ? "서버에서 이미지 수 확인 중…"
      : null;
  const transfer = liveProgress.stage === "transferring" ? transferStats : null;
  const speed = transfer?.bytesPerSecond;
  const rateLabel = speed == null ? "속도 측정 중"
    : speed > 0 && speed < 100_000 ? `${(speed / 1000).toFixed(1)} KB/s` : `${(speed / 1_000_000).toFixed(2)} MB/s`;
  const transferNotice = !transfer ? null : transfer.retryInSeconds > 0
    ? `${transfer.retryInSeconds}초 후 다시 시도합니다.`
    : transfer.stalled ? "전송 확인이 지연되고 있습니다. 30초간 진행이 없으면 자동으로 재시도합니다." : null;
  const etaLabel = !transferNotice && (
    liveProgress.stage === "preparing"
    || liveProgress.stage === "transferring"
    || liveProgress.stage === "processing"
    || (liveProgress.stage === "finishing" && liveProgress.etaSeconds !== null)
  )
    ? `예상 남은 시간 ${formatRemainingTime(liveProgress.etaSeconds)}`
    : null;
  // 끌어다 놓으라는 말 · 화살표는 놓은 것을 받을 수 있을 때만 보인다 (2026-12-04 사용자 — 올리는 중 · 끝난 뒤에는 이상하다)
  const acceptsDrop = !collecting && pendingClassResolution === null && !busy && !done && !hasUploadTargets;
  const dropTitle = acceptsDrop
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

  if (!canUpload) return <AppShell active="projects" breadcrumb="데이터셋 추가"><p className="banner-info">라벨러 이상만 업로드할 수 있어요</p></AppShell>;

  return (
    <>
      <AppShell
        active="projects"
        breadcrumb={
          <>
            <BreadcrumbLink href="/projects">프로젝트</BreadcrumbLink><span>/</span>
            {project ? <><strong>{project.name}</strong><span>/</span></> : null}
            <strong>데이터셋 추가</strong>
          </>
        }
      >
        <h1 className="page-title">데이터셋 추가</h1>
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
        <section className="card upload-source-card">
          <div className="two-field-grid">
            <div className="field">
              <label htmlFor="project-name">프로젝트</label>
              <input
                className="input"
                id="project-name"
                value={projectLoading ? "불러오는 중…" : project?.name ?? ""}
                disabled
                readOnly
              />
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
                disabled={
                  project === null
                  || busy || finishing || commitUnconfirmed
                  || pendingClassResolution !== null
                  || (hasUploadTargets && uploadableSourceCount <= 1)
                }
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
          <div
            className={`drop-zone${dragging ? " is-dragging" : ""}${collecting ? " is-collecting" : ""}${busy || done ? " is-progressing" : ""}`}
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
            {acceptsDrop ? <Icon name="upload" size={28} /> : null}
            {dropTitle ? <strong>{dropTitle}</strong> : null}
            {collecting ? (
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
                  <span>{activeProgressLabel}</span>
                  <strong className="mono">{percentageLabel}%</strong>
                </div>
                <span
                  className="bar"
                  role="progressbar"
                  aria-label="업로드 진행률"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percentage}
                >
                  <i style={{ width: `${percentage}%` }} />
                </span>
                {transfer ? (
                  <div className="upload-progress-detail">
                    <span>동시 요청 {transfer.active}개 · 현재 한도 {transfer.limit}개</span>
                    <strong className="mono">{rateLabel}</strong>
                  </div>
                ) : null}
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
            {hasUploadTargets && !done && confirmed.total > 0 ? (
              <span className="hint">서버 수신 확인 {formatBytes(confirmed.bytes)} / {formatBytes(confirmed.total)}</span>
            ) : null}
            {transferNotice ? <span role="status">{transferNotice}</span> : null}
            {retryDelay > 0 ? <span role="status">연결이 복구되면 자동으로 이어 올립니다.</span> : null}
            {/* 다 올린 뒤에는 "업로드 완료" 가 된다 — 누르면 프로젝트로 돌아간다 (2026-12-04 사용자) */}
            <div className="drop-actions">
              {hasUploadTargets && (retryDelay > 0 || (busy && ["preparing", "transferring"].includes(liveProgress.stage))) ? (
                <button type="button" className="btn btn-secondary" disabled={pausing} onClick={() => {
                  pauseRequested.current = true;
                  setPausing(busy);
                  setRetryDelay(0);
                }}>{pausing ? "전송 중인 요청 마치는 중…" : retryDelay > 0 ? "자동 재시도 중지" : "일시 정지"}</button>
              ) : null}
              {hasUploadTargets && !done && !busy && !finishing && !commitUnconfirmed && !classResolutionBusy ? (
                <button type="button" className="btn btn-secondary" onClick={() => void cancelUpload()}>업로드 취소</button>
              ) : null}
              {done ? (
                <>
                  {/* 클래스 수정은 관리자만 된다. 라벨이 함께 올라온 업로드는 클래스가 이미 정해져 있다. */}
                  {canManage && stats.annotations === 0 ? (
                    <button className="btn btn-secondary" type="button" disabled={finishing || commitUnconfirmed || classSettingsLoading} aria-busy={classSettingsLoading} onClick={() => void openClassSettings()}>클래스 설정</button>
                  ) : null}
                  {/* 클래스를 정하는 동안에는 공개하지 않는다 — 창 뒤의 버튼도 키보드로는 눌린다 */}
                  <button className="btn btn-primary" type="button" disabled={finishing || classSettingsLoading || classSettingsProject !== null} aria-busy={finishing} onClick={() => void finishUpload()}>업로드 완료</button>
                </>
              ) : (
                <div className="project-row-menu" ref={pickRef}>
                  <button
                    className="btn btn-primary"
                    type="button"
                    aria-haspopup={startsOnClick ? undefined : "menu"}
                    aria-expanded={startsOnClick ? undefined : pickOpen}
                    disabled={
                      project === null
                      || busy
                      || collecting
                      || pendingClassResolution !== null
                    }
                    onClick={() => {
                      if (startsOnClick) void startUpload();
                      else setPickOpen((current) => !current);
                    }}
                  >
                    {pendingClassResolution
                      ? resolutionLabel(pendingClassResolution)
                      : busy
                        ? "처리 중…"
                        : hasUploadTargets
                          ? failedUnitKey !== null ? "실패 항목 다시 올리기" : canResume ? "이어 올리기" : "다시 시도"
                          : startsOnClick
                            ? "업로드 시작"
                            : <><Icon name="upload" size={14} /> 업로드</>}
                  </button>
                  {pickOpen && !startsOnClick ? (
                    // 브라우저의 파일 창은 파일과 폴더를 한 번에 고르게 하지 못해서 둘로 나눈다
                    <div className="project-row-menu-popover upload-pick-menu" role="menu" aria-label="올릴 것 고르기">
                      <button className="project-row-menu-item" type="button" role="menuitem" ref={firstPickRef} onClick={() => { setPickOpen(false); fileRef.current?.click(); }}>
                        <Icon name="upload" size={14} /> 파일 · zip
                      </button>
                      <button className="project-row-menu-item" type="button" role="menuitem" onClick={() => { setPickOpen(false); folderRef.current?.click(); }}>
                        <Icon name="folder-up" size={14} /> 폴더
                      </button>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
            <input ref={fileRef} className="sr-only" type="file" multiple disabled={busy || collecting || hasUploadTargets} accept="image/*,.zip,.txt,.json,.xml,.yaml,.yml" onChange={(event) => { collectInput(event.target.files, false); event.target.value = ""; }} />
            <input ref={folderRef} className="sr-only" type="file" multiple disabled={busy || collecting || hasUploadTargets} onChange={(event) => { collectInput(event.target.files, true); event.target.value = ""; }} />
          </div>
          {done && !busy && !finishing && !commitUnconfirmed && !classSettingsLoading && !classSettingsProject ? (
            <button type="button" className="btn btn-secondary" onClick={() => void cancelUpload()}>업로드 취소</button>
          ) : null}
          {error ? <p className="class-rename-error" role="alert">{error}</p> : null}
        </section>

        <section className="card upload-result-card" aria-labelledby="upload-result-title">
          <h2 className="sr-only" id="upload-result-title">업로드 검사 결과</h2>
          <div className="upload-stats">
            <div><span>유효 이미지</span><strong className="mono">{stats.images.toLocaleString()}</strong></div>
            <div><span>라벨</span><strong className="mono">{stats.annotations.toLocaleString()}</strong></div>
            <div><span>확인 필요</span><strong className="mono issue-total">{issueSummary.total.toLocaleString()}</strong></div>
          </div>
          {pendingClassResolution && pendingClassResolutionJobId !== null ? (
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
              affectedDatasetCount={project?.datasets.length ?? 0}
              busy={classResolutionBusy}
              error={classResolutionError}
              onSubmit={(resolutions) => void continueUploadAfterClassResolution(resolutions)}
            />
          ) : null}
          <div className="issue-list">
            {ISSUE_ORDER.map((kind) => {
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
                    disabled={!issueSummary.counts.has(kind)}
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
        </section>

        <aside className={`card upload-tray${trayOpen ? "" : " is-collapsed"}`} aria-label="업로드 진행률">
          <button className="upload-tray-head" type="button" aria-expanded={trayOpen} onClick={() => setTrayOpen((current) => !current)}>
            <span><strong>{pendingClassResolution ? resolutionLabel(pendingClassResolution) : done ? "업로드 완료" : busy ? "업로드 중" : retryDelay > 0 ? "자동 재시도 대기 중" : canResume ? "일시 정지" : "업로드 준비"}</strong> <span className="mono">{completedUploadItemCount}/{uploadPlan.length}개 완료</span></span>
            <Icon name={trayOpen ? "chevron-down" : "chevron-up"} size={15} />
          </button>
          {trayOpen ? (
            <>
              <div className="tray-total"><span className="bar"><i style={{ width: `${percentage}%` }} /></span><span className="mono">{percentageLabel}%</span></div>
              {imageProgressLabel || etaLabel ? (
                <div className="tray-progress-detail" aria-live="polite">
                  <span>{imageProgressLabel}</span>
                  <strong>{etaLabel}</strong>
                </div>
              ) : null}
              {transfer ? <div className="tray-progress-detail"><span>전송 속도</span><strong>{rateLabel}</strong></div> : null}
              <div className="tray-files">
                <div>
                  <span>{progress.current || sources[0]?.files[0]?.relPath || "파일을 선택하세요"}</span>
                  <span className={pendingClassResolution ? "tag tag-warn" : done ? "tag tag-ok" : "tray-file-progress"}>
                    {pendingClassResolution ? "확인 필요" : done ? "완료" : `${percentageLabel}%`}
                  </span>
                </div>
              </div>
            </>
          ) : null}
        </aside>
      </AppShell>
      {classSettingsProject ? (
        <EditProjectClassesDialog
          project={classSettingsProject}
          onClose={() => setClassSettingsProject(null)}
          onSaved={() => setClassSettingsProject(null)}
        />
      ) : null}
    </>
  );
}
