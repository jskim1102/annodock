import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/utils/autoLabelReview.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { adjacentFrame, applyReviewUpdate, nextPending, readDetections } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
);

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
  assert.deepEqual(readDetections(rows, 0, { x: 0, y: 160, w: 640, h: 320 }),
    [{ cx: .5, cy: .25, w: .5, h: .5, confidence: .25 }]);
  assert.deepEqual(readDetections(Float32Array.of(0, 0, 640, 640, .5, 3), 3,
    { x: 160, y: 0, w: 320, h: 640 }), [{ cx: .5, cy: .5, w: 1, h: 1, confidence: .5 }]);
});
