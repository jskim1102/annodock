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

export interface TrainingRecommendation {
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
  optimizer: "auto";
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
}

export interface TrainingClass {
  name: string;
  sources: ProjectMergeClassSource[];
}

export interface StartTrainingBody extends TrainingArguments {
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

export interface RunSummary {
  id: number;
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
  datasets: Array<{ id: number; name: string; image_count: number }>;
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
    weights: string;
    imgsz: number;
    multiScale: number;
    trainRatio: number;
    excludeUnlabeledImages: boolean;
    includeUnlabeledImagesInTest: boolean;
    extraDatasetIds?: number[];
  },
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    weights: options.weights,
    imgsz: String(options.imgsz),
    multi_scale: String(options.multiScale),
    train_ratio: String(options.trainRatio),
    exclude_unlabeled_images: String(options.excludeUnlabeledImages),
    include_unlabeled_images_in_test: String(options.includeUnlabeledImagesInTest),
  });
  for (const id of options.extraDatasetIds ?? []) query.append("extra_dataset_ids", String(id));
  return requestJson<TrainingRecommendation>(
    `/api/datasets/${datasetId}/training-recommendation?${query}`, { signal },
  );
}

export const startTraining = (datasetId: number, body: StartTrainingBody) =>
  requestJson<StartTrainingResponse>(
    `/api/datasets/${datasetId}/train`,
    jsonPost(body),
  );

export type RunGroup = "running" | "ended";

export function getRuns(group: RunGroup, offset: number, limit: number, signal: AbortSignal) {
  const query = new URLSearchParams({ group, offset: String(offset), limit: String(limit) });
  return requestJson<PageResponse<RunSummary> & { other_total: number }>(`/api/runs?${query}`, { signal });
}

export type RunStatus = RunSummary & Pick<RunDetail, "split_mode" | "error" | "class_map">;

export const getRunStatus = (runId: number, signal: AbortSignal) =>
  requestJson<RunStatus>(`/api/runs/${runId}/status`, { signal });

export const getRunMetrics = (runId: number, signal?: AbortSignal, fromEpoch?: number) =>
  requestJson<RunMetric[]>(`/api/runs/${runId}/metrics${fromEpoch === undefined ? "" : `?from_epoch=${fromEpoch}`}`, { signal });

export async function getRunLog(runId: number, signal?: AbortSignal): Promise<string> {
  const response = await responseOrThrow(
    await apiFetch(`/api/runs/${runId}/log?tail=200`, { signal }),
  );
  return response.text();
}

export const cancelRun = (runId: number) =>
  requestJson<{ run_id: number; state: "canceled" }>(
    `/api/runs/${runId}/cancel`,
    jsonPost(),
  );

export async function deleteRunArtifacts(runId: number): Promise<void> {
  await responseOrThrow(await apiFetch(`/api/runs/${runId}/artifacts`, {
    method: "DELETE",
  }));
}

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
  cursor: number | null = null,
  limit = 12,
  signal?: AbortSignal,
): Promise<InferenceImagePage> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor !== null) query.set("cursor", String(cursor));
  return requestJson(`/api/runs/${runId}/inference-images?${query}`, { signal });
}

export async function inferRunImage(
  runId: number,
  runImageId: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await responseOrThrow(await apiFetch(
    `/api/runs/${runId}/inference-images/${runImageId}`,
    { method: "POST", signal },
  ));
  return response.blob();
}
