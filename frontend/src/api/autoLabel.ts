import { jsonInit, requestJson } from "./client";

export type Decision = "pass" | "fail" | null;
export interface AutoLabelJob {
  id: number;
  dataset_id: number;
  dataset_name: string;
  project_id: number;
  thumbnail_image_id: number | null;
  model: string;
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

export function startAutoLabels(input: { dataset_ids: number[]; class_names: string[]; threshold: number }) {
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
