import { downloadResponse, jsonInit, requestJson } from "./client";

// 라벨링 참여 · 검수 — specs/labeling-work/api.md. 워크스페이스와 상관없는 경로라 헤더를 보내지 않는다.

/** 좌표는 annotations API 와 같은 0~1 정규화 값. */
export interface WorkBox {
  id?: number;
  class_id: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
  points?: number[] | null;
}

export interface WorkClass {
  class_id: number;
  name: string;
}

export interface WorkPrices {
  object: number;
  empty: number;
}

export interface WorkTask {
  task_id: number;
  listing_id: number;
  listing_title: string;
  label_type: "bbox" | "polygon";
  image: { width: number; height: number };
  classes: WorkClass[];
  boxes: WorkBox[];
  version: number;
  changed: boolean;
  expires_at: string;
  reject_reason: string | null;
  prices: WorkPrices;
}

export type SubmissionStatus = "pending" | "approved" | "rejected";

export interface MyWork {
  credits: number;
  counts: Record<SubmissionStatus, number>;
  active: {
    task_id: number;
    listing_id: number;
    listing_title: string;
    expires_at: string;
    reject_reason: string | null;
  }[];
  submissions: {
    submission_id: number;
    listing_title: string;
    status: SubmissionStatus;
    counted_objects: number;
    credits: number;
    reject_reason: string | null;
    submitted_at: string;
    reviewed_at: string | null;
  }[];
}

export interface ReviewRow {
  submission_id: number;
  listing_id: number;
  listing_title: string;
  user: { user_id: number; name: string; email: string };
  status: SubmissionStatus;
  counted_objects: number;
  credits: number;
  submitted_at: string;
  reviewed_at: string | null;
  reject_reason: string | null;
}

export interface ReviewChange {
  kind: "added" | "changed" | "deleted" | "same";
  base: WorkBox | null;
  submitted: WorkBox | null;
  counted: boolean;
}

export interface ReviewDetail extends ReviewRow {
  image: { width: number; height: number };
  classes: WorkClass[];
  prices: WorkPrices;
  diff: ReviewChange[];
}

export interface CreditUser {
  user_id: number;
  name: string;
  email: string;
  credits: number;
  approved_images: number;
  approved_objects: number;
}

const work = "/api/labeling-work";
const admin = "/api/admin/labeling-work";

export function startLabelingTask(listingId: number, signal?: AbortSignal): Promise<WorkTask> {
  return requestJson(`${work}/listings/${listingId}/start`, { ...jsonInit("POST"), workspaceId: null, signal });
}

export function getLabelingTask(taskId: number, signal?: AbortSignal): Promise<WorkTask> {
  return requestJson(`${work}/tasks/${taskId}`, { workspaceId: null, signal });
}

export function getLabelingTaskImage(taskId: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`${work}/tasks/${taskId}/image`, { workspaceId: null, signal });
}

export function saveLabelingDraft(taskId: number, boxes: WorkBox[], version: number): Promise<{ version: number; changed: boolean }> {
  return requestJson(`${work}/tasks/${taskId}/draft`, { ...jsonInit("PUT", { boxes, version }), workspaceId: null });
}

export function submitLabelingTask(taskId: number, version: number, confirmEmpty = false): Promise<{ submission_id: number; next: WorkTask | null }> {
  const body = confirmEmpty ? { version, confirm_empty: true } : { version };
  return requestJson(`${work}/tasks/${taskId}/submit`, { ...jsonInit("POST", body), workspaceId: null });
}

export function skipLabelingTask(taskId: number, version: number): Promise<{ next: WorkTask | null }> {
  return requestJson(`${work}/tasks/${taskId}/skip`, { ...jsonInit("POST", { version }), workspaceId: null });
}

export function getMyLabelingWork(signal?: AbortSignal): Promise<MyWork> {
  return requestJson(`${work}/me`, { workspaceId: null, signal });
}

export function getLabelingSubmissions(status: SubmissionStatus, signal?: AbortSignal): Promise<{ submissions: ReviewRow[] }> {
  return requestJson(`${admin}/submissions?${new URLSearchParams({ status })}`, { workspaceId: null, signal });
}

export function getLabelingSubmission(id: number, signal?: AbortSignal): Promise<ReviewDetail> {
  return requestJson(`${admin}/submissions/${id}`, { workspaceId: null, signal });
}

export function getLabelingSubmissionImage(id: number, signal?: AbortSignal): Promise<Blob> {
  return downloadResponse(`${admin}/submissions/${id}/image`, { workspaceId: null, signal });
}

export function approveLabelingSubmission(id: number): Promise<ReviewRow> {
  return requestJson(`${admin}/submissions/${id}/approve`, { ...jsonInit("POST"), workspaceId: null });
}

export function rejectLabelingSubmission(id: number, reason: string): Promise<ReviewRow> {
  return requestJson(`${admin}/submissions/${id}/reject`, { ...jsonInit("POST", { reason }), workspaceId: null });
}

export function getLabelingCreditUsers(signal?: AbortSignal): Promise<{ users: CreditUser[] }> {
  return requestJson(`${admin}/users`, { workspaceId: null, signal });
}
