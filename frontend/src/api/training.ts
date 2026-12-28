import { apiFetch, requestJson, responseOrThrow, type PageResponse, type ProjectClassImageCount, type ProjectMergeClassSource } from "./client";
import type { ClassSource } from "../utils/groupProjectClasses";

export type RunState = "queued" | "running" | "canceling" | "done" | "failed" | "canceled";
export type ArtifactName = "best.pt" | "last.pt" | "results.csv";

export interface ModelPreset {
  name: string;
  type: "preset";
  size_mb: number | null;
}

export type TrainingOptimizer =
  | "Adam"
  | "Adamax"
  | "AdamW"
  | "NAdam"
  | "RAdam"
  | "RMSProp"
  | "SGD"
  | "MuSGD"
  | "auto";

export interface TrainingArguments {
  exclude_unlabeled_images: boolean;
  include_unlabeled_images_in_test: boolean;
  device: 0;
  optimizer: TrainingOptimizer;
  lr0: number;
  lrf: number;
  warmup_epochs: number;
  cos_lr: boolean;
  patience: number;
  augment: boolean;
  mosaic: number;
  mixup: number;
  copy_paste: number;
  close_mosaic: number;
  hsv_h: number;
  hsv_s: number;
  hsv_v: number;
  fliplr: number;
  scale: number;
  translate: number;
  workers: number;
  cache: "none" | "ram" | "disk";
  amp: boolean;
  compile: boolean;
  deterministic: boolean;
  save_period: number;
  multi_scale: number;
}

export type TrainingGoal = "fast" | "balanced" | "accuracy";

export interface TrainingRecommendation {
  goal: TrainingGoal;
  cache: "ram" | "none";
  policy_version: string;
  total_images: number;
  labeled_images: number;
  unlabeled_images: number;
  train_images: number;
  total_instances: number;
  instances_per_image: number;
  small_object_ratio: number;
  epochs: number;
  imgsz: number;
  batch: number;
  optimizer: TrainingOptimizer;
  lr0: number;
  warmup_epochs: number;
  patience: number;
  mosaic: number;
  mixup: number;
  scale: number;
  amp: boolean;
  close_mosaic: number;
  copy_paste: 0;
  compile: boolean;
  effective_max_imgsz: number;
  reasons: string[];
  /** 추천 imgsz에서 데이터셋·결과 클래스별 객체 크기 하위 10% 지점 중 최솟값(px). 박스가 없으면 null. */
  object_px_p10: number | null;
  /** 이 추천이 시작점으로 삼은 지난 학습. 처음 학습이면 null. */
  based_on_run_id: number | null;
  /** 추천 설정 기준 추정치. 실제 배치와 분할 결과에 따라 달라질 수 있다. */
  effective_optimizer: string | null;
  effective_lr0: number | null;
  /** 선택한 학습 목표와 비교 가능한 이력으로 고른 모델과 그 이유. */
  recommended_weights: string;
  recommended_weights_reason: string;
}

export interface TrainingClass {
  name: string;
  sources: ProjectMergeClassSource[];
}

export interface StartTrainingBody extends TrainingArguments {
  run_name?: string;
  weights: string;
  epochs: number;
  imgsz: number;
  batch: number;
  split_mode: "2way" | "3way";
  ratios: Record<string, number>;
  seed?: number;
  extra_dataset_ids?: number[];
  class_map?: TrainingClass[] | null;
  catalog_versions: Record<number, number>;
}

export interface StartTrainingResponse {
  run_id: number;
  warnings: string[];
}

export type RunCheckpoint = "best.pt" | "last.pt";

export interface RunSummary {
  checkpoints?: RunCheckpoint[];
  id: number;
  run_name: string | null;
  origin_workspace?: { kind: "personal" | "team"; name: string };
  created_by?: number;
  dataset_id: number | null;
  dataset_name: string;
  class_names: string[] | null;
  weights: string;
  state: RunState;
  epochs: number;
  epoch: number;
  started_at: string | null;
  finished_at: string | null;
  artifacts_deleted_at: string | null;
}

export interface RunDetail extends RunSummary {
  class_map: Array<{ name: string; sources: ClassSource[] }> | null;
  imgsz: number;
  batch: number;
  split_mode: "2way" | "3way";
  ratios: Record<string, number>;
  seed: number;
  training_args: TrainingArguments;
  error: string | null;
  image_counts: { train: number; valid: number; test: number };
}

export interface RunMetric {
  epoch: number;
  box_loss: number | null;
  cls_loss: number | null;
  dfl_loss: number | null;
  seg_loss: number | null;
  mask_map50: number | null;
  mask_map5095: number | null;
  map50: number | null;
  map5095: number | null;
  lr: Record<string, number> | null;
}

export interface InferenceImageRow {
  id: number;
  image_id: number | null;
  filename: string;
}

export interface InferenceImagePage {
  supports_batch?: boolean;
  split: "valid" | "test";
  items: InferenceImageRow[];
  next_cursor: number | null;
  total: number | null;
}

function jsonPost(body?: unknown): RequestInit {
  return {
    method: "POST",
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  };
}

export interface TrainingInputs {
  project_id: number;
  label_type: "bbox" | "polygon";
  catalog_versions: Record<number, number>;
  datasets: Array<{ id: number; workspace_id: number; name: string; image_count: number }>;
  projects: Array<{
    id: number;
    name: string;
    label_type: "bbox" | "polygon";
    classes: Array<ProjectClassImageCount & { annotation_count: number }>;
  }>;
}

export function getTrainingInputs(datasetId: number, extraDatasetIds: number[], signal: AbortSignal) {
  const query = new URLSearchParams();
  for (const id of extraDatasetIds) query.append("extra_dataset_ids", String(id));
  return requestJson<TrainingInputs>(
    `/api/datasets/${datasetId}/training-inputs${query.size ? `?${query}` : ""}`, { signal },
  );
}

export const getModels = (labelType: "bbox" | "polygon" = "bbox", signal?: AbortSignal) =>
  requestJson<ModelPreset[]>(`/api/models${labelType === "polygon" ? "?label_type=polygon" : ""}`, { signal });

export function getTrainingRecommendation(
  datasetId: number,
  options: {
    goal: TrainingGoal;
    weights: string;
    imgsz: number;
    multiScale: number;
    trainRatio: number;
    validRatio: number;
    testRatio?: number;
    seed?: number;
    classMap: TrainingClass[] | null;
    catalogVersions: TrainingInputs["catalog_versions"];
    excludeUnlabeledImages: boolean;
    includeUnlabeledImagesInTest: boolean;
    extraDatasetIds?: number[];
  },
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    goal: options.goal,
    weights: options.weights,
    imgsz: String(options.imgsz),
    multi_scale: String(options.multiScale),
    train_ratio: String(options.trainRatio),
    valid_ratio: String(options.validRatio),
    exclude_unlabeled_images: String(options.excludeUnlabeledImages),
    include_unlabeled_images_in_test: String(options.includeUnlabeledImagesInTest),
  });
  if (options.testRatio !== undefined) query.set("test_ratio", String(options.testRatio));
  if (options.seed !== undefined) query.set("seed", String(options.seed));
  for (const id of options.extraDatasetIds ?? []) query.append("extra_dataset_ids", String(id));
  return requestJson<TrainingRecommendation>(
    `/api/datasets/${datasetId}/training-recommendation?${query}`,
    { ...jsonPost({ class_map: options.classMap, catalog_versions: options.catalogVersions }), signal },
  );
}

export const startTraining = (datasetId: number, body: StartTrainingBody) =>
  requestJson<StartTrainingResponse>(
    `/api/datasets/${datasetId}/train`,
    jsonPost(body),
  );

export type RunGroup = "running" | "ended";

export function getRuns(group: RunGroup, offset: number, limit: number, signal: AbortSignal,
  options?: { forAutoLabel: boolean }) {
  const query = new URLSearchParams({ group, offset: String(offset), limit: String(limit) });
  if (options?.forAutoLabel) query.set("for_auto_label", "true");
  return requestJson<PageResponse<RunSummary> & { other_total: number }>(`/api/runs?${query}`, { signal });
}

export type RunStatus = RunSummary & { market_trial?: boolean } & Pick<RunDetail, "split_mode" | "error" | "class_map">;

/** 마켓 상품의 구매 전 테스트 모델 run. 다시 학습이 끝나면 더 좋은 쪽만 남는다. */
export interface MarketRun extends RunSummary {
  listing_id: number;
  listing_title: string;
  workspace_id: number;
}

export const getMarketRuns = (signal: AbortSignal) =>
  requestJson<{ items: MarketRun[] }>("/api/admin/market-runs", { signal, workspaceId: null });

// workspaceId: 마켓 관리가 여는 run 은 지금 워크스페이스가 아니라 run 이 든 워크스페이스로 읽는다.
export const getRunStatus = (runId: number, signal: AbortSignal, workspaceId?: number) =>
  requestJson<RunStatus>(`/api/runs/${runId}/status`, { signal, workspaceId });

export const getRunMetrics = (runId: number, signal?: AbortSignal, fromEpoch?: number, workspaceId?: number) =>
  requestJson<RunMetric[]>(`/api/runs/${runId}/metrics${fromEpoch === undefined ? "" : `?from_epoch=${fromEpoch}`}`, { signal, workspaceId });

export async function getRunLog(
  runId: number, signal: AbortSignal, onOutput: (text: string) => void, workspaceId?: number,
): Promise<string> {
  const response = await responseOrThrow(
    await apiFetch(`/api/runs/${runId}/log?terminal=true`, { signal, cache: "no-store", workspaceId }),
  );
  if (!response.body) return "";
  const reader = response.body.pipeThrough(new TextDecoderStream(), { signal }).getReader();
  let output = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return output;
    // Each connection starts with a fresh tail. Bound even an unterminated progress line.
    output = (output + value).slice(-256 * 1024);
    onOutput(output);
  }
}

export const cancelRun = (runId: number, workspaceId?: number) =>
  requestJson<{ run_id: number; state: "canceled" }>(
    `/api/runs/${runId}/cancel`,
    { ...jsonPost(), workspaceId },
  );

export async function deleteRun(runId: number): Promise<void> {
  await responseOrThrow(await apiFetch(`/api/runs/${runId}?confirm=true`, {
    method: "DELETE",
  }));
}

export function artifactUrl(runId: number, name: ArtifactName) {
  return `/api/runs/${runId}/artifacts/${name}`;
}

export function runInferenceThumbUrl(runId: number, runImageId: number) {
  return `/api/runs/${runId}/inference-images/${runImageId}/thumb`;
}

export function getRunInferenceImages(
  runId: number,
  offset = 0,
  limit = 12,
  signal?: AbortSignal,
  trial?: string,
  workspaceId?: number,
): Promise<InferenceImagePage> {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (trial) return requestJson(`/api/market/listings/${runId}/trial/images?${trial}&${query}`, { signal });
  return requestJson(`/api/runs/${runId}/inference-images?${query}`, { signal, workspaceId });
}

export async function inferRunBatch(
  runId: number, ids: number[], selected: number | null, signal: AbortSignal, trial?: string, workspaceId?: number,
): Promise<Map<number, Blob>> {
  const response = await responseOrThrow(await apiFetch(
    trial ? `/api/market/listings/${runId}/trial/predict?${trial}` : `/api/runs/${runId}/inference-batch`,
    { ...jsonPost({ ids, selected }), signal, workspaceId },
  ));
  const parts = await response.formData();
  const images = new Map<number, Blob>();
  for (const id of ids) {
    const part = parts.get(String(id));
    if (part instanceof Blob) images.set(id, part);
  }
  return images;
}

export async function inferRunImage(
  runId: number,
  runImageId: number,
  signal?: AbortSignal,
  workspaceId?: number,
): Promise<Blob> {
  const response = await responseOrThrow(await apiFetch(
    `/api/runs/${runId}/inference-images/${runImageId}`,
    { method: "POST", signal, workspaceId },
  ));
  return response.blob();
}
