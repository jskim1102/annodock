import {
  apiFetch,
  captureWorkspaceId,
  type DatasetRow,
  type Job,
  requestJson,
  responseOrThrow,
} from "./client";
import { getWorkspaceKind } from "../store/workspace";
import { runTransferQueue, TransferRate, type TransferControl, type TransferStats } from "./uploadFlow";
export { isResumableUploadError } from "./uploadFlow";
import {
  readStoredJson,
  removeStoredValue,
  writeStoredJson,
} from "../utils/storage";

export interface CollectedFile {
  relPath: string;
  file: File;
  kind: "image" | "label" | "classfile" | "zip" | "other";
}

export interface ResumableUpload {
  dataset_id: number;
  name: string;
  batch_id: string;
  selection_fingerprint: string;
  total_size: number;
  file_count: number;
  received_bytes: number;
  expires_at: string;
  state: "open" | "sealed";
}

export function listResumableUploads(projectId: number, workspaceId: number, signal?: AbortSignal) {
  return requestJson<ResumableUpload[]>(`/api/projects/${projectId}/resumable-uploads`, { workspaceId, signal });
}

interface UploadSession {
  upload_id: number;
  chunk_size: number;
  received: number[];
  size: number;
  state: "open" | "complete" | "aborted";
}

interface UploadBatchResponse {
  batch_id: string;
  state: "open" | "sealed";
  job_id: number | null;
}

interface UploadManifestResumeRecord {
  batchId: string;
  fingerprint: string;
  fileCount: number;
  totalSize: number;
  expectedExtractedSize: number;
  largestFileSize: number;
}

interface UploadTargetResumeRecord {
  datasetId: number;
  projectId: number;
  datasetName: string;
  fingerprint: string;
}

export interface PreparedUploadOperation extends TransferControl {
  workspaceId: number | null;
  datasetId: number;
  batchId: string;
  knownJobId: number | null;
}

interface PreparedUpload {
  item: CollectedFile;
  session: UploadSession;
}

export interface PreparedUploadBatch {
  uploads: PreparedUpload[];
  totalBytes: number;
  operation: PreparedUploadOperation;
}

export interface UploadProgress {
  uploadedBytes: number;
  totalBytes: number;
  uploadedImages: number;
  totalImages: number;
  currentPath: string;
}

export interface UploadPreparationProgress {
  preparedFiles: number;
  totalFiles: number;
}

export class UploadError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly requiredBytes?: number,
    public readonly availableBytes?: number,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_SESSION_BATCH_SIZE = 1_000;
const MAX_CHUNKS_PER_TRANSFER_BATCH = 128;
const MAX_TRANSFER_BATCH_BYTES = 7 * 1024 * 1024;
const MAX_CONCURRENT_VERIFICATIONS = 8;
const manifestMemory = new Map<number, UploadManifestResumeRecord>();

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));
}

function datasetResumeKey(datasetId: number): string {
  return `upload:${datasetId}:resume`;
}

function uniqueManifestFiles(
  collected: readonly CollectedFile[],
): CollectedFile[] {
  const unique = new Map<string, CollectedFile>();
  collected.forEach((item) => {
    if (item.kind === "other") return;
    const existing = unique.get(item.relPath);
    if (!existing) {
      unique.set(item.relPath, item);
      return;
    }
    if (
      existing.kind !== item.kind
      || existing.file.size !== item.file.size
      || existing.file.lastModified !== item.file.lastModified
    ) {
      throw new UploadError(
        409,
        `${item.relPath}: 같은 경로에 서로 다른 파일이 선택되었습니다.`,
      );
    }
  });
  return [...unique.values()];
}

function selectionFingerprint(files: readonly CollectedFile[]): string {
  let first = 2166136261;
  let second = 2246822519;
  const ordered = [...files].sort((left, right) => (
    left.relPath.localeCompare(right.relPath)
  ));
  ordered.forEach((item) => {
    const descriptor = `${item.relPath}\0${item.kind}\0${item.file.size}\0${item.file.lastModified}\n`;
    for (let index = 0; index < descriptor.length; index += 1) {
      const code = descriptor.charCodeAt(index);
      first = Math.imul(first ^ code, 16777619);
      second = Math.imul(second ^ code, 3266489917);
    }
  });
  return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

// The page freezes each selection once. Reuse the sorted-path fingerprint
// when looking up its draft, recording a target and opening the manifest.
const selections = new WeakMap<readonly CollectedFile[], Omit<UploadManifestResumeRecord, "batchId">>();

function manifestSelection(collected: readonly CollectedFile[]) {
  const cached = selections.get(collected);
  if (cached) return cached;
  const files = uniqueManifestFiles(collected);
  const selection = {
    fingerprint: selectionFingerprint(files),
    fileCount: files.length,
    totalSize: 0,
    expectedExtractedSize: 0,
    largestFileSize: 0,
  };
  for (const item of files) {
    selection.totalSize += item.file.size;
    selection.expectedExtractedSize += expectedExtractedSize(item);
    selection.largestFileSize = Math.max(selection.largestFileSize, item.file.size);
  }
  if (Object.isFrozen(collected)) selections.set(collected, selection);
  return selection;
}

function uploadTargetResumeKey(
  projectId: number,
  collected: readonly CollectedFile[],
  workspaceId: number | null,
) {
  const { fingerprint } = manifestSelection(collected);
  return {
    fingerprint,
    storageKey: `upload-target:${workspaceId ?? "personal"}:${projectId}:${fingerprint}`,
    legacyKey: `upload-target:${projectId}:${fingerprint}`,
  };
}

function parseUploadTargetResume(value: unknown): UploadTargetResumeRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Partial<UploadTargetResumeRecord>;
  if (
    !Number.isInteger(record.datasetId)
    || !Number.isInteger(record.projectId)
    || typeof record.datasetName !== "string"
    || typeof record.fingerprint !== "string"
  ) return null;
  return record as UploadTargetResumeRecord;
}

export function resumeUploadDatasetTarget(
  projectId: number,
  datasetName: string | null,
  collected: readonly CollectedFile[],
  claimedDatasetIds: readonly number[] = [],
  workspaceId: number | null = captureWorkspaceId(),
  drafts?: readonly ResumableUpload[],
): number | null {
  const { fingerprint, storageKey, legacyKey } = uploadTargetResumeKey(projectId, collected, workspaceId);
  if (drafts) {
    const selection = manifestSelection(collected);
    const matching = drafts.find(row => row.selection_fingerprint === fingerprint
      && row.file_count === selection.fileCount && row.total_size === selection.totalSize
      && !claimedDatasetIds.includes(row.dataset_id));
    if (!matching) return null;
    const manifest = { ...selection, batchId: matching.batch_id };
    manifestMemory.set(matching.dataset_id, manifest);
    writeStoredJson(datasetResumeKey(matching.dataset_id), manifest);
    rememberUploadDatasetTarget(projectId, datasetName ?? matching.name, matching.dataset_id, collected, workspaceId);
    return matching.dataset_id;
  }
  const scoped = parseUploadTargetResume(readStoredJson(storageKey));
  const record = scoped ?? (getWorkspaceKind(workspaceId) === "personal"
    ? parseUploadTargetResume(readStoredJson(legacyKey)) : null);
  if (
    record === null
    || record.projectId !== projectId
    // Multi-source names are generated again from the current project list.
    // A completed source can therefore acquire a suffix after a reload; its
    // project and file fingerprint remain the stable resume identity.
    || (datasetName !== null && record.datasetName !== datasetName.trim())
    || record.fingerprint !== fingerprint
    // Identical ZIPs can be separate selected sources. One resumed dataset
    // must never be assigned to two units of the same merge operation.
    || claimedDatasetIds.includes(record.datasetId)
  ) return null;
  if (!scoped && writeStoredJson(storageKey, record)) removeStoredValue(legacyKey);
  return record.datasetId;
}

export function rememberUploadDatasetTarget(
  projectId: number,
  datasetName: string,
  datasetId: number,
  collected: readonly CollectedFile[],
  workspaceId: number | null = captureWorkspaceId(),
): void {
  const { fingerprint, storageKey } = uploadTargetResumeKey(projectId, collected, workspaceId);
  writeStoredJson(storageKey, {
    datasetId,
    projectId,
    datasetName: datasetName.trim(),
    fingerprint,
  } satisfies UploadTargetResumeRecord);
}

export function clearUploadDatasetTarget(
  projectId: number,
  datasetName: string | null,
  datasetId: number,
  collected: readonly CollectedFile[],
  workspaceId: number | null = captureWorkspaceId(),
): void {
  const { storageKey } = uploadTargetResumeKey(projectId, collected, workspaceId);
  const record = parseUploadTargetResume(readStoredJson(storageKey));
  if (
    record?.datasetId === datasetId
    && (datasetName === null || record.datasetName === datasetName.trim())
  ) removeStoredValue(storageKey);
  clearManifestResume(datasetId);
}

function clearManifestResume(datasetId: number): void {
  manifestMemory.delete(datasetId);
  removeStoredValue(datasetResumeKey(datasetId));
}

function parseManifestResume(value: unknown): UploadManifestResumeRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Partial<UploadManifestResumeRecord>;
  if (
    typeof record.batchId !== "string"
    || typeof record.fingerprint !== "string"
    || typeof record.fileCount !== "number"
    || typeof record.totalSize !== "number"
    || typeof record.expectedExtractedSize !== "number"
    || typeof record.largestFileSize !== "number"
  ) return null;
  return record as UploadManifestResumeRecord;
}

function sameManifestSelection(
  left: UploadManifestResumeRecord,
  right: Omit<UploadManifestResumeRecord, "batchId">,
) {
  return left.fingerprint === right.fingerprint
    && left.fileCount === right.fileCount
    && left.totalSize === right.totalSize
    && left.expectedExtractedSize === right.expectedExtractedSize
    && left.largestFileSize === right.largestFileSize;
}

async function runConcurrentIterable<T>(
  values: Iterable<T>,
  limit: number,
  callback: (value: T, index: number) => Promise<void>,
): Promise<void> {
  const iterator = values[Symbol.iterator]();
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;
  const worker = async () => {
    while (!failed) {
      const next = iterator.next();
      if (next.done) return;
      const index = nextIndex;
      nextIndex += 1;
      try {
        await callback(next.value, index);
      } catch (error) {
        if (!failed || isExpiredUploadError(error)) failure = error;
        failed = true;
      }
    }
  };
  await Promise.all(
    Array.from({ length: limit }, () => worker()),
  );
  if (failed) throw failure;
}

function expectedExtractedSize(item: CollectedFile) {
  return item.kind === "zip" ? item.file.size * 4 : item.file.size;
}

function isExpiredUploadError(error: unknown): boolean {
  if (
    !error || typeof error !== "object"
    || !("status" in error) || error.status !== 409
    || !("detail" in error)
  ) return false;
  const detail = error.detail;
  return Boolean(
    detail && typeof detail === "object" && "code" in detail
    && (detail.code === "upload_batch_aborted" || detail.code === "upload_session_aborted"),
  );
}

export async function withUploadBatchRestart<T>(
  datasetId: () => number,
  upload: () => Promise<T>,
  onRestart: () => void,
): Promise<T> {
  try {
    return await upload();
  } catch (error) {
    if (!isExpiredUploadError(error)) throw error;
    // Resolve the target after the attempt: a missing saved draft may have
    // been replaced. Its dataset-target checkpoint must survive expiration.
    const targetId = datasetId();
    clearManifestResume(targetId);
    onRestart();
  }
  // One retry covers preparation, transfer and completion. Keep this outside
  // the catch so a second failure propagates without another reset.
  return upload();
}

export async function beginUploadBatch(
  datasetId: number,
  collected: readonly CollectedFile[],
  workspaceId: number | null = captureWorkspaceId(),
  signal?: AbortSignal,
): Promise<PreparedUploadOperation> {
  signal?.throwIfAborted();
  const selection = manifestSelection(collected);
  if (!selection.fileCount) throw new UploadError(422, "업로드할 파일이 없습니다.");
  const resumeKey = datasetResumeKey(datasetId);
  const inMemory = manifestMemory.get(datasetId);
  const stored = inMemory ?? parseManifestResume(readStoredJson(resumeKey));
  const resume = stored && sameManifestSelection(stored, selection)
    ? stored
    : {
        batchId: globalThis.crypto.randomUUID(),
        ...selection,
      };
  // Persist before the request. If the server commits and the response is
  // lost, the next attempt replays the same manifest id instead of creating
  // an unrelated logical upload.
  manifestMemory.set(datasetId, resume);
  writeStoredJson(resumeKey, resume);
  const response = await requestJson<UploadBatchResponse>(
    `/api/datasets/${datasetId}/upload-batches/${resume.batchId}`,
    {
      workspaceId, signal,
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        selection_fingerprint: selection.fingerprint,
        total_size: selection.totalSize,
        largest_file_size: selection.largestFileSize,
        file_count: selection.fileCount,
        expected_extracted_size: selection.expectedExtractedSize,
      }),
    },
  );
  if (response.batch_id !== resume.batchId) {
    throw new UploadError(502, "업로드 배치 식별자가 서버 응답과 다릅니다.");
  }
  return {
    workspaceId, signal,
    datasetId,
    batchId: response.batch_id,
    knownJobId: response.job_id,
  };
}

interface UploadCreated {
  chunk_sha256?: Record<string, string>;
  upload_id: number;
  chunk_size: number;
  received: number[];
  size?: number;
  state?: "open" | "complete" | "aborted";
}

async function createUploadBatch(
  datasetId: number,
  items: readonly CollectedFile[],
  batchId: string,
  workspaceId: number | null = captureWorkspaceId(),
  signal?: AbortSignal,
) {
  return requestJson<{ uploads: UploadCreated[] }>(
    `/api/datasets/${datasetId}/uploads/batch`,
    {
      workspaceId, signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        batch_id: batchId,
        files: items.map((item) => ({
          filename: item.relPath,
          size: item.file.size,
          chunk_size: DEFAULT_CHUNK_SIZE,
          kind: item.kind === "zip" ? "zip" : "file",
          file_count: 1,
          expected_extracted_size: expectedExtractedSize(item),
        })),
      }),
    },
  );
}

interface PendingChunk {
  upload: PreparedUpload;
  chunkNumber: number;
  start: number;
  end: number;
  size: number;
}

function* pendingChunkBatches(
  uploads: readonly PreparedUpload[],
): Generator<PendingChunk[]> {
  let chunks: PendingChunk[] = [];
  let payloadBytes = 0;
  for (const upload of uploads) {
    if (upload.session.state === "complete") continue;
    const received = upload.session.received.length ? new Set(upload.session.received) : null;
    const chunkCount = Math.ceil(
      upload.item.file.size / upload.session.chunk_size,
    );
    for (let chunkNumber = 0; chunkNumber < chunkCount; chunkNumber += 1) {
      if (received?.has(chunkNumber)) continue;
      const start = chunkNumber * upload.session.chunk_size;
      const end = Math.min(
        upload.item.file.size,
        start + upload.session.chunk_size,
      );
      const size = end - start;
      if (
        chunks.length > 0
        && (
          chunks.length >= MAX_CHUNKS_PER_TRANSFER_BATCH
          || payloadBytes + size > MAX_TRANSFER_BATCH_BYTES
        )
      ) {
        yield chunks;
        chunks = [];
        payloadBytes = 0;
      }
      chunks.push({ upload, chunkNumber, start, end, size });
      payloadBytes += size;
      if (
        chunks.length >= MAX_CHUNKS_PER_TRANSFER_BATCH
        || payloadBytes >= MAX_TRANSFER_BATCH_BYTES
      ) {
        yield chunks;
        chunks = [];
        payloadBytes = 0;
      }
    }
  }
  if (chunks.length > 0) yield chunks;
}

async function sha256(blob: Blob): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

async function putChunkBatch(
  operation: PreparedUploadOperation,
  chunks: PendingChunk[],
  report: (bytes: number, sent: boolean) => void,
  acknowledge: (accepted: PendingChunk[]) => void,
) {
  const { datasetId, workspaceId, signal } = operation;
  const size = chunks.reduce((total, chunk) => total + chunk.size, 0);
  const onUploadProgress = (fraction: number) => report(size * fraction, fraction === 1);
  const parts = await Promise.all(chunks.map(async chunk => {
    const blob = chunk.upload.item.file.slice(chunk.start, chunk.end);
    return { blob, metadata: {
      upload_id: chunk.upload.session.upload_id, chunk_number: chunk.chunkNumber,
      size: chunk.size, sha256: await sha256(blob),
    } };
  }));
  checkTransfer(operation);
  // Older sessions can have a chunk size above the multipart envelope.
  const single = chunks.length === 1 && size > MAX_TRANSFER_BATCH_BYTES;
  try {
    if (single) {
      const { blob, metadata } = parts[0];
      await responseOrThrow(await apiFetch(
        `/api/uploads/${metadata.upload_id}/chunks/${metadata.chunk_number}`,
        { method: "PUT", body: blob, headers: { "X-Chunk-Sha256": metadata.sha256 },
          workspaceId, signal, onUploadProgress },
      ));
    } else {
      const body = new FormData();
      body.append("metadata", JSON.stringify({ chunks: parts.map(part => part.metadata) }));
      for (const { blob, metadata } of parts) {
        body.append("chunks", blob, `${metadata.upload_id}-${metadata.chunk_number}.part`);
      }
      await responseOrThrow(await apiFetch(
        `/api/datasets/${datasetId}/uploads/chunks/batch`,
        { method: "POST", body, workspaceId, signal, onUploadProgress },
      ));
    }
  } catch (error) {
    const detail = (error as { detail?: { code?: string; rejected_indexes?: number[] } })?.detail;
    if (!single && detail?.code === "chunk_checksum_mismatch") {
      const indexes = detail.rejected_indexes;
      if (!Array.isArray(indexes) || !indexes.length || indexes.some(i => !Number.isInteger(i) || !chunks[i])) {
        throw new UploadError(422, "서버의 체크섬 확인 결과가 올바르지 않습니다.");
      }
      // The server already committed the valid parts. Keep only rejected
      // chunks in this task even if its next request also fails.
      const rejected = new Set(indexes);
      acknowledge(chunks.filter((_, i) => !rejected.has(i)));
      chunks.splice(0, chunks.length, ...chunks.filter((_, i) => rejected.has(i)));
    }
    throw error;
  }
  acknowledge(chunks);
}

export function createDatasetForUpload(
  name: string,
  projectId: number,
  workspaceId: number | null = captureWorkspaceId(),
): Promise<DatasetRow> {
  return requestJson("/api/datasets", {
    workspaceId,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, project_id: projectId, upload_draft: true, await_commit: true }),
  });
}

function checkTransfer(operation: PreparedUploadOperation) {
  operation.signal?.throwIfAborted();
  if (operation.shouldPause?.()) throw new UploadError(0, "업로드를 일시 정지했습니다.");
}

export async function prepareUploadBatch(
  datasetId: number,
  collected: readonly CollectedFile[],
  operation: PreparedUploadOperation,
  onPreparationProgress?: (progress: UploadPreparationProgress) => void,
): Promise<PreparedUploadBatch> {
  if (operation.datasetId !== datasetId) {
    throw new UploadError(409, "업로드 배치의 데이터셋이 일치하지 않습니다.");
  }
  const accepted = uniqueManifestFiles(collected);
  if (accepted.length === 0) throw new UploadError(422, "업로드할 파일이 없습니다.");
  onPreparationProgress?.({ preparedFiles: 0, totalFiles: accepted.length });
  const uploads: PreparedUpload[] = [];
  for (let offset = 0; offset < accepted.length; offset += MAX_SESSION_BATCH_SIZE) {
    checkTransfer(operation);
    const items = accepted.slice(offset, offset + MAX_SESSION_BATCH_SIZE);
    const created = await createUploadBatch(datasetId, items, operation.batchId, operation.workspaceId, operation.signal);
    if (created.uploads.length !== items.length) {
      throw new UploadError(502, "업로드 준비 응답의 파일 수가 올바르지 않습니다.");
    }
    // On re-selection, verify the bytes the server would skip. A same-size
    // replacement with a preserved timestamp must not be spliced into a file.
    await runConcurrentIterable(created.uploads, MAX_CONCURRENT_VERIFICATIONS, async (upload, index) => {
      if (!upload.chunk_sha256) return;
      const item = items[index];
      for (const number of upload.received) {
        checkTransfer(operation);
        const expected = upload.chunk_sha256[String(number)];
        const offset = number * upload.chunk_size;
        if (expected && await sha256(item.file.slice(offset, offset + upload.chunk_size)) !== expected) {
          throw new UploadError(409, `${item.relPath} 원본이 바뀌어 이어 올릴 수 없습니다. 기존 전송을 취소하고 다시 선택해 주세요.`);
        }
      }
    });
    created.uploads.forEach((upload, index) => {
      const item = items[index];
      if (upload.size !== undefined && upload.size !== item.file.size) {
        throw new UploadError(409, `${item.relPath}: 업로드 파일 크기가 변경되었습니다.`);
      }
      uploads.push({
        item,
        session: {
          upload_id: upload.upload_id,
          chunk_size: upload.chunk_size,
          received: upload.received,
          size: upload.size ?? item.file.size,
          state: upload.state ?? "open",
        },
      });
    });
    onPreparationProgress?.({
      preparedFiles: Math.min(offset + items.length, accepted.length),
      totalFiles: accepted.length,
    });
  }
  return {
    uploads,
    totalBytes: accepted.reduce((sum, item) => sum + item.file.size, 0),
    operation,
  };
}

export async function transferUploadBatch(
  batch: PreparedUploadBatch,
  onProgress: (progress: UploadProgress) => void,
  onStats?: (stats: TransferStats) => void,
): Promise<void> {
  let uploadedBytes = 0;
  let uploadedImages = 0;
  let totalImages = 0;
  const remainingImageChunks = new Map<number, number>();
  const reportProgress = (currentPath: string) => {
    onProgress({
      uploadedBytes,
      totalBytes: batch.totalBytes,
      uploadedImages,
      totalImages,
      currentPath,
    });
  };
  batch.uploads.forEach((upload) => {
    if (upload.item.kind === "image") totalImages++;
    if (upload.session.state === "complete") {
      uploadedBytes += upload.item.file.size;
      if (upload.item.kind === "image") uploadedImages += 1;
      return;
    }
    const received = upload.session.received.length ? new Set(upload.session.received) : null;
    const chunkCount = Math.ceil(upload.item.file.size / upload.session.chunk_size);
    let receivedChunkCount = 0;
    received?.forEach((index) => {
      if (index < 0 || index >= chunkCount) return;
      const start = index * upload.session.chunk_size;
      const end = Math.min(upload.item.file.size, start + upload.session.chunk_size);
      uploadedBytes += end - start;
      receivedChunkCount += 1;
    });
    const missingChunks = chunkCount - receivedChunkCount;
    if (upload.item.kind === "image") {
      if (missingChunks === 0) uploadedImages++;
      else if (missingChunks > 1) remainingImageChunks.set(upload.session.upload_id, missingChunks);
    }
  });
  if (batch.uploads.length > 0) {
    reportProgress(batch.uploads[0].item.relPath);
  }

  const rate = new TransferRate();
  await runTransferQueue(
    pendingChunkBatches(batch.uploads),
    batch.operation,
    () => checkTransfer(batch.operation),
    (pending, report) => putChunkBatch(batch.operation, pending, report, (chunks) => {
      if (!chunks.length) return;
      chunks.forEach((chunk) => {
        // pendingChunkBatches emits each missing index exactly once.
        // Keep acknowledgements in the live batch for an in-tab retry.
        chunk.upload.session.received.push(chunk.chunkNumber);
        uploadedBytes += chunk.size;
        if (chunk.upload.item.kind !== "image") return;
        const uploadId = chunk.upload.session.upload_id;
        const remaining = (remainingImageChunks.get(uploadId) ?? 1) - 1;
        if (remaining === 0) uploadedImages++;
        else remainingImageChunks.set(uploadId, remaining);
      });
      reportProgress(chunks[chunks.length - 1].upload.item.relPath);
    }),
    onStats ? stats => onStats({
      ...stats,
      bytesPerSecond: rate.read(performance.now(), uploadedBytes),
    }) : undefined,
  );
}

export async function completeUploadBatch(
  operation: PreparedUploadOperation,
): Promise<number> {
  checkTransfer(operation);
  const created = await requestJson<{ job_id: number }>(
    `/api/datasets/${operation.datasetId}/upload-batches/${operation.batchId}/complete`,
    { method: "POST", workspaceId: operation.workspaceId, signal: operation.signal },
  );
  return created.job_id;
}

export async function pollUploadJob(
  jobId: number,
  onJob: (job: Job) => void,
  workspaceId: number | null = captureWorkspaceId(),
  signal?: AbortSignal,
): Promise<Job> {
  while (true) {
    const job = await requestJson<Job>(`/api/jobs/${jobId}`, { workspaceId, signal });
    signal?.throwIfAborted();
    onJob(job);
    if (
      job.state === "awaiting_class_resolution"
      || job.state === "done"
      || job.state === "failed"
    ) return job;
    await delay(500);
  }
}
