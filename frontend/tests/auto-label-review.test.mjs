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
const { makeReviewCanvas, applyCanvasEdit } = review;

const catalog = [
  { class_id: 0, name: "지게차", color: "#ffaa00", model_name: "forklift" },
  { class_id: 7, name: "0", color: "#ff3300", model_name: "person" },
];
const person = { name: "person", cx: .5, cy: .5, w: .25, h: .5, confidence: .843 };
const hidden = { ...person, confidence: .34 };
const manual = { name: "지게차", cx: .2, cy: .7, w: .1, h: .2 };

test("review uses project class IDs, colors and visible counts for both model and project names", () => {
  const source = [hidden, person, manual, { ...person, name: "forklift" }];
  const canvas = makeReviewCanvas(source, catalog, .843, 800, 400);
  assert.deepEqual(canvas.classes, [
    { id: 0, name: "지게차", color: "#ffaa00", count: 2 },
    { id: 7, name: "person", color: "#ff3300", count: 1 },
  ]);
  assert.deepEqual(canvas.boxes[0], { id: 2, classId: 7, x: 300, y: 100, width: 200, height: 200, score: "0.84" });
  assert.equal(canvas.boxes[1].score, undefined);
  assert.deepEqual(canvas.boxes.map(box => box.classId), [7, 0, 0]);
  assert.equal(canvas.missingClass, undefined);
});

test("drawing after a hidden prediction appends and never replaces or reprojects prior boxes", () => {
  const precise = { ...person, cx: .38281672391, cy: .450098, w: .02712345 };
  const canvas = makeReviewCanvas([precise, hidden], catalog, .5, 800, 400);
  const added = { id: 2, classId: 0, x: 400, y: 100, width: 400, height: 200 };
  const saved = applyCanvasEdit(canvas, [{ ...canvas.boxes[0] }, added]);
  assert.equal(saved[0], precise);
  assert.equal(saved[1], hidden);
  assert.deepEqual(saved[2], { name: "지게차", cx: .75, cy: .5, w: .5, h: .5 });
  assert.deepEqual(makeReviewCanvas(saved, catalog, .1, 800, 400).boxes.map(box => box.id), [1, 2, 3]);
});

test("editing discards confidence only for changed geometry or class, deletion only affects visible rows", () => {
  const canvas = makeReviewCanvas([person, hidden, person, manual, person], catalog, .5, 800, 400);
  const [first, second, , last] = canvas.boxes;
  const saved = applyCanvasEdit(canvas, [{ ...first, classId: 0 }, { ...second, x: 400, width: 400 }, last]);
  assert.deepEqual(saved, [
    { name: "지게차", cx: .5, cy: .5, w: .25, h: .5 },
    hidden, { name: "person", cx: .75, cy: .5, w: .5, h: .5 }, person,
  ]);
  assert.deepEqual(applyCanvasEdit(canvas, []), [hidden]);
  assert.equal(canvas.source.length, 5);
});

test("a removed review class keeps its old label until individually reassigned or deleted", () => {
  const removed = { ...manual, name: "old" };
  const canvas = makeReviewCanvas([removed, removed], catalog, .5, 800, 400);
  assert.equal(canvas.missingClass, "old");
  assert.ok(canvas.boxes[0].classId < 0);
  assert.equal(canvas.classes.at(-1).name, "old");
  assert.equal(canvas.classes.at(-1).count, 2);
  const saved = applyCanvasEdit(canvas, [{ ...canvas.boxes[0], classId: 0 }]);
  assert.deepEqual(saved, [manual]);
  assert.equal(makeReviewCanvas(saved, catalog, .5, 800, 400).missingClass, undefined);
});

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

test("editing invalidates a previous PASS and undoing a corrected FAIL keeps the frame pending", () => {
  const pass = { decision: "pass", threshold: .6 };
  const initial = { cursor: 1, reviewed: 2, frames: [pass, pass] };
  const other = { position: 0, decision: null, threshold: null };
  const pending = { position: 1, decision: null, threshold: null };
  const edit = { position: 1, boxes: [] };
  const update = { cursor: 1, threshold: .5, edit };
  const history = [other, { position: 1, ...pass }];
  const cleared = applyReviewUpdate(initial, update, { version: 2 }, history, false);
  assert.deepEqual(cleared.undo, [other]);
  assert.equal(cleared.job.reviewed, 1);
  const vote = { position: 1, decision: "fail", threshold: .5 };
  const { job, undo } = applyReviewUpdate(initial, { ...update, vote }, { version: 2 }, history, false);
  assert.equal(job.reviewed, 2);
  assert.deepEqual(undo, [other, pending]);
  const undone = applyReviewUpdate(job, { cursor: 1, threshold: .5, vote: undo.at(-1) }, { version: 3 }, undo, true);
  assert.deepEqual(undone.job.frames, [pass, { decision: null, threshold: null }]);
  assert.equal(undone.job.reviewed, 1);
  assert.deepEqual(undone.undo, [other]);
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

function gpuQueue(classes, onRun, weights) {
  const controller = new AbortController();
  const loaded = [], released = [], runs = [], saved = [], embeddings = [];
  const vectors = classes.map(entries => entries.filter(c => c.prompt).map(c => Array(512).fill(c.class_id)));
  const world = worldOutput([320, 320, 100, 100, .75]);
  const modules = {
    "../utils/autoLabelReview": review,
    "./autoLabel": { getAutoLabel: id => ({
      weight_source: weights, model_classes: classes[id - 1], model: "yolo26x.onnx", total: 1, processed: 0, frames: [{ image_id: id }],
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
          inputNames: ["rgb"], outputNames: ["pred"],
          release: () => released.push(model),
          run(feeds) {
            runs.push(feeds);
            onRun?.(controller);
            if (weights) return { pred: weights.output };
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

test("custom YOLO weights use their input size, output names and class-aware suppression", async () => {
  const labels = [preset, { class_id: 1 }];
  const queue = gpuQueue([labels, labels], null, { size: 320, output: {
    dims: [1, 6, 3], data: Float32Array.from([
      160, 160, 160, 80, 80, 80, 160, 160, 160, 80, 80, 80, .75, .5, 0, 0, 0, .875,
    ]),
  } });
  await queue.run();
  assert.deepEqual(queue.loaded, ["/api/auto-labeling/1/weights"]);
  assert.deepEqual(queue.released, queue.loaded);
  assert.deepEqual(queue.runs[0].rgb.dims, [1, 3, 320, 320]);
  assert.deepEqual(queue.saved[1], [
    { cx: .5, cy: .25, w: .5, h: .25, class_id: 1, confidence: .875 },
    { cx: .5, cy: .25, w: .5, h: .25, class_id: 0, confidence: .75 },
  ]);
  const e2e = gpuQueue([labels], null, { size: 640, output: {
    dims: [1, 1, 6], data: Float32Array.from([0, 0, 320, 160, .75, 1]),
  } });
  await e2e.run();
  assert.deepEqual(e2e.saved[0], [{ cx: .25, cy: .125, w: .5, h: .25, class_id: 1, confidence: .75 }]);
  const invalid = gpuQueue([labels], null, { size: 320, output: { dims: [1, 5, 3], data: new Float32Array(15) } });
  await assert.rejects(invalid.run(), /YOLO/);
  assert.deepEqual(invalid.saved, []);
});

test("weight uploads check server support first and send the file only in the chosen workspace", async () => {
  const source = await readFile(new URL("../src/api/autoLabel.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [], api = {};
  let options = {};
  new Function("require", "exports", js)(() => ({
    captureWorkspaceId: () => 17,
    requestJson: (path, init) => {
      calls.push([path, init]);
      return path.endsWith("/options") ? options : { ids: [5, 4] };
    },
  }), api);
  const input = { dataset_ids: [2, 1], threshold: .25 };
  const onProgress = () => {};
  const file = { name: "best.PT" };
  await assert.rejects(api.uploadAutoLabels(input, file, onProgress), /준비 중/);
  assert.deepEqual(calls, [["/api/auto-labeling/options", { workspaceId: 17 }]]);
  options = { upload_formats: [], weight_error: "ONNX 변환 패키지가 없습니다." };
  await assert.rejects(api.uploadAutoLabels(input, file, onProgress), /ONNX/);
  assert.ok(calls.every(([path]) => path.endsWith("/options")));
  options = { upload_formats: ["onnx", "pt"] };
  assert.deepEqual(await api.uploadAutoLabels(input, file, onProgress), { ids: [5, 4] });
  const [path, init] = calls.at(-1);
  assert.equal(path, "/api/auto-labeling/weights/upload?threshold=0.25&format=pt&dataset_ids=2&dataset_ids=1");
  assert.equal(init.body, file);
  assert.equal(init.workspaceId, 17);
  assert.equal(init.method, "POST");
  assert.equal(init.onUploadProgress, onProgress);
  options.weight_chunk_bytes = 4 * 1024 ** 2;
  const progress = [];
  const large = { name: "large.onnx", size: 256 * 1024 ** 2, slice: (from, to) => ({ from, to }) };
  await api.uploadAutoLabels(input, large, value => progress.push(value));
  const parts = calls.filter(([, request]) => request.method === "PUT");
  assert.equal(parts.length, 64);
  for (const [index, [path, request]] of parts.entries()) {
    const offset = index * options.weight_chunk_bytes;
    assert.match(path, /^\/api\/auto-labeling\/weights\/parts\/[a-f0-9]{32}\?/);
    assert.equal(Number(new URLSearchParams(path.split("?")[1]).get("offset")), offset);
    assert.deepEqual(request.body, { from: offset, to: offset + options.weight_chunk_bytes });
    assert.equal(request.workspaceId, 17);
  }
  const [finish, post] = calls.at(-1);
  assert.equal(post.body, undefined);
  assert.equal(post.method, "POST");
  assert.equal(post.workspaceId, 17);
  assert.equal(new URLSearchParams(finish.split("?")[1]).get("upload_id"), parts[0][0].split("?")[0].split("/").at(-1));
  assert.equal(progress.at(-1), 1);
});

test("a busy conversion retries the final request only, while failed uploads discard their parts", async () => {
  const source = await readFile(new URL("../src/api/autoLabel.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [], api = {};
  class ApiError extends Error {}
  let busy = true, offline = false;
  new Function("require", "exports", js)(() => ({
    ApiError, captureWorkspaceId: () => 23,
    requestJson: async (path, init) => {
      if (path.endsWith("/options")) return { upload_formats: ["pt"], weight_chunk_bytes: 4 };
      calls.push([path, init.method, init.workspaceId]);
      if (init.method === "PUT" && offline) throw new TypeError("offline");
      if (init.method === "POST" && busy) {
        busy = false;
        throw Object.assign(new ApiError(), { status: 429, retryAfterMs: 1 });
      }
      return { ids: [99] };
    },
  }), api);
  const file = { name: "custom.pt", size: 6, slice: (start, end) => ({ start, end }) };
  const submit = () => api.uploadAutoLabels({ dataset_ids: [1], threshold: .5 }, file, () => {});
  assert.deepEqual(await submit(), { ids: [99] });
  assert.deepEqual(calls.map(([, method]) => method), ["PUT", "PUT", "POST", "POST"]);
  assert.deepEqual(calls[2], calls[3]);
  offline = true;
  await assert.rejects(submit(), /offline/);
  assert.deepEqual(calls.slice(-2).map(([, method]) => method), ["PUT", "DELETE"]);
  assert.equal(calls.at(-1)[0], calls.at(-2)[0].split("&offset")[0]);
  assert.ok(calls.every(([, , id]) => id === 23));
});
