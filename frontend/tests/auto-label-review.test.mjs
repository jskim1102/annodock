import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/utils/autoLabelReview.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const review = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
const { adjacentFrame, applyReviewUpdate, nextPending, readDetections, readWorldDetections } = review;

test("manual navigation honors the active filter while auto-advance wraps to skipped frames", () => {
  const frames = ["fail", null, "pass", null, "fail"].map(decision => ({ decision }));
  assert.equal(adjacentFrame(frames, 1, 1, "pending"), 3);
  assert.equal(adjacentFrame(frames, 4, -1, "fail"), 0);
  assert.equal(adjacentFrame(frames, 2, 1, "pass"), -1);
  assert.equal(adjacentFrame(frames, 3, 1, "all"), 4);
  assert.equal(nextPending(frames, 1), 3);
  assert.equal(nextPending(frames, 3), 1);
  frames[1].decision = "pass";
  assert.equal(nextPending(frames, 3), 3);
  frames[3].decision = "fail";
  assert.equal(nextPending(frames, 0), 0);
});

test("a vote advances the saved cursor and undo restores both decision and threshold", () => {
  const initial = {
    version: 3, reviewed: 0, cursor: 1, threshold: .6,
    frames: [{ decision: null, threshold: null }, { decision: null, threshold: null }],
  };
  const pass = { position: 1, decision: "pass", threshold: .6 };
  const first = applyReviewUpdate(initial, { cursor: 0, threshold: .6, vote: pass }, { version: 4 }, [], false);
  assert.equal(initial.frames[1].decision, null);
  assert.equal(first.job.reviewed, 1);
  assert.equal(first.job.cursor, 0);
  assert.equal(first.job.version, 4);
  const moved = applyReviewUpdate(first.job, { cursor: 1, threshold: .8 }, { version: 5 }, first.undo, false);
  assert.equal(moved.job.frames[1].threshold, .6);
  assert.equal(moved.undo.length, 1);
  const vote = { position: 1, decision: "fail", threshold: .8 };
  let { job, undo } = applyReviewUpdate(moved.job, { cursor: 1, threshold: .8, vote }, { version: 6 }, moved.undo, false);
  assert.equal(job.reviewed, 1);
  assert.deepEqual(undo.at(-1), pass);
  ({ job, undo } = applyReviewUpdate(job, { cursor: 1, threshold: .8, vote: undo.at(-1) }, { version: 7 }, undo, true));
  assert.deepEqual(job.frames[1], { decision: "pass", threshold: .6 });
  assert.equal(job.threshold, .8);
  ({ job, undo } = applyReviewUpdate(job, { cursor: 1, threshold: .8, vote: undo.at(-1) }, { version: 8 }, undo, true));
  assert.equal(undo.length, 0);
  assert.equal(job.reviewed, 0);
  assert.deepEqual(job.frames, initial.frames);
});

test("WebGPU detections remove padding, clip edges and keep low scores for later threshold changes", () => {
  const rows = Float32Array.of(
    160, 120, 480, 320, .25, 0,
    160, 160, 480, 320, .99, 1,
    160, 160, 480, 320, .09, 0,
    100, 10, 300, 120, .99, 0,
  );
  assert.deepEqual(readDetections(rows, new Set([0]), { x: 0, y: 160, w: 640, h: 320 }),
    [{ class_id: 0, cx: .5, cy: .25, w: .5, h: .5, confidence: .25 }]);
  assert.deepEqual(readDetections(Float32Array.of(0, 0, 640, 640, .5, 3), new Set([3]),
    { x: 160, y: 0, w: 320, h: 640 }), [{ class_id: 3, cx: .5, cy: .5, w: 1, h: 1, confidence: .5 }]);
});

test("WebGPU keeps the original class IDs for all selected classes in a single frame", () => {
  const rows = Float32Array.of(
    0, 0, 320, 320, .75, 17,
    0, 0, 320, 320, .75, 1,
    320, 320, 640, 640, .5, 0,
  );
  assert.deepEqual(readDetections(rows, new Set([0, 17]), { x: 0, y: 0, w: 640, h: 640 }), [
    { class_id: 17, cx: .25, cy: .25, w: .5, h: .5, confidence: .75 },
    { class_id: 0, cx: .75, cy: .75, w: .5, h: .5, confidence: .5 },
  ]);
});

function worldOutput(...anchors) {
  const data = new Float32Array(20 * 8400);
  anchors.forEach((row, i) => row.forEach((value, c) => { data[c * 8400 + i] = value; }));
  return { data, dims: [1, 20, 8400] };
}

test("World clips padding, ignores padded prompts and suppresses only overlapping boxes of the same class", () => {
  const { data } = worldOutput(
    [325, 220, 320, 200, .25, .5],
    [320, 220, 320, 200, .25, .75, .99],
    [320, 220, 320, 200, .5, .25],
    [160, 400, 320, 160, .1, 0],
    [320, 80, 320, 160, .99, 0],
    [480, 400, 320, 160, .09, 0, .99],
  );
  assert.deepEqual(readWorldDetections(data, [132, 80], { x: 0, y: 160, w: 640, h: 320 }), [
    { class_id: 80, cx: .5, cy: .25, w: .5, h: .5, confidence: .75 },
    { class_id: 132, cx: .5, cy: .25, w: .5, h: .5, confidence: .5 },
    { class_id: 132, cx: .25, cy: .75, w: .5, h: .5, confidence: Math.fround(.1) },
  ]);
});

const webgpu = ts.transpileModule(await readFile(new URL("../src/api/webgpu.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function gpuQueue(classes, onRun) {
  const controller = new AbortController();
  const loaded = [], released = [], runs = [], saved = [], embeddings = [];
  const vectors = classes.map(entries => entries.filter(c => c.prompt).map(c => Array(512).fill(c.class_id)));
  const world = worldOutput([320, 320, 100, 100, .75]);
  const modules = {
    "../utils/autoLabelReview": review,
    "./autoLabel": { getAutoLabel: id => ({
      model_classes: classes[id - 1], model: "yolo26x.onnx", total: 1, processed: 0, frames: [{ image_id: id }],
    }) },
    "./client": {
      ApiError: class extends Error {}, imageResourceUrl: id => id, downloadResponse: id => id,
      responseOrThrow: res => res, apiFetch: path => ({ arrayBuffer: () => path }),
      jsonInit: (_, body) => body, requestJson(path, init) {
        if (init.items) return saved.push(init.items[0].boxes);
        embeddings.push(path);
        return { items: vectors[Number(path.split("/")[3]) - 1] };
      },
    },
    "onnxruntime-web/webgpu": {
      env: { wasm: {} },
      Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } },
      InferenceSession: { create(model) {
        loaded.push(model);
        return {
          release: () => released.push(model),
          run(feeds) {
            runs.push(feeds);
            onRun?.(controller);
            if (model.endsWith("/objects-v1.onnx")) return { output0: world };
            const data = Float32Array.from(Array(300).fill([0, 0, 320, 320, .5, 0]).flat());
            return { output0: { data, dims: [1, 300, 6] } };
          },
        };
      } },
    },
    "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url": { default: "wasm" },
  };
  const context = { fillRect() {}, drawImage() {}, getImageData: () => ({ data: new Uint8Array(640 * 640 * 4) }) };
  const browser = {
    window: { isSecureContext: true }, navigator: { gpu: { requestAdapter: () => ({}) } },
    location: { href: "https://example.com/" }, document: { createElement: () => ({ getContext: () => context }) },
    createImageBitmap: () => ({ width: 640, height: 640, close() {} }),
  };
  const exports = {};
  new Function("require", "exports", ...Object.keys(browser), webgpu)(name => modules[name], exports, ...Object.values(browser));
  const run = () => exports.runAutoLabels(classes.map((_, i) => i + 1), controller.signal, () => {});
  return { run, loaded, released, runs, saved, embeddings, vectors, world };
}

const custom = Array.from({ length: 17 }, (_, i) => ({ class_id: 80 + i, prompt: "item" + i }));
const preset = { class_id: 0 };

test("WebGPU loads only needed models, reuses sessions and image tensors, and keeps the best 300 boxes", async () => {
  const queue = gpuQueue([custom, [preset, custom[1]], [preset]]);
  await queue.run();
  assert.deepEqual(queue.loaded, ["/api/auto-labeling/models/objects-v1.onnx", "/api/auto-labeling/models/yolo26x.onnx"]);
  assert.deepEqual(queue.released, queue.loaded);
  assert.deepEqual(queue.embeddings, ["/api/auto-labeling/1/embeddings", "/api/auto-labeling/2/embeddings"]);
  const [first, second, base, world, last] = queue.runs;
  assert.equal(queue.runs.length, 5);
  assert.equal(first.images, second.images);
  assert.equal(base.images, world.images);
  assert.deepEqual(first.images.dims, [1, 3, 640, 640]);
  assert.deepEqual(first.texts.dims, [1, 16, 512]);
  assert.equal(first.texts.data.at(-1), 95);
  assert.ok(second.texts.data.every(value => value === 96));
  assert.equal(last.texts, undefined);
  assert.deepEqual(queue.saved[0].map(box => box.class_id), [80, 96]);
  assert.equal(queue.saved[1].length, 300);
  assert.equal(queue.saved[1][0].class_id, 81);
  assert.equal(queue.saved[1][299].class_id, 0);
});

test("cancellation during the first inference releases both sessions without saving a partial frame", async () => {
  const queue = gpuQueue([[preset, custom[0]]], controller => controller.abort());
  await assert.rejects(queue.run(), { name: "AbortError" });
  assert.equal(queue.runs.length, 1);
  assert.equal(queue.released.length, 2);
  assert.deepEqual(queue.saved, []);
});

test("malformed embeddings or invalid World output cannot advance a checkpoint", async () => {
  const malformed = gpuQueue([[custom[0]]]);
  malformed.vectors[0][0].pop();
  await assert.rejects(malformed.run(), error => error.cause?.message === "Invalid class embeddings");
  assert.deepEqual(malformed.loaded, []);
  const invalid = gpuQueue([[custom[0]]]);
  invalid.world.data[0] = NaN;
  await assert.rejects(invalid.run(), error => error.cause?.message === "Invalid YOLO output");
  assert.deepEqual(invalid.released, ["/api/auto-labeling/models/objects-v1.onnx"]);
  assert.deepEqual(invalid.saved, []);
});
