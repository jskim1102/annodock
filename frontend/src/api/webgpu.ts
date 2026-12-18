import type { InferenceSession } from "onnxruntime-web/webgpu";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";

import { readDetections } from "../utils/autoLabelReview";
import { getAutoLabel } from "./autoLabel";
import { ApiError, apiFetch, downloadResponse, imageResourceUrl, jsonInit, requestJson, responseOrThrow } from "./client";

const SIZE = 640;
const AREA = SIZE * SIZE;

export function webgpuSupportError(): string | null {
  if (!window.isSecureContext) return "WebGPU 추론을 사용하려면 HTTPS로 접속해 주세요.";
  if (!("gpu" in navigator) || !navigator.gpu) return "WebGPU를 지원하는 브라우저에서 하드웨어 가속을 켜 주세요.";
  return null;
}

function prepare(ctx: CanvasRenderingContext2D, image: ImageBitmap) {
  const scale = SIZE / Math.max(image.width, image.height);
  const w = Math.max(1, Math.round(image.width * scale));
  const h = Math.max(1, Math.round(image.height * scale));
  const x = Math.floor((SIZE - w) / 2);
  const y = Math.floor((SIZE - h) / 2);
  ctx.fillStyle = "rgb(114,114,114)";
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.drawImage(image, x, y, w, h);
  const rgba = ctx.getImageData(0, 0, SIZE, SIZE).data;
  const pixels = new Float32Array(AREA * 3);
  for (let i = 0; i < AREA; i++) {
    pixels[i] = rgba[4 * i] / 255;
    pixels[i + AREA] = rgba[4 * i + 1] / 255;
    pixels[i + 2 * AREA] = rgba[4 * i + 2] / 255;
  }
  return { pixels, x, y, w, h };
}

export async function runAutoLabels(ids: number[], signal: AbortSignal,
  progress: (id: number, processed: number, total: number) => void) {
  const unsupported = webgpuSupportError();
  if (unsupported) throw new Error(unsupported);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("브라우저에서 이미지 처리를 시작할 수 없습니다.");
  let session: InferenceSession | undefined;
  let model = "";
  let error = "WebGPU를 초기화하지 못했습니다. 브라우저의 하드웨어 가속 설정을 확인해 주세요.";
  try {
    const gpu = (navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown> } }).gpu;
    if (!await gpu.requestAdapter()) throw new Error(error);
    signal.throwIfAborted();
    const ort = await import("onnxruntime-web/webgpu");
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { wasm: new URL(wasmUrl, location.href).href };
    for (const id of ids) {
      signal.throwIfAborted();
      const job = await getAutoLabel(id, signal);
      if (job.status === "ready") continue;
      progress(id, job.processed, job.total);
      if (!session || model !== job.model) {
        await session?.release();
        session = undefined;
        model = job.model;
        error = "WebGPU 모델을 불러오지 못했습니다. 하드웨어 가속 설정과 GPU 메모리를 확인해 주세요.";
        const path = "/api/auto-labeling/models/" + encodeURIComponent(model);
        const response = await responseOrThrow(await apiFetch(path, { signal, cache: "default" }));
        const weights = await response.arrayBuffer();
        signal.throwIfAborted();
        session = await ort.InferenceSession.create(weights, { executionProviders: ["webgpu"] });
      }

      for (let start = job.processed; start < job.total; start += 4) {
        const items = [];
        for (const frame of job.frames.slice(start, start + 4)) {
          signal.throwIfAborted();
          error = frame.filename + " 이미지를 열 수 없습니다.";
          const file = await downloadResponse(imageResourceUrl(frame.image_id), { signal });
          const image = await createImageBitmap(file);
          let input;
          try { input = prepare(ctx, image); } finally { image.close(); }
          signal.throwIfAborted();
          error = "WebGPU 추론이 중단됐습니다. GPU 상태를 확인하고 이어서 실행해 주세요.";
          const tensor = new ort.Tensor("float32", input.pixels, [1, 3, SIZE, SIZE]);
          const { output0 } = await session.run({ images: tensor });
          const rows = output0.data;
          if (!(rows instanceof Float32Array) || rows.length !== 300 * 6 || !rows.every(Number.isFinite)) {
            throw new Error("Invalid YOLO output");
          }
          items.push({ image_id: frame.image_id, boxes: readDetections(rows, job.model_class_id, input) });
        }
        signal.throwIfAborted();
        error = "추론 결과를 저장하지 못했습니다. 연결을 확인하고 이어서 실행해 주세요.";
        await requestJson<void>(`/api/auto-labeling/${id}/detections`, {
          ...jsonInit("POST", { start, items }), signal,
        });
        progress(id, start + items.length, job.total);
      }
    }
  } catch (reason) {
    if (signal.aborted || reason instanceof ApiError) throw reason;
    throw new Error(error, { cause: reason });
  } finally {
    await session?.release();
  }
}
