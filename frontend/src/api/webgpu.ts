import type { InferenceSession, Tensor } from "onnxruntime-web/webgpu";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";

import { MAX_DETECTIONS, WORLD_ANCHORS, readDetections, readWorldDetections } from "../utils/autoLabelReview";
import { getAutoLabel } from "./autoLabel";
import { ApiError, apiFetch, downloadResponse, imageResourceUrl, jsonInit, requestJson, responseOrThrow } from "./client";

const DEFAULT_SIZE = 640;
const PROMPTS = 16;
const EMBEDDING_SIZE = 512;

export function webgpuSupportError(): string | null {
  if (!window.isSecureContext) return "WebGPU 추론을 사용하려면 HTTPS로 접속해 주세요.";
  if (!("gpu" in navigator) || !navigator.gpu) return "WebGPU를 지원하는 브라우저에서 하드웨어 가속을 켜 주세요.";
  return null;
}

function prepare(ctx: CanvasRenderingContext2D, image: ImageBitmap, size: number) {
  const area = size * size;
  const scale = size / Math.max(image.width, image.height);
  const w = Math.max(1, Math.round(image.width * scale));
  const h = Math.max(1, Math.round(image.height * scale));
  const x = Math.floor((size - w) / 2);
  const y = Math.floor((size - h) / 2);
  ctx.fillStyle = "rgb(114,114,114)";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(image, x, y, w, h);
  const rgba = ctx.getImageData(0, 0, size, size).data;
  const pixels = new Float32Array(area * 3);
  for (let i = 0; i < area; i++) {
    pixels[i] = rgba[4 * i] / 255;
    pixels[i + area] = rgba[4 * i + 1] / 255;
    pixels[i + 2 * area] = rgba[4 * i + 2] / 255;
  }
  return { pixels, x, y, w, h };
}

async function infer(session: InferenceSession, images: Tensor, signal: AbortSignal, texts?: Tensor) {
  const { output0 } = await session.run(texts ? { images, texts } : { images });
  signal.throwIfAborted();
  const rows = output0.data;
  const shape = texts ? [1, 4 + PROMPTS, WORLD_ANCHORS] : [1, MAX_DETECTIONS, 6];
  if (output0.dims.join() !== shape.join() || !(rows instanceof Float32Array) ||
    rows.length !== shape[1] * shape[2] || !rows.every(Number.isFinite)) {
    throw new Error("Invalid YOLO output");
  }
  return rows;
}

async function inferWeights(session: InferenceSession, images: Tensor, signal: AbortSignal,
  classIds: Set<number>, input: ReturnType<typeof prepare>) {
  const results = await session.run({ [session.inputNames[0]]: images });
  signal.throwIfAborted();
  const { data, dims } = results[session.outputNames[0]];
  const [, channels, count] = dims;
  if (dims.length === 3 && dims[0] === 1 && data instanceof Float32Array &&
    data.length === channels * count && data.every(Number.isFinite)) {
    if (count === 6 && channels <= 33600) {
      return readDetections(data, classIds, input).sort((a, b) => b.confidence - a.confidence);
    }
    if (channels === 4 + classIds.size && count <= 33600) {
      return readWorldDetections(data, [...classIds], input, count);
    }
  }
  throw new Error("Invalid YOLO detection output");
}

export async function runAutoLabels(ids: number[], signal: AbortSignal,
  progress: (id: number, processed: number, total: number) => void) {
  const unsupported = webgpuSupportError();
  if (unsupported) throw new Error(unsupported);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("브라우저에서 이미지 처리를 시작할 수 없습니다.");
  const sessions = new Map<string, InferenceSession>();
  let activeWeight: string | undefined;
  let error = "WebGPU를 초기화하지 못했습니다. 브라우저의 하드웨어 가속 설정을 확인해 주세요.";
  try {
    const gpu = (navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown> } }).gpu;
    if (!await gpu.requestAdapter()) throw new Error(error);
    signal.throwIfAborted();
    const ort = await import("onnxruntime-web/webgpu");
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { wasm: new URL(wasmUrl, location.href).href };
    async function load(model: string, reviewId?: number) {
      signal.throwIfAborted();
      const cached = sessions.get(model);
      if (cached) return cached;
      error = "WebGPU 모델을 불러오지 못했습니다. 하드웨어 가속 설정과 GPU 메모리를 확인해 주세요.";
      const path = reviewId ? `/api/auto-labeling/${reviewId}/weights`
        : "/api/auto-labeling/models/" + encodeURIComponent(model);
      const response = await responseOrThrow(await apiFetch(path, { signal, cache: reviewId ? "no-store" : "default" }));
      const weights = await response.arrayBuffer();
      signal.throwIfAborted();
      const session = await ort.InferenceSession.create(weights, { executionProviders: ["webgpu"] });
      sessions.set(model, session);
      return session;
    }

    for (const id of ids) {
      signal.throwIfAborted();
      const job = await getAutoLabel(id, signal);
      if (job.status === "ready") continue;
      // A resumed queue can contain many unrelated uploaded models.
      if (activeWeight && activeWeight !== job.model) {
        const previous = sessions.get(activeWeight);
        sessions.delete(activeWeight);
        await previous?.release();
      }
      activeWeight = job.weight_source ? job.model : undefined;
      progress(id, job.processed, job.total);
      const classIds = new Set(job.model_classes.filter(c => !c.prompt).map(c => c.class_id));
      const customIds = job.model_classes.filter(c => c.prompt).map(c => c.class_id);
      const prompts: { ids: number[]; texts: Tensor }[] = [];
      if (customIds.length) {
        error = "사용자 지정 클래스 정보를 불러오지 못했습니다.";
        const { items } = await requestJson<{ items: number[][] }>(`/api/auto-labeling/${id}/embeddings`, { signal });
        if (!Array.isArray(items) || items.length !== customIds.length ||
          items.some(row => !Array.isArray(row) || row.length !== EMBEDDING_SIZE || !row.every(Number.isFinite))) {
          throw new Error("Invalid class embeddings");
        }
        for (let start = 0; start < customIds.length; start += PROMPTS) {
          const values = new Float32Array(PROMPTS * EMBEDDING_SIZE);
          for (let i = 0; i < PROMPTS; i++) {
            values.set(items[Math.min(start + i, items.length - 1)], i * EMBEDDING_SIZE);
          }
          const texts = new ort.Tensor("float32", values, [1, PROMPTS, EMBEDDING_SIZE]);
          prompts.push({ ids: customIds.slice(start, start + PROMPTS), texts });
        }
      }
      const size = job.weight_source?.size ?? DEFAULT_SIZE;
      canvas.width = canvas.height = size;
      const base = classIds.size ? await load(job.model, job.weight_source ? id : undefined) : null;
      const world = prompts.length ? await load("objects-v1.onnx") : null;

      for (let start = job.processed; start < job.total; start += 4) {
        const items = [];
        for (const frame of job.frames.slice(start, start + 4)) {
          signal.throwIfAborted();
          error = frame.filename + " 이미지를 열 수 없습니다.";
          const file = await downloadResponse(imageResourceUrl(frame.image_id), { signal });
          const image = await createImageBitmap(file);
          let input;
          try { input = prepare(ctx, image, size); } finally { image.close(); }
          signal.throwIfAborted();
          error = "WebGPU 추론이 중단됐습니다. GPU 상태를 확인하고 이어서 실행해 주세요.";
          const images = new ort.Tensor("float32", input.pixels, [1, 3, size, size]);
          if (job.weight_source) error = "가중치의 YOLO 탐지 출력과 WebGPU 호환성을 확인해 주세요.";
          const boxes = !base ? [] : job.weight_source ? await inferWeights(base, images, signal, classIds, input)
            : readDetections(await infer(base, images, signal), classIds, input);
          if (world) {
            for (const { ids, texts } of prompts) {
              const rows = await infer(world, images, signal, texts);
              boxes.push(...readWorldDetections(rows, ids, input));
            }
            boxes.sort((a, b) => b.confidence - a.confidence);
          }
          items.push({ image_id: frame.image_id, boxes: boxes.slice(0, MAX_DETECTIONS) });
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
    await Promise.all([...sessions.values()].map(session => session.release()));
  }
}
