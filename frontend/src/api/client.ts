import { accessRefreshDelay, refreshAuthSession } from "./auth";
import { getAuthSnapshot } from "../store/auth";
import { getActiveWorkspaceId, type WorkspaceRole } from "../store/workspace";

export interface ApiRequestInit extends RequestInit {
  workspaceId?: number | null;
  /** Used for binary uploads. Counts bytes sent, before the server ACK. */
  onUploadProgress?: (fraction: number) => void;
  uploadResponseTimeoutMs?: number;
}

export function captureWorkspaceId(): number | null {
  return getActiveWorkspaceId();
}

export type DatasetStatus = "pending" | "processing" | "ready" | "failed" | "archived";
export type JobState =
  | "queued"
  | "running"
  | "awaiting_class_resolution"
  | "done"
  | "failed";

export type ClassMappingTarget =
  | { action: "map"; project_class_id: number }
  | { action: "add" | "drop" };

export interface UploadClassMapping {
  key: string;
  uploaded_class_id: number;
  uploaded_name: string;
  source_path: string;
  default: ClassMappingTarget;
}

export interface ClassNameConflict {
  key: string;
  class_id: number;
  source_path: string;
  project_name: string;
  uploaded_name: string;
}

// 박스 프로젝트에 다각형 라벨이 올라오면 박스로 바꿀지 묻는다 (2026-12-07 사용자).
export type PolygonConversionAction = "convert" | "skip";

export interface PolygonConversionSample {
  image_path: string;
  /** objects → parts → flat normalized x, y pairs */
  objects: number[][][];
  has_image: boolean;
}

export interface PolygonConversion {
  key: string;
  objects: number;
  files: number;
  /** 이미 고른 값 — 있으면 다시 묻지 않는다 */
  decided?: PolygonConversionAction | null;
  sample?: PolygonConversionSample | null;
}

export interface ClassResolutionClass {
  class_id: number;
  name: string;
}

export interface ClassResolutionPlan {
  version?: number;
  mappings?: UploadClassMapping[];
  revision: string;
  conflicts: ClassNameConflict[];
  project_classes?: ClassResolutionClass[] | null;
  uploaded_classes?: ClassResolutionClass[] | null;
  polygon_conversion?: PolygonConversion | null;
}

export type ClassResolutionChoice = { key: string } & (
  ClassMappingTarget | { action: PolygonConversionAction }
);

export interface ClassResolutionRequest {
  revision: string;
  resolutions: ClassResolutionChoice[];
}

export interface PageResponse<T> {
  items: T[];
  total: number;
}

export interface Job {
  job_id: number;
  state: JobState;
  total: number;
  processed: number;
  failed: number;
  image_total: number;
  image_processed: number;
  phase: string;
  class_resolution?: ClassResolutionPlan | null;
  has_label_source?: boolean;
  datasets: JobDataset[];
}

export interface JobDataset {
  id: number;
  name: string;
  status: DatasetStatus;
  image_count: number;
  annotation_count: number;
  class_count: number;
  part_index?: number;
  part_count?: number;
}

export interface DatasetRow {
  id: number;
  project_id: number;
  name: string;
  status: DatasetStatus;
  image_count: number;
  annotation_count: number;
  class_count: number;
  created_at: string;
  is_merged: boolean;
  merge_purpose: "merge" | "train" | null;
}

type ActiveJob = Pick<Job, "job_id" | "phase" | "total" | "processed" | "failed"> & {
  state: Exclude<JobState, "done" | "failed">;
};

export interface UploadCommitResult {
  datasets: DatasetRow[];
  job_id: number | null;
}

export interface DatasetDetail extends DatasetRow {
  workspace_id: number;
  my_role: WorkspaceRole;
  splits: { split: string; image_count: number }[];
}

export interface ProjectClassRow {
  class_id: number;
  name: string;
  color: string;
}

export interface ProjectClassImageCount extends ProjectClassRow {
  image_count: number;
}

export interface DatasetProgressSummary {
  total: number;
  unlabeled: number;
  in_progress: number;
  labeled: number;
}

export interface ProjectDatasetSourceRow extends DatasetRow {
  /** 마켓에서 가져온 데이터셋 — 직접 올린 것과 구분해 보여 준다. */
  is_purchased: boolean;
  /** 사용자 확인 또는 마켓 가져오기로 라벨링 완료가 기록된 시각. */
  labeling_confirmed_at: string | null;
  progress: DatasetProgressSummary;
  labeled_image_count: number;
  storage_bytes: number;
  physical_storage_bytes: number;
  active_job: ActiveJob | null;
}

export interface ProjectDatasetRow extends ProjectDatasetSourceRow {
  thumbnail_image_id?: number | null;
  source_datasets: ProjectDatasetSourceRow[];
}

export interface ProjectRow {
  id: number;
  name: string;
  transferred_team?: { id: number; name: string } | null;
  can_return_to_personal?: boolean;
  label_type: "bbox" | "polygon";
  created_at: string;
  updated_at: string;
  archived: boolean;
  dataset_count: number;
  image_count: number;
  annotation_count: number;
  class_count: number;
  classes: ProjectClassRow[];
  datasets: ProjectDatasetRow[];
}

export interface ProjectCreateInput {
  name: string;
  label_type?: "bbox" | "polygon";
  classes: Array<{ name: string; color: string }>;
}

export interface ProjectMergeClassSource {
  project_id: number;
  class_id: number;
}

export interface ProjectRenameResponse {
  id: number;
  name: string;
  updated_at: string;
}

export interface ProjectDeleteDataset {
  id: number;
  name: string;
}

export interface ProjectDeleteConfirmation {
  code: "project-delete-confirmation-required";
  requires_confirmation: true;
  warning: string;
  datasets: ProjectDeleteDataset[];
}

export interface AnnotationState {
  version: number;
  label_status: "unlabeled" | "in_progress" | "labeled";
  assignee_id: number | null;
  labeled_by: number | null;
  labeled_at: string | null;
  is_modified: boolean;
}

export interface ImageRow extends AnnotationState {
  id: number;
  stem: string;
  filename: string;
  split: string | null;
  width: number;
  height: number;
  box_count: number;
}

export interface BoxDto {
  id: number;
  class_id: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
  points?: number[] | null;
}

export interface DatasetCatalogVersion {
  dataset_id: number;
  catalog_version: number;
}

export interface ClassCatalog {
  classes: ClassRow[];
  catalog_version: number;
}

export interface AnnotationResponse extends AnnotationState, ClassCatalog {
  image_id: number;
  width: number;
  height: number;
  boxes: BoxDto[];
}

export interface ClassRow {
  class_id: number;
  name: string;
}

export type IssueKind =
  | "image_without_label"
  | "empty_label"
  | "label_without_image"
  | "broken_image"
  | "broken_label"
  | "label_type_mismatch"
  | "rejected_file"
  | "duplicate_skipped"
  | "ignored_file"
  | "class_conflict"
  | "class_registered"
  | "upload_lock_retry";

export interface IssueRow {
  kind: IssueKind;
  path: string;
  detail: string;
}

interface IssuePage {
  items: IssueRow[];
  total: number | null;
  next_after_id?: number | null;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly detail?: unknown,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class ApiRequestTimeoutError extends ApiError {
  constructor(message = "서버 응답 제한 시간을 초과했습니다. 작업 상태를 확인한 뒤 다시 시도해 주세요.") {
    super(
      0,
      message,
    );
    this.name = "ApiRequestTimeoutError";
  }
}

async function errorFromResponse(response: Response): Promise<ApiError> {
  let message = `요청 실패 (${response.status})`;
  let detail: unknown;
  try {
    const body = await response.json() as { detail?: unknown };
    detail = body.detail;
    if (response.status === 403 && detail && typeof detail === "object"
      && "code" in detail && detail.code === "insufficient_role") {
      message = "required" in detail && detail.required === "owner"
        ? "소유자만 할 수 있는 작업이에요."
        : "이 작업을 수행할 권한이 없어요.";
      window.dispatchEvent(new CustomEvent("annodock:role-error", { detail: message }));
    } else if (typeof detail === "string") {
      message = detail;
    } else if (detail && typeof detail === "object" && "message" in detail) {
      const candidate = (detail as { message?: unknown }).message;
      if (typeof candidate === "string") message = candidate;
    } else if (Array.isArray(detail)) {
      message = "입력값을 확인해 주세요.";
    }
  } catch {
    // Non-JSON responses keep the status-based fallback.
  }
  const retry = response.headers?.get("Retry-After")?.trim();
  let retryAfterMs: number | undefined;
  if (retry && (response.status === 429 || response.status === 503)) {
    const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    if (Number.isFinite(delay)) retryAfterMs = Math.max(0, delay);
  }
  return new ApiError(response.status, message, detail, retryAfterMs);
}

export async function responseOrThrow(response: Response): Promise<Response> {
  if (!response.ok) throw await errorFromResponse(response);
  return response;
}

function authorizedInit(
  init: RequestInit | undefined,
  accessToken: string | null,
  signal: AbortSignal,
): RequestInit {
  const headers = new Headers(init?.headers);
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  return {
    ...init,
    credentials: "include" as const,
    // Resource URLs are owner-scoped; do not let a browser reuse one user's
    // authenticated response after a different user logs in on the same origin.
    cache: init?.cache ?? "no-store",
    headers,
    signal,
  };
}

const API_REQUEST_DEADLINE_MS = 120_000;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("요청이 취소되었습니다.", "AbortError");
}

// Fetch has no request-body progress events. Keep workspace, auth rotation and
// the one-shot 401 retry in scopedApiFetch for both transports.
function uploadOnce(path: string, init: RequestInit, onProgress: (fraction: number) => void,
  responseTimeoutMs?: number): Promise<Response> {
  const signal = init.signal;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(init.method ?? "POST", path);
    new Headers(init.headers).forEach((value, key) => xhr.setRequestHeader(key, value));
    let timer: number;
    let loaded = 0;
    const abort = () => {
      reject(abortReason(signal!));
      xhr.abort();
    };
    const resetDeadline = (ms = 30_000) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        reject(new ApiRequestTimeoutError(`${ms / 1000}초간 전송 진행이나 서버 응답이 없어 요청을 중지했습니다.`));
        xhr.abort();
      }, ms);
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    xhr.onloadend = cleanup;
    xhr.upload.onprogress = (event) => {
      if (event.loaded <= loaded) return;
      loaded = event.loaded;
      resetDeadline();
      if (event.lengthComputable && event.total > 0) onProgress(Math.min(1, loaded / event.total));
    };
    xhr.upload.onload = () => {
      resetDeadline(responseTimeoutMs);
      onProgress(1);
    };
    xhr.onerror = () => reject(new TypeError("Failed to fetch"));
    xhr.onabort = () => reject(new DOMException("전송이 취소되었습니다.", "AbortError"));
    xhr.onload = () => {
      const headers = new Headers();
      for (const key of ["Content-Type", "Retry-After"]) {
        const value = xhr.getResponseHeader(key);
        if (value) headers.set(key, value);
      }
      resolve(new Response(xhr.responseText || null, { status: xhr.status, headers }));
    };
    signal?.addEventListener("abort", abort, { once: true });
    resetDeadline();
    try {
      xhr.send(init.body as Blob | FormData);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

async function fetchApiOnce(
  path: string,
  init: ApiRequestInit | undefined,
  accessToken: string | null,
): Promise<Response> {
  const url = new URL(path, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) {
    throw new Error("apiFetch는 동일 오리진 /api 경로만 호출할 수 있습니다.");
  }

  const callerSignal = init?.signal;
  if (callerSignal?.aborted) throw abortReason(callerSignal);
  if (init?.onUploadProgress && typeof XMLHttpRequest !== "undefined") {
    const options = authorizedInit(init, accessToken, callerSignal ?? new AbortController().signal);
    return uploadOnce(path, options, init.onUploadProgress, init.uploadResponseTimeoutMs);
  }

  const controller = new AbortController();
  const timeoutError = new ApiRequestTimeoutError();
  let timedOut = false;
  let timeoutId: number | undefined;
  let removeCallerAbort: (() => void) | undefined;

  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort(timeoutError);
      reject(timeoutError);
    }, API_REQUEST_DEADLINE_MS);
  });
  const callerAbort = callerSignal
    ? new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          const reason = abortReason(callerSignal);
          controller.abort(reason);
          reject(reason);
        };
        callerSignal.addEventListener("abort", onAbort, { once: true });
        removeCallerAbort = () => callerSignal.removeEventListener("abort", onAbort);
      })
    : null;

  try {
    // A Response may arrive long before its body. Keep caller cancellation
    // connected to the stream after the header deadline is cleared below.
    const signal = callerSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
    const request = fetch(path, authorizedInit(init, accessToken, signal));
    return await Promise.race(
      callerAbort ? [request, timeout, callerAbort] : [request, timeout],
    );
  } catch (error: unknown) {
    if (timedOut) throw timeoutError;
    throw error;
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    removeCallerAbort?.();
  }
}

async function retryApiOnce(
  path: string,
  init: ApiRequestInit | undefined,
  accessToken: string,
): Promise<Response> {
  return fetchApiOnce(path, init, accessToken);
}

// backend/app/deps.py get_current_workspace — the scope's 404 when this user is not (or no longer) a member.
const LOST_WORKSPACE = "워크스페이스를 찾을 수 없습니다.";
export const WORKSPACE_LOST_EVENT = "annodock:workspace-lost";

/** A cached workspace switch never asked the server; a membership 404 for the scope tells the store
 *  (store/workspace.ts listens) to re-check the list once. */
async function noticeLostWorkspace(
  response: Response, workspaceId: number | null, method: string,
): Promise<Response> {
  // Reads only: a write can name another workspace, which answers the same 404.
  if (response.status !== 404 || workspaceId === null || method !== "GET" || typeof window === "undefined") return response;
  const detail = await response.clone().json()
    .then((body: { detail?: unknown }) => body?.detail, () => undefined);
  if (detail === LOST_WORKSPACE) window.dispatchEvent?.(new CustomEvent(WORKSPACE_LOST_EVENT, { detail: workspaceId }));
  return response;
}

export async function apiFetch(
  path: string,
  init?: ApiRequestInit,
): Promise<Response> {
  const { workspaceId = captureWorkspaceId() } = init ?? {};
  return noticeLostWorkspace(await scopedApiFetch(path, init), workspaceId, (init?.method ?? "GET").toUpperCase());
}

async function scopedApiFetch(
  path: string,
  init?: ApiRequestInit,
): Promise<Response> {
  const { workspaceId = captureWorkspaceId(), ...requestInit } = init ?? {};
  const headers = new Headers(requestInit.headers);
  if (init?.workspaceId !== undefined || !headers.has("X-Workspace-Id")) {
    if (workspaceId === null) headers.delete("X-Workspace-Id");
    else headers.set("X-Workspace-Id", String(workspaceId));
  }
  // Every retry uses this immutable request scope, even if the user switches
  // workspaces while token refresh or another request is still in flight.
  const scopedInit = { ...requestInit, headers };
  const initial = getAuthSnapshot();
  let tokenUsed = initial.accessToken;
  const currentSession = () => {
    const current = getAuthSnapshot();
    // /auth/me may have identified the owner of this exact token during boot.
    if (!initial.user && tokenUsed && current.accessToken === tokenUsed) return current;
    if (current.user?.id !== initial.user?.id || (tokenUsed && !current.accessToken && !current.needsLogin)) {
      throw new DOMException("로그인 상태가 바뀌었습니다.", "AbortError");
    }
    return current;
  };
  if (initial.needsLogin || accessRefreshDelay(tokenUsed) === 0) {
    requestInit.signal?.throwIfAborted();
    tokenUsed = await refreshAuthSession(tokenUsed, requestInit.signal);
    currentSession();
    requestInit.signal?.throwIfAborted();
  }
  const response = await fetchApiOnce(path, scopedInit, tokenUsed);
  const current = currentSession();
  if (response.status !== 401) return response;

  requestInit.signal?.throwIfAborted();
  // The refresh credential lives in an httpOnly cookie, so recovery remains
  // possible even if this tab's JavaScript/localStorage copy disappeared.
  // Refresh errors deliberately propagate: callers can pause and preserve a
  // resumable operation instead of displaying a frozen progress percentage.
  const refreshedAccess = current.accessToken && current.accessToken !== tokenUsed
    ? current.accessToken : await refreshAuthSession(tokenUsed, requestInit.signal);
  currentSession();
  // The original request is retried exactly once. A second 401 is returned to
  // the caller rather than entering another refresh loop.
  const retried = await retryApiOnce(path, scopedInit, refreshedAccess);
  currentSession();
  return retried;
}

export async function requestJson<T>(
  path: string,
  init?: ApiRequestInit,
): Promise<T> {
  const response = await responseOrThrow(await apiFetch(path, init));
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

export function jsonInit(method: string, body?: unknown): RequestInit {
  return {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  };
}

export function getProjects(signal?: AbortSignal, includeTransferred = false): Promise<PageResponse<ProjectRow>> {
  return requestJson(includeTransferred ? "/api/projects?include_transferred=true" : "/api/projects", { signal });
}

export function getActiveProjectJobs(signal: AbortSignal): Promise<Record<number, ActiveJob["state"]>> {
  return requestJson("/api/projects/active-jobs", { signal });
}

type ProjectSummary = Pick<ProjectRow, "name" | "label_type" | "classes">;

export type UploadProject = ProjectSummary & Pick<ProjectRow, "id" | "updated_at"> & {
  datasets: { name: string }[];
};

export function getProject(projectId: number, view: "upload-summary", signal?: AbortSignal): Promise<UploadProject>;
export function getProject(projectId: number, view: "summary", signal?: AbortSignal): Promise<ProjectSummary>;
export function getProject(projectId: number, view: "summary" | "upload-summary", signal?: AbortSignal): Promise<ProjectSummary> {
  return requestJson(`/api/projects/${projectId}/${view}`, { signal });
}

export function getProjectClassImageCounts(
  projectId: number,
  datasetIds: readonly number[],
  signal?: AbortSignal,
  workspaceId?: number,
): Promise<{ items: ProjectClassImageCount[] }> {
  const query = new URLSearchParams();
  datasetIds.forEach((datasetId) => {
    query.append("dataset_ids", String(datasetId));
  });
  return requestJson(`/api/projects/${projectId}/class-image-counts?${query}`, { signal, workspaceId });
}

export function createProject(project: ProjectCreateInput): Promise<ProjectRow> {
  return requestJson("/api/projects", jsonInit("POST", project));
}

export interface ProjectTransferResult {
  project_id: number;
  workspace_id: number;
  moved_bytes: number;
}

export function transferProject(
  projectId: number, targetWorkspaceId: number, sourceWorkspaceId: number,
): Promise<ProjectTransferResult> {
  return requestJson(`/api/projects/${projectId}/transfer`, {
    ...jsonInit("POST", { target_workspace_id: targetWorkspaceId }),
    workspaceId: sourceWorkspaceId,
  });
}

export function renameProject(
  projectId: number,
  name: string,
): Promise<ProjectRenameResponse> {
  return requestJson(
    `/api/projects/${projectId}`,
    jsonInit("PATCH", { name }),
  );
}

export function deleteProject(projectId: number, confirm = false): Promise<void> {
  const suffix = confirm ? "?confirm=true" : "";
  return requestJson(`/api/projects/${projectId}${suffix}`, jsonInit("DELETE"));
}

export function deleteDatasets(datasetIds: number[]): Promise<void> {
  if (datasetIds.length === 1) {
    return requestJson(`/api/datasets/${datasetIds[0]}`, jsonInit("DELETE"));
  }
  return requestJson("/api/datasets/bulk-delete", jsonInit("POST", { dataset_ids: datasetIds }));
}

export function updateProjectClass(
  projectId: number,
  classId: number,
  input: { name?: string; color?: string },
): Promise<ProjectClassRow & { catalog_versions: DatasetCatalogVersion[] }> {
  return requestJson<ProjectClassRow & { catalog_versions: DatasetCatalogVersion[] }>(
    `/api/projects/${projectId}/classes/${classId}`,
    jsonInit("PATCH", input),
  );
}

export function updateProjectClasses(
  projectId: number,
  expectedUpdatedAt: string,
  classes: readonly (Omit<ProjectClassRow, "class_id"> & { class_id: number | null })[],
): Promise<{ classes: ProjectClassRow[]; catalog_versions: DatasetCatalogVersion[] }> {
  return requestJson<{ classes: ProjectClassRow[]; catalog_versions: DatasetCatalogVersion[] }>(
    `/api/projects/${projectId}/classes`,
    jsonInit("PUT", { expected_updated_at: expectedUpdatedAt, classes }),
  );
}

export function renameDataset(
  datasetId: number,
  name: string,
): Promise<{ id: number; name: string }> {
  return requestJson<{ id: number; name: string }>(
    `/api/datasets/${datasetId}`,
    jsonInit("PATCH", { name }),
  );
}

function waitForNextJobPoll(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 500));
}

export function commitUploadDatasets(
  ids: number[],
  workspaceId?: number | null,
  name?: string,
  confirmLabeling = false,
): Promise<UploadCommitResult> {
  // name is sent only when the upload has two or more bundles: the server joins them into one dataset.
  const body = { dataset_ids: ids, name, confirm_labeling: confirmLabeling || undefined };
  return requestJson("/api/datasets/upload-commit", { ...jsonInit("POST", body), workspaceId });
}

export async function waitForUploadMerge(
  result: UploadCommitResult,
  workspaceId: number | null = captureWorkspaceId(),
  signal?: AbortSignal,
): Promise<void> {
  if (result.job_id === null) return;

  while (true) {
    const job = await getJob(result.job_id, workspaceId, signal);
    signal?.throwIfAborted();
    if (job.state === "done") return;
    if (job.state === "failed") {
      let detail = "데이터셋을 하나로 합치지 못했습니다.";
      try {
        const issues = await requestJson<IssuePage>(
          `/api/datasets/${result.datasets[0].id}/issues?after_id=0&limit=1`, { workspaceId, signal },
        );
        detail = issues.items[0]?.detail || detail;
      } catch {
        // Preserve the terminal job failure when issue details are unavailable.
      }
      throw new ApiError(409, detail, { code: "upload_merge_failed" });
    }
    await waitForNextJobPoll();
  }
}

export function discardUploadDatasets(ids: number[], workspaceId?: number | null, keepalive = false): Promise<void> {
  return requestJson("/api/datasets/upload-discard", { ...jsonInit("POST", { dataset_ids: ids }), workspaceId, keepalive });
}

export function getDataset(datasetId: number, workspaceId?: number | null, signal?: AbortSignal): Promise<DatasetDetail> {
  return requestJson(`/api/datasets/${datasetId}`, { workspaceId, signal });
}

export function getDatasetClasses(
  datasetId: number,
  workspaceId?: number | null,
  signal?: AbortSignal,
): Promise<ClassCatalog> {
  return requestJson(`/api/datasets/${datasetId}/classes`, { workspaceId, signal });
}

export function getDatasetImages(
  datasetId: number,
  offset: number,
  limit: number,
  split: string | null = null,
  options: { includeTotal?: boolean; signal?: AbortSignal; workspaceId?: number } = {},
): Promise<{ items: ImageRow[]; total: number | null }> {
  const query = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
  });
  if (split !== null) query.set("split", split);
  if (options.includeTotal === false) query.set("include_total", "false");
  return requestJson(`/api/datasets/${datasetId}/images?${query}`, { signal: options.signal, workspaceId: options.workspaceId });
}

export function getImageAnnotations(
  imageId: number,
  signal?: AbortSignal,
  workspaceId?: number | null,
): Promise<AnnotationResponse> {
  return requestJson(
    `/api/images/${imageId}/annotations`,
    { signal, workspaceId },
  );
}

export function saveImageAnnotations(
  imageId: number,
  boxes: Array<Omit<BoxDto, "id">>,
  workspaceId: number | null | undefined,
  expectedVersion: number,
  expectedCatalogVersion: number,
): Promise<Omit<AnnotationResponse, "width" | "height">> {
  return requestJson(
    `/api/images/${imageId}/annotations`,
    { ...jsonInit("PUT", { boxes, expected_version: expectedVersion, expected_catalog_version: expectedCatalogVersion }), workspaceId },
  );
}

export function setDatasetLabelingConfirmed(
  datasetId: number,
  confirmed: boolean,
): Promise<{ id: number; labeling_confirmed_at: string | null }> {
  return requestJson(
    `/api/datasets/${datasetId}/labeling-confirmation`,
    { method: confirmed ? "POST" : "DELETE" },
  );
}

export function renameDatasetClass(
  datasetId: number,
  classId: number,
  name: string,
  expectedCatalogVersion?: number,
  workspaceId?: number | null,
): Promise<ClassRow & ClassCatalog> {
  return requestJson(
    `/api/datasets/${datasetId}/classes/${classId}`,
    { ...jsonInit("PATCH", { name, expected_catalog_version: expectedCatalogVersion }), workspaceId },
  );
}

export function imageResourceUrl(imageId: number, kind: "file" | "thumb" = "file") {
  return `/api/images/${imageId}/${kind}`;
}

export function getJob(jobId: number, workspaceId?: number | null, signal?: AbortSignal): Promise<Job> {
  return requestJson(`/api/jobs/${jobId}`, { workspaceId, signal });
}

export function jobPolygonSamplePath(jobId: number, revision: string): string {
  // revision 은 주소를 계획마다 다르게 해서 예전 미리보기가 캐시에서 나오지 않게 한다
  return `/api/jobs/${jobId}/polygon-sample?revision=${revision.slice(0, 16)}`;
}

export function resolveJobClassConflicts(
  jobId: number,
  resolution: ClassResolutionRequest,
  workspaceId?: number | null,
): Promise<{ job_id: number }> {
  return requestJson(
    `/api/jobs/${jobId}/class-resolution`,
    { ...jsonInit("POST", resolution), workspaceId },
  );
}

export async function getAllIssues(
  datasetId: number, workspaceId: number | null = captureWorkspaceId(), signal?: AbortSignal,
): Promise<IssueRow[]> {
  const items: IssueRow[] = [];
  let afterId: number | undefined = 0;
  while (true) {
    const position: string = afterId === undefined ? `offset=${items.length}` : `after_id=${afterId}`;
    const page: IssuePage = await requestJson<IssuePage>(
      `/api/datasets/${datasetId}/issues?${position}&limit=1000`,
      { workspaceId, signal },
    );
    items.push(...page.items);
    if (!page.items.length || page.next_after_id === null) break;
    // Older servers ignore after_id and return an offset page with a total.
    if (page.next_after_id === undefined && (page.total === null || items.length >= page.total)) break;
    afterId = page.next_after_id;
  }
  return items;
}

export async function downloadResponse(
  path: string,
  init?: ApiRequestInit,
): Promise<Blob> {
  const response = await responseOrThrow(await apiFetch(path, init));
  return response.blob();
}

export interface AdminWorkspaceUsage {
  id: number;
  kind: "personal" | "team";
  name: string;
  bytes_used: number;
  limit_bytes: number | null;
  quota_override: boolean;
}

export interface AdminUserWorkspaceRow extends AdminWorkspaceUsage {
  role: WorkspaceRole;
}

export interface AdminWorkspaceRow extends AdminWorkspaceUsage {
  owner_user_id: number | null;
  member_count: number;
}

export interface AdminUserRow {
  id: number;
  email: string | null;
  username: string | null;
  created_at: string;
  login_methods: string[];
  bytes_used: number;
  limit_bytes: number;
  workspaces: AdminUserWorkspaceRow[];
}

export interface AdminQuotaUpdateResponse {
  user_id: number;
  limit_bytes: number;
}

export interface AdminWorkspaceQuotaUpdateResponse {
  workspace_id: number;
  limit_bytes: number;
}

export interface AdminOverview {
  user_count: number;
  storage_total_bytes: number;
}

export interface StorageQuota {
  used_bytes: number;
  referenced_bytes: number;
  workspace_used_bytes: number;
  limit_bytes: number | null;
  team_limit_bytes: number | null;
}

interface CachedQuota {
  request: Promise<StorageQuota>;
  value?: StorageQuota;
}

let storageQuotaToken: string | null = null;
const storageQuotas = new Map<number | null, CachedQuota>();

export const STORAGE_QUOTA_INVALIDATED_EVENT = "annodock:storage-quota-invalidated";

export function getCachedStorageQuota(tokenKey: string | null, workspaceId: number | null): StorageQuota | null {
  return tokenKey === storageQuotaToken ? storageQuotas.get(workspaceId)?.value ?? null : null;
}

export function getStorageQuota(
  tokenKey: string, workspaceId: number | null = captureWorkspaceId(),
): Promise<StorageQuota> {
  if (storageQuotaToken !== tokenKey) {
    storageQuotas.clear();
    storageQuotaToken = tokenKey;
  }
  const cached = storageQuotas.get(workspaceId);
  if (cached) return cached.request;
  const request = requestJson<StorageQuota>("/api/storage", { workspaceId });
  const entry: CachedQuota = { request };
  storageQuotas.set(workspaceId, entry);
  void request.then(quota => { entry.value = quota; }, () => {
    if (storageQuotas.get(workspaceId) === entry) storageQuotas.delete(workspaceId);
  });
  return request;
}

export function resetStorageQuotaCache(): void {
  storageQuotaToken = null;
  storageQuotas.clear();
}

export function invalidateStorageQuotaCache(): void {
  resetStorageQuotaCache();
  window.dispatchEvent(new Event(STORAGE_QUOTA_INVALIDATED_EVENT));
}

export function getAdminAccess(signal?: AbortSignal): Promise<{ admin: boolean }> {
  return requestJson("/api/admin/access", { workspaceId: null, signal });
}

export function getAdminOverview(signal?: AbortSignal): Promise<AdminOverview> {
  return requestJson("/api/admin/overview", { workspaceId: null, signal });
}

export function getAdminUsers(signal?: AbortSignal): Promise<{ users: AdminUserRow[] }> {
  return requestJson("/api/admin/users", { workspaceId: null, signal });
}

export function getAdminWorkspaces(signal?: AbortSignal): Promise<{ workspaces: AdminWorkspaceRow[] }> {
  return requestJson("/api/admin/workspaces", { workspaceId: null, signal });
}

export function updateAdminUserQuota(
  userId: number,
  limitBytes: number,
): Promise<AdminQuotaUpdateResponse> {
  return requestJson(
    `/api/admin/users/${userId}/quota`,
    { ...jsonInit("PATCH", { limit_bytes: limitBytes }), workspaceId: null },
  );
}

export function updateAdminWorkspaceQuota(
  workspaceId: number,
  limitBytes: number,
): Promise<AdminWorkspaceQuotaUpdateResponse> {
  return requestJson(
    `/api/admin/workspaces/${workspaceId}/quota`,
    { ...jsonInit("PATCH", { limit_bytes: limitBytes }), workspaceId: null },
  );
}

export function deleteAdminUser(userId: number, confirm = false): Promise<void> {
  const suffix = confirm ? "?confirm=true" : "";
  return requestJson(`/api/admin/users/${userId}${suffix}`, { ...jsonInit("DELETE"), workspaceId: null });
}


export function getImage(imageId: number, workspaceId?: number | null): Promise<ImageRow> {
  return requestJson(`/api/images/${imageId}`, { workspaceId });
}
export function claimDatasetImage(datasetId: number, split: string | null, workspaceId: number): Promise<{image: ImageRow | null; position?: number}> {
  return requestJson(`/api/datasets/${datasetId}/claim`, { ...jsonInit("POST", { split }), workspaceId });
}
export function completeImage(imageId: number, workspaceId: number): Promise<ImageRow> {
  return requestJson(`/api/images/${imageId}/complete`, { method: "POST", workspaceId });
}
export function uncompleteImage(imageId: number, workspaceId: number): Promise<ImageRow> {
  return requestJson(`/api/images/${imageId}/uncomplete`, { method: "POST", workspaceId });
}
export function assignImage(imageId: number, assigneeId: number | null, workspaceId: number): Promise<ImageRow> {
  return requestJson(`/api/images/${imageId}/assignment`, { ...jsonInit("PATCH", { assignee_id: assigneeId }), workspaceId });
}
export interface DatasetProgress extends DatasetProgressSummary {
  imported_labeled: number;
  members: Array<{user_id: number; in_progress: number; labeled: number}>;
}
export function getDatasetProgress(id: number, workspaceId: number): Promise<DatasetProgress> {
  return requestJson(`/api/datasets/${id}/progress`, { workspaceId });
}
export function distributeDatasetAssignments(id: number, userIds: number[], workspaceId: number): Promise<{assigned: Record<string, number>}> {
  return requestJson(`/api/datasets/${id}/assignments/distribute`, { ...jsonInit("POST", { user_ids: userIds }), workspaceId });
}
export function reclaimDatasetAssignments(id: number, userId: number, workspaceId: number): Promise<{reclaimed: number}> {
  return requestJson(`/api/datasets/${id}/assignments/reclaim`, { ...jsonInit("POST", { user_id: userId }), workspaceId });
}

export interface MarketListing {
  id: number;
  title: string;
  field: string | null;
  price: number | null;
  label_type: "bbox" | "polygon";
  seller_name: string;
  description: string;
  image_count: number;
  class_names: string[];
  preview_count: number;
  /** A published listing has its own card image (16:7) when an admin placed one. */
  has_cover?: boolean;
}
export type MarketCard = Omit<MarketListing, "id" | "label_type" | "image_count"> & {
  id: number | string;
  image_count: number | null;
  label_type: MarketListing["label_type"] | null;
  status?: "published" | "draft" | "unlisted";
  thumbnail?: string | null;
};
export interface MarketCatalog { fields: string[]; listings: MarketCard[] }
export interface AdminMarketListing extends MarketListing {
  has_test_model?: boolean;
  test_state?: "unprepared" | "queued" | "running" | "ready" | "failed";
  field_from_source: boolean;
  dataset_id: number;
  source_folder: string;
  status: "draft" | "published";
  updated_at: string;
}
export interface MarketImportCounts { images: number; annotations: number; empty: number; added: number }
export interface MarketImportReport {
  labeling?: { images: number; added: number };
  bbox: MarketImportCounts;
  polygon: MarketImportCounts;
  excluded: { path: string; reason: string }[];
  issues: { kind: string; path: string; detail: string }[];
}
export interface MarketImportJob {
  id: number;
  created_at: string;
  updated_at: string;
  kind: "dataset" | "labeling";
  label_type: "bbox" | "polygon" | null;
  source_folder: string;
  state: "queued" | "running" | "done" | "failed";
  phase: string;
  report: MarketImportReport | null;
  error: string | null;
  progress: { processed: number; total: number } | null;
}
export interface MarketSource {
  /** Relative NAS path, separate from the stable import key in name. */
  path: string;
  name: string;
  registered: boolean;
  last_import: MarketImportJob | null;
  last_labeling_import: MarketImportJob | null;
  labeling_label_type: "bbox" | "polygon" | null;
}
// 단가 · 남은 장수는 공개 목록을 받는 운영 서비스가 아직 주지 않을 수 있어 없을 수도 있다.
export type LabelingListing = Pick<MarketListing, "id" | "title" | "label_type" | "seller_name" | "description" | "image_count" | "preview_count"> & {
  /** 크레딧 단가 — 객체 1개 · 더 그릴 것이 없는 그림 1장 */
  price_object?: number;
  price_empty?: number;
  /** 지금 새로 받을 수 있는 그림 수 */
  remaining?: number;
};
export type AdminLabelingListing = LabelingListing & Pick<AdminMarketListing, "dataset_id" | "source_folder" | "status" | "updated_at"> & {
  classes: { class_id: number; name: string }[];
};
export type NasLabelingSource = Omit<LabelingListing, "id" | "label_type" | "image_count" | "price_object" | "price_empty" | "remaining"> & {
  id: string;
  status: "unlisted";
  label_type: null;
  image_count: null;
  media_type: "image" | "video";
  thumbnail?: string | null;
};
export type LabelingCard = (LabelingListing & {status?: AdminLabelingListing["status"]; thumbnail?: string | null}) | NasLabelingSource;
export type AdminLabelingCard = (AdminLabelingListing & {thumbnail?: string | null}) | NasLabelingSource;
export interface AdminLabelingCatalog { listings: AdminLabelingCard[]; nas_error?: string }
export type LabelingListingUpdate = Pick<AdminLabelingListing, "title" | "description" | "status">
  & Partial<Pick<AdminLabelingListing, "price_object" | "price_empty">>;

export function getLabelingMarketListings(signal?: AbortSignal): Promise<{ listings: LabelingListing[] }> {
  return requestJson("/api/labeling-market/listings", { workspaceId: null, signal });
}
export function getLabelingMarketPreview(id: number, n: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`/api/labeling-market/listings/${id}/preview/${n}`, { workspaceId: null, signal });
}
function marketSourceUrl(name: string) {
  return `/api/admin/market/sources/${name.split("/").map(encodeURIComponent).join("/")}`;
}
export function startAdminLabelingImport(name: string, labelType: "bbox" | "polygon"): Promise<MarketImportJob> {
  return requestJson(`${marketSourceUrl(name)}/labeling-import`, {
    ...jsonInit("POST", { label_type: labelType }), workspaceId: null,
  });
}
export function getAdminLabelingListings(signal?: AbortSignal): Promise<AdminLabelingCatalog> {
  return requestJson("/api/admin/labeling-market/listings", { workspaceId: null, signal });
}
export function updateAdminLabelingListing(id: number, body: LabelingListingUpdate): Promise<AdminLabelingListing> {
  return requestJson(`/api/admin/labeling-market/listings/${id}`, { ...jsonInit("PATCH", body), workspaceId: null });
}
/** 항목에 참여자가 고를 클래스 하나를 더한다 (지우기 · 이름 바꾸기 없음). 같은 이름이면 409. */
export function addAdminLabelingClass(id: number, name: string): Promise<{ classes: AdminLabelingListing["classes"] }> {
  return requestJson(`/api/admin/labeling-work/listings/${id}/classes`, { ...jsonInit("POST", { name }), workspaceId: null });
}
export type MarketListingUpdate = Pick<AdminMarketListing, "title" | "price" | "description" | "status"> & { field?: string | null };

export function getMarketListings(signal?: AbortSignal): Promise<{ fields: string[]; listings: MarketListing[] }> {
  return requestJson("/api/market/listings", { workspaceId: null, signal });
}
async function catalogForAdmin<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
  try {
    if (!(await getAdminAccess(signal)).admin) return null;
    return await read();
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return null;
    throw error;
  }
}
export function getStoreCatalog(signal?: AbortSignal): Promise<MarketCatalog | null> {
  return catalogForAdmin(() => requestJson<MarketCatalog>("/api/admin/market/store-catalog", { workspaceId: null, signal }), signal);
}
export function getLabelingStudioCatalog(signal?: AbortSignal): Promise<AdminLabelingCatalog | null> {
  // The studio page shows an admin the unregistered NAS folders too; the admin tab does not.
  return catalogForAdmin(() => requestJson<AdminLabelingCatalog>("/api/admin/labeling-market/listings?include_nas=true", { workspaceId: null, signal }), signal);
}
export function getMarketPreview(id: number, n: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`/api/market/listings/${id}/preview/${n}`, { workspaceId: null, signal });
}
export function getMarketCover(id: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`/api/market/listings/${id}/cover`, { workspaceId: null, signal });
}
/** A listing's folder tabs and the first twelve labeled photos of one folder (the preview never pages further). */
export type MarketBrowsePage = {
  folders: { name: string; count: number }[];
  folder: string;
  total: number;
  classes: MarketPreviewLabels["classes"];
  images: (MarketPreviewImage & { id: number })[];
};
const browseQuery = (folder: string | null) => folder === null ? "" : `?${new URLSearchParams({ folder })}`;
export function getMarketBrowse(id: number, folder: string | null, signal?: AbortSignal): Promise<MarketBrowsePage> {
  return requestJson(`/api/market/listings/${id}/browse${browseQuery(folder)}`, { workspaceId: null, signal });
}
export function getAdminMarketBrowse(id: number, folder: string | null, signal?: AbortSignal): Promise<MarketBrowsePage> {
  return requestJson(`/api/admin/market/listings/${id}/browse${browseQuery(folder)}`, { workspaceId: null, signal });
}
export function getMarketImage(id: number, imageId: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`/api/market/listings/${id}/images/${imageId}`, { workspaceId: null, signal });
}
export function getAdminMarketImage(id: number, imageId: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`/api/admin/market/listings/${id}/images/${imageId}`, { workspaceId: null, signal });
}
/** `classes` — 가져올 상품 클래스와 (바꿀 때) 프로젝트에서 쓸 이름. 없으면 모든 클래스를 제 이름으로 가져온다. */
export type MarketImportTarget = ({ project_id: number } | { project_name: string })
  & { dataset_name: string; classes?: Array<{ name: string; rename?: string }> };
/** Copies a published listing's dataset, under the given name, into a project of the active workspace: an existing one, or a new one of that name. */
export function importMarketListing(id: number, target: MarketImportTarget): Promise<{ project_id: number; dataset_id: number; name: string; image_count: number }> {
  return requestJson(`/api/market/listings/${id}/import`, jsonInit("POST", target));
}
/** A folder's subfolders, and how many images sit directly in it. */
export function getAdminMarketSources(path = "", signal?: AbortSignal): Promise<{ root: string; sources: MarketSource[]; image_count: number }> {
  return requestJson(`/api/admin/market/sources?${new URLSearchParams({ path })}`, { workspaceId: null, signal });
}
export interface SourcePreview {
  snapshot: string;
  total: number;
}
export interface SourcePreviewImage {
  path: string;
  width: number;
  height: number;
  state: "labeled" | "unlabeled" | "empty" | "invalid";
  shapes: {name: string; source_id: number | null; cx: number; cy: number; w: number; h: number; points: number[] | null}[];
}
export function getSourcePreview(path: string, signal: AbortSignal): Promise<SourcePreview> {
  return requestJson(`/api/admin/market/source-preview?${new URLSearchParams({ path })}`, { workspaceId: null, signal });
}
export function sourcePreviewUrl(path: string, snapshot: string, position: number, part: "labels" | "image" | "thumb") {
  return `/api/admin/market/source-preview/${position}/${part}?${new URLSearchParams({ path, snapshot })}`;
}
export function getSourcePreviewImage(path: string, snapshot: string, position: number, signal: AbortSignal): Promise<SourcePreviewImage> {
  return requestJson(sourcePreviewUrl(path, snapshot, position, "labels"), { workspaceId: null, signal });
}
export function startAdminMarketImport(name: string): Promise<MarketImportJob> {
  return requestJson(`${marketSourceUrl(name)}/import`, { ...jsonInit("POST"), workspaceId: null });
}
export function getAdminMarketImport(id: number, signal?: AbortSignal): Promise<MarketImportJob> {
  return requestJson(`/api/admin/market/imports/${id}`, { workspaceId: null, signal });
}
export function getAdminMarketListings(signal?: AbortSignal): Promise<{ fields: string[]; listings: AdminMarketListing[] }> {
  return requestJson("/api/admin/market/listings", { workspaceId: null, signal });
}
export function getAdminMarketPreview(id: number, n: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`/api/admin/market/listings/${id}/preview/${n}`, { workspaceId: null, signal });
}
/** Normalized (0–1) label geometry; points is a flat x,y list for polygons. */
export type MarketPreviewShape = { class_id: number; cx: number; cy: number; w: number; h: number; points: number[] | null };
export type MarketPreviewImage = { width: number; height: number; shapes: MarketPreviewShape[] };
export type MarketPreviewLabels = { classes: { id: number; name: string; color: string }[]; images: MarketPreviewImage[] };
export function getAdminMarketPreviewLabels(id: number, signal?: AbortSignal): Promise<MarketPreviewLabels> {
  return requestJson(`/api/admin/market/listings/${id}/preview-labels`, { workspaceId: null, signal });
}
export function getAdminLabelingPreview(id: number, n: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`/api/admin/labeling-market/listings/${id}/preview/${n}`, { workspaceId: null, signal });
}
export function updateAdminMarketListing(id: number, body: MarketListingUpdate | { prepare_model: true }): Promise<AdminMarketListing> {
  return requestJson(`/api/admin/market/listings/${id}`, { ...jsonInit("PATCH", body), workspaceId: null });
}
export function deleteAdminMarketListing(id: number): Promise<void> {
  return requestJson(`/api/admin/market/listings/${id}`, { ...jsonInit("DELETE"), workspaceId: null });
}
