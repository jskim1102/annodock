import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { dataset, harness } from "./helpers/page-harness.mjs";

const trainPage = await readFile(
  new URL("../src/pages/TrainPage.tsx", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("training summary loads class image counts for its dataset", () => {
  assert.match(trainPage, /getProjectClassImageCounts/);
  assert.match(trainPage, /getProjectClassImageCounts\(projectId, \[datasetId, \.\.\.extraDatasetIds\], signal\)/);
  assert.match(trainPage, /type ProjectClassImageCount/);
});

test("training summary presents class and total image counts as one stat panel", () => {
  const summaryStart = trainPage.indexOf('className="card training-summary-card"');
  const summaryEnd = trainPage.indexOf('className="training-actions"', summaryStart);
  const summaryMarkup = trainPage.slice(summaryStart, summaryEnd);

  assert.match(summaryMarkup, /className="training-class-image-list"/);
  assert.match(summaryMarkup, /className="training-class-stat"/);
  assert.match(summaryMarkup, /className="training-class-stat-heading"[\s\S]*<i[\s\S]*item\.name/);
  assert.match(summaryMarkup, /className="training-class-stat-value mono"/);
  assert.match(summaryMarkup, /item\.image_count\.toLocaleString\(\).*장/);
  assert.match(summaryMarkup, /className="training-class-stat is-total"/);
  assert.match(summaryMarkup, />전체 이미지</);
  assert.match(summaryMarkup, /selectedTotal\.toLocaleString\(\).*장/);
  assert.doesNotMatch(summaryMarkup, /합계 이미지[\s\S]*클래스/);
});

test("training image stats use equal centered columns with clear dividers", () => {
  const cardRule = appCss.match(/\.training-summary-card\s*\{([^}]*)\}/)?.[1] ?? "";
  const listRule = appCss.match(/\.training-class-image-list\s*\{([^}]*)\}/)?.[1] ?? "";
  const statRule = appCss.match(/\.training-class-stat\s*\{([^}]*)\}/)?.[1] ?? "";
  const totalRule = appCss.match(/\.training-class-stat\.is-total\s*\{([^}]*)\}/)?.[1] ?? "";
  const dividedRule = appCss.match(/\.training-class-stat \+ \.training-class-stat\s*\{([^}]*)\}/)?.[1] ?? "";
  const headingRule = appCss.match(/\.training-class-stat-heading\s*\{([^}]*)\}/)?.[1] ?? "";
  const dotRule = appCss.match(/\.training-class-stat-heading i\s*\{([^}]*)\}/)?.[1] ?? "";
  const valueRule = appCss.match(/\.training-class-stat-value\s*\{([^}]*)\}/)?.[1] ?? "";
  const titleRule = appCss.match(/\.training-summary-card \.card-title\s*\{([^}]*)\}/)?.[1] ?? "";
  const splitTitleRule = appCss.match(/\.training-summary-card \.summary-kicker\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(cardRule, /width:\s*400px/);
  assert.match(listRule, /display:\s*grid/);
  assert.match(listRule, /grid-auto-flow:\s*column/);
  assert.match(listRule, /grid-auto-columns:\s*minmax\(max-content, 1fr\)/);
  assert.match(listRule, /overflow-x:\s*auto/);
  assert.match(totalRule, /position:\s*sticky/);
  assert.match(totalRule, /right:\s*0;/);
  assert.match(totalRule, /background:\s*var\(--color-surface\)/);
  assert.match(listRule, /border:\s*1px solid var\(--color-divider-strong\)/);
  assert.match(statRule, /display:\s*grid/);
  assert.match(statRule, /min-height:\s*72px/);
  assert.match(statRule, /padding:\s*var\(--space-4\) var\(--space-3\)/);
  assert.match(statRule, /place-items:\s*center/);
  assert.match(dividedRule, /border-left:\s*1px solid var\(--color-divider\)/);
  assert.match(headingRule, /display:\s*inline-flex/);
  assert.match(headingRule, /align-items:\s*center/);
  assert.match(dotRule, /width:\s*8px/);
  assert.match(dotRule, /height:\s*8px/);
  assert.match(headingRule, /font-size:\s*var\(--text-xs\)/);
  assert.match(valueRule, /font-size:\s*var\(--text-lg\)/);
  assert.match(titleRule, /font-size:\s*var\(--text-xl\)/);
  assert.match(splitTitleRule, /font-size:\s*var\(--text-lg\)/);
  assert.match(splitTitleRule, /text-transform:\s*none/);
});

const submitTraining = async (view) => {
  await view.find((node) => node.type === "form").props.onSubmit({ preventDefault() {}, currentTarget: { isConnected: true } });
  await view.flush();
  return view.context.calls.find(([name]) => name === "startTraining");
};

test("several datasets train together without creating a dataset the user can see", async (t) => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91, extraDatasetIds: [15, 19] }, {
    getTrainingInputs: (first, extras) => ({
      project_id: dataset.project_id, label_type: "bbox",
      datasets: [first, ...extras].map(id => ({ id, name: `set-${id}`, image_count: id })),
    }),
  });
  const calls = (wanted) => view.context.calls.filter(([name]) => name === wanted);
  assert.deepEqual(calls("getTrainingInputs").map(call => call.slice(1, 3)), [[91, [15, 19]]]);
  assert.equal(calls("getDataset").length + calls("getProject").length, 0);
  assert.deepEqual(calls("getProjectClassImageCounts")[0].slice(1, 3), [31, [91, 15, 19]]);
  assert.ok(calls("getTrainingRecommendation").length > 0);
  for (const [, id, options] of calls("getTrainingRecommendation")) {
    assert.equal(id, 91);
    assert.deepEqual(options.extraDatasetIds, [15, 19]);
  }
  assert.match(view.text(), /학습 데이터 — 데이터셋 3개/);
  assert.match(view.text(), /set-91 외 2개/);
  // 데이터셋마다 한 줄, 전체 수는 합
  assert.match(view.text(), /set-9191set-1515set-1919/);
  assert.match(view.text(), /전체 이미지125장/);
  assert.doesNotMatch(view.text(), /단일 데이터셋/);

  const [, datasetId, body] = await submitTraining(view);
  assert.equal(datasetId, 91);
  assert.deepEqual(body.extra_dataset_ids, [15, 19]);
  // 병합 데이터셋을 만드는 호출이 없다 — 그런 이름을 부르면 harness 가 "unexpected API call" 로 실패한다
  assert.deepEqual(view.context.navigated, ["/runs/501"]);
});

test("one dataset trains exactly as before", async (t) => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 });
  assert.deepEqual(view.context.calls.filter(([name]) => name === "getTrainingInputs").map(([, id]) => id), [91]);
  assert.match(view.text(), /학습 데이터 — 단일 데이터셋/);
  assert.doesNotMatch(view.text(), /외 \d+개/);
  const [, , body] = await submitTraining(view);
  assert.equal("extra_dataset_ids" in body, false);
});

test("the training route reads ?with= into the extra dataset ids", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const parser = app.match(/const extra = (\[\.\.\.new Set\(\(search\.get\("with"\)[\s\S]*?id !== datasetId\));/)?.[1];
  assert.ok(parser, "App.tsx parses ?with=");
  const extra = (query, datasetId = 91) => new Function("search", "datasetId", `return ${parser};`)(new URLSearchParams(query), datasetId);
  assert.deepEqual(extra("with=15,19"), [15, 19]);
  assert.deepEqual(extra("with=15%2C19&ws=3"), [15, 19]);
  assert.deepEqual(extra(""), []);
  assert.deepEqual(extra("with="), []);
  // 양의 정수만, 중복과 주소의 데이터셋은 뺀다
  assert.deepEqual(extra("with=15,15,91,0,-2,1.5,abc,,19"), [15, 19]);
  assert.match(app, /<TrainPage key=\{`\$\{datasetId\}:\$\{extra\.join\(","\)\}`\} datasetId=\{datasetId\} extraDatasetIds=\{extra\} \/>/);
});

test("the recommendation request repeats extra_dataset_ids and the run thumbnail has its own address", async () => {
  const api = await readFile(new URL("../src/api/training.ts", import.meta.url), "utf8");
  assert.match(api, /for \(const id of options\.extraDatasetIds \?\? \[\]\) query\.append\("extra_dataset_ids", String\(id\)\);/);
  assert.match(api, /extra_dataset_ids\?: number\[\];/);
  assert.match(api, /image_id: number \| null;/);
  assert.ok(api.includes("return `/api/runs/${runId}/inference-images/${runImageId}/thumb`;"));
});

test("a late recommendation preserves user input and can be applied explicitly", async t => {
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
    getTrainingRecommendation: () => pending,
  });
  const batch = () => view.find(node => node.props?.id === "batch");
  batch().props.onChange({ target: { value: "8" } });
  resolve({
    epochs: 100, imgsz: 640, batch: 32, optimizer: "auto", lr0: 0.01, warmup_epochs: 3,
    patience: 30, mosaic: 1, mixup: 0, scale: 0.5, amp: true, compile: false,
    train_images: 7, small_object_ratio: 0, effective_max_imgsz: 640,
  });
  await view.flush();
  assert.equal(batch().props.value, "8");
  view.button("RTX 3090 추천값 적용").props.onClick();
  await view.flush();
  assert.equal(batch().props.value, "32");
  assert.equal(view.context.calls.filter(([name]) => name === "getTrainingRecommendation").length, 1);
});

test("a warning means the run was accepted and cannot be submitted again", async t => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
    startTraining: { run_id: 42, warnings: ["확인 필요"] },
  });
  await submitTraining(view);
  assert.match(view.text(), /확인 필요/);
  assert.equal(view.button("학습 요청 완료").props.disabled, true);
  assert.ok(view.find(node => node.props?.href === "/runs/42"));
  await submitTraining(view);
  assert.equal(view.context.calls.filter(([name]) => name === "startTraining").length, 1);
});
