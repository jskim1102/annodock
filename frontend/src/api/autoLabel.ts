import { ApiError, captureWorkspaceId, jsonInit, requestJson, type ApiRequestInit } from "./client";
import type { RunCheckpoint } from "./training";

export type Decision = "pass" | "fail" | null;
export interface AutoLabelJob {
  id: number;
  dataset_id: number;
  dataset_name: string;
  project_id: number;
  thumbnail_image_id: number | null;
  model: string;
  weight_source?: { label: string; size: number } | null;
  model_class_id: number;
  class_name: string;
  model_classes: { class_id: number; name: string; prompt?: string }[];
  threshold: number;
  status: "queued" | "running" | "ready";
  total: number;
  processed: number;
  reviewed: number;
  cursor: number;
  version: number;
  updated_at: string;
}

export interface AutoLabelFrame {
  image_id: number;
  filename: string;
  width: number;
  height: number;
  decision: Decision;
  threshold: number | null;
}

export interface Detection {
  class_id?: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
  confidence: number;
}

export type ReviewBox = Pick<Detection, "cx" | "cy" | "w" | "h"> & { name: string; confidence?: number };
export type ReviewClass = { class_id: number; name: string; color: string; model_name?: string };
export type AutoLabelReviewData = AutoLabelJob & {
  frames: AutoLabelFrame[];
  project_classes: string[];
  review_classes: ReviewClass[];
};
export type ReviewPage = { items: Detection[][]; edits: (ReviewBox[] | null)[] };
export interface AutoLabelUpdate {
  version: number;
  cursor: number;
  threshold: number;
  edit?: { position: number; boxes: ReviewBox[] | null };
  vote?: { position: number; decision: Decision; threshold: number | null };
}

const base = "/api/auto-labeling";

export function listAutoLabels(signal?: AbortSignal) {
  return requestJson<{ items: AutoLabelJob[] }>(base, { signal });
}

type JobInput = { dataset_ids: number[]; threshold: number };

async function requestWeightJob(path: string, init: ApiRequestInit) {
  // Only retry explicit queue timeouts. A network error may mean the job already exists.
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestJson<{ ids: number[] }>(path, init);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 429 || !error.retryAfterMs || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, error.retryAfterMs));
    }
  }
}

export function startRunAutoLabels(input: JobInput & { run_id: number; checkpoint: RunCheckpoint }) {
  return requestWeightJob(base + "/weights/run", { ...jsonInit("POST", input), workspaceId: captureWorkspaceId() });
}

export async function uploadAutoLabels(input: JobInput, file: File, onUploadProgress: (progress: number) => void) {
  const workspaceId = captureWorkspaceId();
  const format = file.name.toLowerCase().endsWith(".pt") ? "pt" : "onnx";
  // During a rolling update, don't send a large private file to an older API.
  const options = await requestJson<{ upload_formats?: string[]; weight_chunk_bytes?: number; weight_error?: string | null }>(
    base + "/options", { workspaceId });
  if (options.weight_error) throw new Error(options.weight_error);
  if (!options.upload_formats?.includes(format)) throw new Error("서버에서 가중치 업로드 기능을 준비 중입니다.");
  const params = new URLSearchParams({ threshold: String(input.threshold), format });
  for (const id of input.dataset_ids) params.append("dataset_ids", String(id));
  const headers = { "Content-Type": "application/octet-stream" };
  const chunk = options.weight_chunk_bytes;
  if (file.size > 4 * 1024 ** 2 && !chunk) throw new Error("분할 업로드를 지원하는 서버로 업데이트해야 합니다.");
  if (!chunk || file.size <= chunk) {
    return requestWeightJob(base + "/weights/upload?" + params, {
      method: "POST", body: file, headers, workspaceId, onUploadProgress, uploadResponseTimeoutMs: 150_000,
    });
  }
  const token = crypto.randomUUID().replaceAll("-", "");
  const parts = base + "/weights/parts/" + token + "?" + new URLSearchParams({ format, size: String(file.size) });
  try {
    for (let offset = 0; offset < file.size; offset += chunk) {
      const end = Math.min(offset + chunk, file.size);
      await requestJson<void>(parts + "&offset=" + offset, {
        method: "PUT", workspaceId, headers, body: file.slice(offset, end),
        onUploadProgress: value => onUploadProgress((offset + (end - offset) * value) / file.size),
      });
      onUploadProgress(end / file.size);
    }
    params.set("upload_id", token);
    params.set("size", String(file.size));
    return await requestWeightJob(base + "/weights/upload?" + params, { method: "POST", workspaceId });
  } catch (error) {
    // Server cleanup also expires abandoned uploads if the browser goes offline.
    void requestJson<void>(parts, { method: "DELETE", workspaceId }).catch(() => {});
    throw error;
  }
}

export function startAutoLabels(input: JobInput & { class_names: string[] }) {
  return requestJson<{ ids: number[] }>(base, jsonInit("POST", input));
}

export function discardAutoLabel(id: number, version: number) {
  return requestJson<void>(base + "/" + id + "?version=" + version, { method: "DELETE" });
}

export function getAutoLabel(id: number, signal?: AbortSignal) {
  return requestJson<AutoLabelReviewData>(base + "/" + id, { signal });
}

// Batches of 32 frames, ordered from the zero-based start position.
export function getAutoLabelBoxes(id: number, start: number, signal?: AbortSignal) {
  return requestJson<ReviewPage>(base + "/" + id + "/boxes?start=" + start, { signal });
}

export function saveAutoLabel(id: number, update: AutoLabelUpdate) {
  return requestJson<{ version: number; updated_at: string }>(base + "/" + id, jsonInit("PATCH", update));
}

export function completeAutoLabel(id: number, version: number) {
  return requestJson<{ pass_id: number; fail_id: number }>(base + "/" + id + "/complete", jsonInit("POST", { version }));
}
