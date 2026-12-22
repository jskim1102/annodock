import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

async function loadTrainingArguments() {
  const source = await readFile(
    new URL("../src/utils/trainingArguments.ts", import.meta.url),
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

const trainPage = await readFile(
  new URL("../src/pages/TrainPage.tsx", import.meta.url),
  "utf8",
);
const trainingApi = await readFile(
  new URL("../src/api/training.ts", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("RTX 3090 defaults cover the complete supported training recipe", async () => {
  const { RTX_3090_TRAINING_DEFAULTS } = await loadTrainingArguments();

  assert.deepEqual(RTX_3090_TRAINING_DEFAULTS, {
    epochs: 200,
    imgsz: 640,
    batch: 32,
    device: 0,
    optimizer: "auto",
    lr0: 0.01,
    lrf: 0.01,
    warmup_epochs: 3,
    cos_lr: true,
    patience: 30,
    augment: true,
    mosaic: 1,
    mixup: 0,
    copy_paste: 0,
    close_mosaic: 10,
    hsv_h: 0.015,
    hsv_s: 0.7,
    hsv_v: 0.4,
    fliplr: 0.5,
    scale: 0.5,
    translate: 0.1,
    workers: 8,
    cache: "ram",
    amp: true,
    compile: true,
    deterministic: false,
    save_period: 25,
    multi_scale: 0,
    exclude_unlabeled_images: false,
    include_unlabeled_images_in_test: false,
  });
});

test("recommendation POST sends matching split inputs and class mapping without mutating a run", async () => {
  const javascript = ts.transpileModule(trainingApi, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/import .* from "\.\/client";/, "const requestJson = (url, init) => ({ url, init });");
  const { getTrainingRecommendation } = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);
  const options = {
    goal: "balanced", weights: "yolo26s.pt", imgsz: 640, multiScale: 0, trainRatio: 0.7, validRatio: 0.2,
    testRatio: 0.1, seed: 0, extraDatasetIds: [92, 93], excludeUnlabeledImages: true, includeUnlabeledImagesInTest: false,
    classMap: [{ name: "차", sources: [{ project_id: 1, class_id: 0 }] }], catalogVersions: { 91: 1, 92: 1, 93: 2 },
  };
  const { url, init } = getTrainingRecommendation(91, options);
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), { class_map: options.classMap, catalog_versions: options.catalogVersions });
  const request = new URL(url, "https://example.test");
  assert.equal(request.pathname, "/api/datasets/91/training-recommendation");
  assert.deepEqual(request.searchParams.getAll("extra_dataset_ids"), ["92", "93"]);
  assert.deepEqual(["goal", "seed", "train_ratio", "valid_ratio", "test_ratio"].map(key => request.searchParams.get(key)),
    ["balanced", "0", "0.7", "0.2", "0.1"]);
  const twoWay = getTrainingRecommendation(91, { ...options, trainRatio: 0.8, seed: undefined, testRatio: undefined, classMap: null });
  assert.doesNotMatch(twoWay.url, /seed=|test_ratio=/);
  assert.equal(JSON.parse(twoWay.init.body).class_map, null);
});

test("the API request type carries every persisted worker argument", () => {
  for (const field of [
    "device", "optimizer", "lr0", "lrf", "warmup_epochs", "cos_lr",
    "patience", "augment", "mosaic", "mixup", "copy_paste", "close_mosaic", "hsv_h",
    "hsv_s", "hsv_v", "fliplr", "scale", "translate", "workers",
    "cache", "amp", "compile", "deterministic", "save_period", "multi_scale",
    "exclude_unlabeled_images", "include_unlabeled_images_in_test",
  ]) {
    assert.match(trainingApi, new RegExp(`\\b${field}\\??:`), field);
  }
});

test("the training form submits every editable and fixed detection parameter to the API", () => {
  assert.match(trainPage, /RTX_3090_TRAINING_DEFAULTS/);
  assert.match(trainPage, /"추천값 적용됨" : "추천값 적용"/);
  assert.doesNotMatch(trainPage, /RTX 3090 추천값/);
  for (const binding of [
    "device: 0", "optimizer", "lr0: Number\\(lr0\\)", "lrf: Number\\(lrf\\)",
    "warmup_epochs: Number\\(warmupEpochs\\)", "cos_lr: cosLr", "patience: Number\\(patience\\)",
    "augment", "mosaic: Number\\(mosaic\\)", "mixup: Number\\(mixup\\)",
    "copy_paste: 0", "close_mosaic: RTX_3090_TRAINING_DEFAULTS.close_mosaic",
    "hsv_h: Number\\(hsvH\\)",
    "hsv_s: Number\\(hsvS\\)", "hsv_v: Number\\(hsvV\\)",
    "fliplr: Number\\(fliplr\\)", "scale: Number\\(scale\\)",
    "translate: Number\\(translate\\)", "workers: Number\\(workers\\)",
    "cache", "amp", "compile", "deterministic", "save_period: Number\\(savePeriod\\)",
    "multi_scale: Number\\(multiScale\\)",
    "exclude_unlabeled_images: excludeUnlabeledImages",
    "include_unlabeled_images_in_test: includeUnlabeledImagesInTest",
  ]) {
    assert.match(trainPage, new RegExp(binding), binding);
  }
  assert.match(trainPage, /compile && Number\(multiScale\) > 0/);
});

test("the training form can exclude unlabeled images from recommendations and splits", () => {
  assert.match(trainPage, /useState<boolean>\(RTX_3090_TRAINING_DEFAULTS\.exclude_unlabeled_images\)/);
  assert.match(trainPage, /id="exclude-unlabeled-images"/);
  assert.match(trainPage, /checked=\{excludeUnlabeledImages\}/);
  assert.match(trainPage, />라벨 없는 이미지 제외</);
  assert.match(trainPage, /excludeUnlabeledImages\s*\? recommendation\?\.labeled_images/);
  assert.match(trainPage, /excludeUnlabeledImages\s*&&\s*!includeUnlabeledImagesInTest\s*\? eligibleImages\s*:\s*totalImages/);
  assert.match(trainingApi, /excludeUnlabeledImages: boolean/);
  assert.match(trainingApi, /exclude_unlabeled_images: String\(options\.excludeUnlabeledImages\)/);
});

test("three-way mode can reserve missing-label images for test only", () => {
  assert.match(trainPage, /useState<boolean>\(RTX_3090_TRAINING_DEFAULTS\.include_unlabeled_images_in_test\)/);
  assert.match(trainPage, /id="include-unlabeled-images-in-test"/);
  assert.match(trainPage, /checked=\{includeUnlabeledImagesInTest\}/);
  assert.match(trainPage, /disabled=\{splitMode !== "3way" \|\| !excludeUnlabeledImages\}/);
  assert.match(trainPage, />라벨 없는 이미지 test에 포함</);
  assert.match(trainPage, /setIncludeUnlabeledImagesInTest\(false\)/);
  assert.doesNotMatch(trainPage, /if \(checked\) setExcludeUnlabeledImages\(false\)/);
  assert.match(trainPage, /excludeUnlabeledImages\s*&&\s*!includeUnlabeledImagesInTest\s*\? eligibleImages\s*:\s*totalImages/);
  assert.match(trainingApi, /includeUnlabeledImagesInTest: boolean/);
  assert.match(trainingApi, /include_unlabeled_images_in_test: String\(options\.includeUnlabeledImagesInTest\)/);
});

test("unlabeled image controls sit below the class list and above the split preview", () => {
  assert.match(trainPage, /className=\{`training-data-option\$\{excludeUnlabeledImages \? " is-selected" : ""\}`\}/);
  assert.match(trainPage, /training-data-option-title/);
  assert.match(trainPage, />3-way 전용</);
  assert.doesNotMatch(trainPage, /라벨 없는 이미지 처리/);
  assert.doesNotMatch(trainPage, />선택됨</);
  const summary = trainPage.slice(trainPage.indexOf('className="card card-pad training-summary-card"'));
  assert.match(summary, /training-class-image-list[\s\S]*id="exclude-unlabeled-images"[\s\S]*id="include-unlabeled-images-in-test"[\s\S]*분할 미리보기/);
  assert.match(appCss, /\.training-option-list input\s*\{[^}]*accent-color:\s*var\(--color-accent\)/);
  assert.match(appCss, /\.training-data-option\.is-disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(trainPage, /라벨 소스와 bbox가 없는 이미지를 제외하고 나머지만 분할합니다\./);
  assert.match(trainPage, /제외된 라벨 없는 이미지를 test에만 추가합니다\./);
  assert.equal((trainPage.match(/className="training-data-checkbox"/g) ?? []).length, 2);
});

test("primary training fields are ordered run, split, Model", () => {
  const runIndex = trainPage.indexOf('htmlFor="run-name">Run 이름</label>');
  const splitIndex = trainPage.indexOf('>분할</span>');
  const modelIndex = trainPage.indexOf('htmlFor="preset">모델</label>');

  assert.ok(runIndex >= 0);
  assert.ok(splitIndex > runIndex);
  assert.ok(modelIndex > splitIndex);
});

test("optimization and augmentation groups expose the missing controls", () => {
  assert.match(trainPage, />최적화 파라미터</);
  assert.match(trainPage, />증강 파라미터</);
  for (const id of [
    "optimizer", "lr0", "lrf", "warmup-epochs", "patience", "mosaic",
    "mixup", "hsv-h", "hsv-s", "hsv-v", "fliplr",
    "scale", "translate", "multi-scale",
  ]) {
    assert.match(trainPage, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(trainPage, /id="copy-paste"/);
});

test("RTX 3090 recommendation is fetched, applied, and multi-scale disables compile", () => {
  assert.match(trainingApi, /interface TrainingRecommendation/);
  assert.match(trainingApi, /getTrainingRecommendation/);
  assert.match(trainingApi, /training-recommendation\?\$\{query\}/);
  assert.match(trainPage, /getTrainingRecommendation/);
  for (const setter of [
    "setEpochs", "setImgsz", "setBatch", "setOptimizer", "setLr0",
    "setWarmupEpochs", "setPatience", "setMosaic", "setMixup", "setScale",
    "setAmp", "setCompile",
  ]) {
    assert.match(trainPage, new RegExp(`${setter}\\(`), setter);
  }
  assert.match(trainPage, /if \(Number\(value\) > 0\) setCompile\(false\)/);
});
