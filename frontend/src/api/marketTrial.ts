import { captureWorkspaceId, jsonInit, requestJson } from "./client";

export type TrialState = "unprepared" | "queued" | "running" | "ready" | "failed";
export type TrialInput = { dataset_id: number } | { token: string };
const path = (id: number) => `/api/market/listings/${id}/trial`;

export function getTrialStatus(id: number, signal: AbortSignal) {
  return requestJson<{ state: TrialState }>(path(id), { signal });
}

export function discardTrial(id: number, token: string, workspaceId: number | null) {
  return requestJson<void>(`${path(id)}/uploads/${token}`, { method: "DELETE", workspaceId, keepalive: true });
}

export async function uploadTrial(
  id: number, files: File[], signal: AbortSignal, progress: (percent: number) => void, imagesOnly: boolean,
) {
  const workspaceId = captureWorkspaceId();
  const base = `${path(id)}/uploads`;
  const manifest = files.map(file => ({ name: file.webkitRelativePath || file.name, size: file.size }));
  const { token } = await requestJson<{ token: string }>(base, {
    ...jsonInit("POST", { files: manifest, images_only: imagesOnly }), signal, workspaceId,
  });
  try {
    const data = new Blob(files);
    const chunk = 4 * 1024 * 1024;
    for (let offset = 0; offset < data.size; offset += chunk) {
      const result = await requestJson<{ received: number }>(`${base}/${token}?offset=${offset}`, {
        method: "PUT", body: data.slice(offset, offset + chunk), signal, workspaceId,
      });
      progress(Math.floor(result.received / data.size * 100));
    }
    return token;
  } catch (error) {
    void discardTrial(id, token, workspaceId).catch(() => {});
    throw error;
  }
}

export function trainTrial(id: number, source: TrialInput, testPercent: number, epochs: number, signal: AbortSignal) {
  return requestJson<{ run_id: number; warnings: string[] }>(`${path(id)}/train`, {
    ...jsonInit("POST", { ...source, test_percent: testPercent, epochs }), signal,
  });
}
