import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

async function loadUploadProgress() {
  const source = await readFile(
    new URL("../src/utils/uploadProgress.ts", import.meta.url),
    "utf8",
  );
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);
}

const uploadPage = await readFile(
  new URL("../src/pages/UploadPage.tsx", import.meta.url),
  "utf8",
);
const uploadApi = await readFile(
  new URL("../src/api/upload.ts", import.meta.url),
  "utf8",
);
const apiClient = await readFile(
  new URL("../src/api/client.ts", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("ETA waits for a representative window and keeps its last estimate through stalls", async () => {
  const { updateProgressEstimate } = await loadUploadProgress();

  const first = updateProgressEstimate(null, {
    key: "transfer:1",
    completed: 0,
    total: 100,
    atMs: 0,
  });
  assert.equal(first.remainingSeconds, null);

  const steady = updateProgressEstimate(first.state, {
    key: "transfer:1",
    completed: 10,
    total: 100,
    atMs: 1000,
  });
  assert.equal(steady.remainingSeconds, null);

  const stillWarming = updateProgressEstimate(steady.state, {
    key: "transfer:1",
    completed: 49,
    total: 100,
    atMs: 4999,
  });
  assert.equal(stillWarming.remainingSeconds, null);

  const stable = updateProgressEstimate(stillWarming.state, {
    key: "transfer:1",
    completed: 50,
    total: 100,
    atMs: 5000,
  });
  assert.equal(stable.remainingSeconds, 5);

  const nextPhase = updateProgressEstimate(stable.state, {
    key: "processing:9",
    completed: 1,
    total: 100,
    atMs: 5100,
  });
  assert.equal(nextPhase.remainingSeconds, null);

  const paused = updateProgressEstimate(stable.state, {
    key: "transfer:1",
    completed: 50,
    total: 100,
    atMs: 20_000,
  });
  assert.equal(paused.remainingSeconds, stable.remainingSeconds);
  const resumed = updateProgressEstimate(paused.state, {
    key: "transfer:1",
    completed: 60,
    total: 100,
    atMs: 21_000,
  });
  assert.ok(
    resumed.remainingSeconds > 4,
    "a long stall must not be mistaken for a one-second transfer burst",
  );
});

test("server processing ETA stays positive until every image is processed", async () => {
  const { updateProgressEstimate } = await loadUploadProgress();
  const samples = [
    [0, 0],
    [1_000, 50],
    [2_000, 100],
    [3_000, 150],
    [4_000, 200],
    [5_000, 250],
    [6_000, 300],
    [7_000, 350],
    [8_000, 400],
    [9_000, 450],
    [10_000, 500],
    [11_000, 550],
    [12_000, 600],
    [13_000, 650],
    [14_000, 700],
    [15_000, 750],
    [16_000, 800],
    [17_000, 850],
  ];
  let state = null;
  const observed = [];

  for (const [atMs, completed] of samples) {
    const estimate = updateProgressEstimate(state, {
      key: "processing:1",
      completed,
      total: 900,
      atMs,
    });
    state = estimate.state;
    if (atMs >= 5_000) observed.push(estimate.remainingSeconds);
  }

  assert.ok(observed.every((remaining) => remaining !== null && remaining > 0));
  const done = updateProgressEstimate(state, {
    key: "processing:1",
    completed: 900,
    total: 900,
    atMs: 18_000,
  });
  assert.equal(done.remainingSeconds, 0);
});

test("server processing progress ignores phase-local counters that reset between backend phases", async () => {
  const { uploadJobProcessingRatio } = await loadUploadProgress();

  assert.equal(uploadJobProcessingRatio({
    state: "running",
    total: 1,
    processed: 1,
    image_total: 0,
    image_processed: 0,
  }), 0);
  assert.equal(uploadJobProcessingRatio({
    state: "running",
    total: 200,
    processed: 80,
    image_total: 100,
    image_processed: 40,
  }), 0.4);
  assert.equal(uploadJobProcessingRatio({
    state: "done",
    total: 1,
    processed: 1,
    image_total: 0,
    image_processed: 0,
  }), 1);
});

test("ETA corrections are gradual when work changes from a fast phase to a slow phase", async () => {
  const { updateProgressEstimate } = await loadUploadProgress();
  let estimate = updateProgressEstimate(null, {
    key: "processing:1",
    completed: 0,
    total: 3_000,
    atMs: 0,
  });
  estimate = updateProgressEstimate(estimate.state, {
    key: "processing:1",
    completed: 500,
    total: 3_000,
    atMs: 5_000,
  });
  const fastPhaseEta = estimate.remainingSeconds;
  assert.equal(fastPhaseEta, 25);

  estimate = updateProgressEstimate(estimate.state, {
    key: "processing:1",
    completed: 510,
    total: 3_000,
    atMs: 10_000,
  });
  assert.ok(estimate.remainingSeconds !== null);
  assert.ok(
    estimate.remainingSeconds <= fastPhaseEta + 5,
    "a phase boundary must not make the displayed ETA jump abruptly",
  );

  const stalled = updateProgressEstimate(estimate.state, {
    key: "processing:1",
    completed: 510,
    total: 3_000,
    atMs: 30_000,
  });
  assert.equal(stalled.remainingSeconds, estimate.remainingSeconds);
});

test("ETA ignores alternating tiny labels and image completion bursts", async () => {
  const { updateProgressEstimate } = await loadUploadProgress();
  const total = 113_945_839_254;
  const sizes = [1_014_945, 37, 1_011_727, 37, 971_341, 37, 1_035_064, 37];
  let estimate = updateProgressEstimate(null, {
    key: "transfer:large",
    completed: 0,
    total,
    atMs: 0,
  });
  let completed = 0;
  let atMs = 0;
  const observed = [];

  for (let index = 0; index < 400; index += 1) {
    completed += sizes[index % sizes.length];
    // A large image often finishes in the same concurrent burst, while the
    // following tiny label is the next isolated completion event.
    atMs += index % 2 === 0 ? 8 : 92;
    estimate = updateProgressEstimate(estimate.state, {
      key: "transfer:large",
      completed,
      total,
      atMs,
    });
    if (estimate.remainingSeconds !== null) {
      observed.push(estimate.remainingSeconds);
    }
  }

  assert.ok(observed.length > 0);
  assert.ok(
    Math.max(...observed) / Math.min(...observed) < 1.03,
    "per-file completion order must not make a steady upload ETA jump by hours",
  );
});

test("remaining time is formatted as readable Korean duration", async () => {
  const { formatRemainingTime } = await loadUploadProgress();

  assert.equal(formatRemainingTime(null), "계산 중…");
  assert.equal(formatRemainingTime(12), "약 12초");
  assert.equal(formatRemainingTime(75), "약 1분 15초");
  assert.equal(formatRemainingTime(3720), "약 1시간 2분");
  assert.equal(formatRemainingTime(0), "곧 완료");
});

test("upload and ingestion expose image counts at sub-second polling cadence", () => {
  assert.match(apiClient, /image_total:\s*number/);
  assert.match(apiClient, /image_processed:\s*number/);
  assert.match(uploadApi, /uploadedImages:\s*number/);
  assert.match(uploadApi, /totalImages:\s*number/);
  assert.match(uploadApi, /await delay\(500\)/);
  assert.match(uploadPage, /이미지 \$\{liveProgress\.imageTotal\.toLocaleString\(\)\}장 중/);
  assert.match(uploadPage, /liveProgress\.imageProcessed\.toLocaleString\(\)/);
  assert.match(uploadPage, /전송 남은 시간/);
  assert.match(uploadPage, /서버 처리 남은 시간/);
  assert.match(uploadPage, /formatRemainingTime\(liveProgress\.etaSeconds\)/);
  assert.match(appCss, /\.upload-progress-detail/);
  assert.match(appCss, /transition:\s*width 500ms linear/);
});

test("the displayed percentage and transfer ETA use the same remaining bytes as the speed", async () => {
  const { transferSummary } = await loadUploadProgress();
  const gb = 1024 ** 3;
  assert.deepEqual(transferSummary(7.5 * gb, 16 * gb, 6.94 * 1024 ** 2), {
    percentage: 46.9, complete: false, etaSeconds: Math.ceil(8.5 * 1024 / 6.94),
  });
  assert.deepEqual(transferSummary(0, 16 * gb, null), { percentage: 0, complete: false, etaSeconds: null });
  assert.deepEqual(transferSummary(0, 0, 0), { percentage: 0, complete: false, etaSeconds: null });
  assert.deepEqual(transferSummary(16 * gb - 1, 16 * gb, 100), { percentage: 99.9, complete: false, etaSeconds: 1 });
  assert.deepEqual(transferSummary(16 * gb, 16 * gb, 100), { percentage: 100, complete: true, etaSeconds: null });
});

test("repeated metadata counts once in a manifest and paths in other units count separately", async () => {
  const { measureUpload } = await loadUploadProgress();
  const file = (relPath, kind, size) => ({ relPath, kind, file: { size } });
  const classes = file("classes.txt", "classfile", 30);
  const first = [classes, file("train/a.jpg", "image", 100), file("train/a.txt", "label", 10)];
  const second = [classes, file("train/b.jpg", "image", 200), file("notes", "other", 40)];
  const next = [classes, file("train/a.jpg", "image", 250)];
  const { totalBytes, totalImages, batches } = measureUpload([{ batches: [first, second] }, { batches: [next] }]);
  assert.equal(totalBytes, 620);
  assert.equal(totalImages, 3);
  assert.deepEqual(batches.get(first), { bytes: 140, images: 1 });
  assert.deepEqual(batches.get(second), { bytes: 200, images: 1 });
  assert.deepEqual(batches.get(next), { bytes: 280, images: 1 });
});
