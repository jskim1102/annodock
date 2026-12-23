import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { ApiError, harness, settleRecommendation, submitTraining, textOf, trainingInputs } from "./helpers/page-harness.mjs";

const trainPage = await readFile(
  new URL("../src/pages/TrainPage.tsx", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("training summary loads class image counts with the selected projects", async t => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 });
  assert.match(view.text(), /표지판8장/);
  assert.ok(!view.context.calls.some(([name]) => name === "getProjectClassImageCounts"));
});

test("training summary presents class and total image counts as one stat panel", () => {
  const summaryStart = trainPage.indexOf('className="card card-pad training-summary-card"');
  const summaryEnd = trainPage.indexOf('className="training-actions"', summaryStart);
  const summaryMarkup = trainPage.slice(summaryStart, summaryEnd);

  assert.match(summaryMarkup, /className="training-class-image-list"/);
  assert.match(summaryMarkup, /className="training-class-stat"/);
  assert.match(summaryMarkup, /className="training-class-stat-heading"[\s\S]*<i[\s\S]*item\.name/);
  assert.match(summaryMarkup, /className="training-class-stat-value mono"/);
  assert.match(summaryMarkup, /item\.image_count\.toLocaleString\(\).*장/);
  assert.match(summaryMarkup, /<h3>분할 미리보기<\/h3>[\s\S]*전체 이미지/);
  assert.match(summaryMarkup, /className="training-split-bar"[\s\S]*flex: counts\[key\]/);
  assert.match(summaryMarkup, />전체 이미지</);
  assert.match(summaryMarkup, /selectedTotal\.toLocaleString\(\).*장/);
  assert.doesNotMatch(summaryMarkup, /합계 이미지[\s\S]*클래스/);
});

test("class counts use a scrollable vertical list with colored dots and right-aligned values", () => {
  const listRule = appCss.match(/\.training-class-image-list\s*\{([^}]*)\}/)?.[1] ?? "";
  const statRule = appCss.match(/\.training-class-stat\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(listRule, /display:\s*grid/);
  assert.match(listRule, /max-height:[^}]*overflow:\s*auto/);
  assert.match(statRule, /display:\s*flex/);
  assert.match(statRule, /overflow-wrap:\s*anywhere/);
  assert.match(appCss, /\.training-class-stat-heading i\s*\{[^}]*border-radius:\s*50%/);
  assert.match(appCss, /\.training-class-stat-value\s*\{[^}]*margin-left:\s*auto/);
});

test("several datasets in one project train directly without creating a visible dataset", async (t) => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91, extraDatasetIds: [15, 19] }, {
    getTrainingInputs: (first, extras) => trainingInputs("bbox",
      [first, ...extras].map(id => ({ id, name: `set-${id}`, image_count: id }))),
  });
  const calls = (wanted) => view.context.calls.filter(([name]) => name === wanted);
  assert.deepEqual(calls("getTrainingInputs").map(call => call.slice(1, 3)), [[91, [15, 19]]]);
  assert.equal(calls("getDataset").length + calls("getProject").length, 0);
  assert.equal(calls("getProjectClassImageCounts").length, 0);
  assert.ok(calls("getTrainingRecommendation").length > 0);
  for (const [, id, options] of calls("getTrainingRecommendation")) {
    assert.equal(id, 91);
    assert.deepEqual(options.extraDatasetIds, [15, 19]);
  }
  assert.match(view.text(), /데이터셋 3개/);
  assert.equal(view.button("클래스 맞추기"), undefined);
  assert.equal(view.button("클래스 수정"), undefined);
  assert.match(view.text(), /클래스별 이미지 수1개/);
  assert.equal(view.button("학습 시작").props.disabled, false);
  assert.equal(calls("getDatasetImages").length, 0);
  assert.match(view.text(), /set-91 외 2개/);
  // 데이터셋마다 한 줄, 전체 수는 합
  assert.match(view.text(), /set-9191set-1515set-1919/);
  assert.match(view.text(), /전체 이미지125장/);
  assert.doesNotMatch(view.text(), /단일 데이터셋/);

  const [, datasetId, body] = await submitTraining(view);
  assert.equal(datasetId, 91);
  assert.deepEqual(body.extra_dataset_ids, [15, 19]);
  assert.deepEqual(body.catalog_versions, { 91: 1, 15: 2, 19: 3 });
  // 병합 데이터셋을 만드는 호출이 없다 — 그런 이름을 부르면 harness 가 "unexpected API call" 로 실패한다
  assert.deepEqual(view.context.navigated, ["/runs/501"]);
});

test("single transferred dataset loads its photo in the team without switching training workspace", async t => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
    getTrainingInputs: trainingInputs("bbox", [{ id: 91, name: "팀 데이터", image_count: 10, workspace_id: 73 }]),
    getDatasetImages: { items: [{ id: 27 }] },
    imageResourceUrl: (id, kind) => `/images/${id}/${kind}`,
  });
  assert.equal(view.context.calls.find(([name]) => name === "getDatasetImages")[5].workspaceId, 73);
  const thumb = view.find(node => node.type === "AuthenticatedImage");
  assert.equal(await thumb.props.resourcePath, "/images/27/thumb");
  assert.equal(thumb.props.workspaceId, 73);
  assert.equal(view.context.workspace.active.id, 71);
});

test("one dataset shows the class count and starts without matching or editing", async (t) => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 });
  assert.deepEqual(view.context.calls.filter(([name]) => name === "getTrainingInputs").map(([, id]) => id), [91]);
  assert.match(view.text(), /데이터셋 1개/);
  assert.equal(view.button("클래스 맞추기"), undefined);
  assert.equal(view.button("클래스 수정"), undefined);
  assert.match(view.text(), /클래스별 이미지 수1개/);
  assert.equal(view.button("학습 시작").props.disabled, false);
  assert.equal(view.context.calls.some(([name]) => name === "startTraining"), false);
  assert.deepEqual(view.context.calls.filter(([name]) => name === "getDatasetImages").map(call => call.slice(1, 4)), [[91, 0, 1]]);
  assert.doesNotMatch(view.text(), /외 \d+개/);
  const [, , body] = await submitTraining(view);
  assert.equal("run_name" in body, false);
  assert.equal("extra_dataset_ids" in body, false);
  assert.deepEqual(body.class_map, [{ name: "표지판", sources: [{ project_id: 31, class_id: 0 }] }]);
  assert.equal(body.seed, 0);
  const recommendations = view.context.calls.filter(([name]) => name === "getTrainingRecommendation");
  assert.equal(recommendations.length, 1);
  const request = recommendations[0][2];
  assert.deepEqual(request.classMap, body.class_map);
  assert.deepEqual(request.catalogVersions, body.catalog_versions);
  assert.deepEqual([request.goal, request.trainRatio, request.validRatio, request.testRatio, request.seed],
    ["balanced", 0.7, 0.2, 0.1, 0]);
});

test("the run name survives split and class changes without triggering a recommendation", async t => {
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 });
  const field = id => view.find(node => node.props.id === id).props;
  const toggle = (id, checked) => field(id).onChange({ target: { checked } });
  assert.equal(field("run-name").disabled, false);
  field("run-name").onChange({ target: { value: "  지게차 1차  " } });
  await settleRecommendation(view);
  assert.equal(view.context.calls.filter(([name]) => name === "getTrainingRecommendation").length, 1);

  const exclude = "exclude-unlabeled-images";
  const testOnly = "include-unlabeled-images-in-test";
  assert.equal(field(testOnly).disabled, true);
  toggle(exclude, true);
  assert.equal(field(testOnly).disabled, false);
  toggle(testOnly, true);
  view.button("2-way · train/valid").props.onClick();
  assert.equal(field(testOnly).checked, false);
  assert.equal(field(testOnly).disabled, true);
  view.button("3-way · train/valid/test").props.onClick();
  toggle(testOnly, true);
  toggle(exclude, false);
  assert.equal(field(testOnly).checked, false);
  toggle(exclude, true);
  toggle(testOnly, true);
  await settleRecommendation(view);
  const [, , body] = await submitTraining(view);
  assert.equal(body.run_name, "지게차 1차");
  assert.equal(body.exclude_unlabeled_images, true);
  assert.equal(body.include_unlabeled_images_in_test, true);
});

test("summary checkboxes select the same labels for recommendation and training and never submit an empty selection", async t => {
  const inputs = trainingInputs();
  inputs.projects[0].classes = [
    { name: "person", class_id: 0, image_count: 995, annotation_count: 1200 },
    { name: "forklift", class_id: 1, image_count: 1008, annotation_count: 1100 },
  ];
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, { getTrainingInputs: inputs });
  const checkbox = name => view.find(node => node.props["aria-label"] === `${name} 학습에 포함`).props;
  const recommendations = () => view.context.calls.filter(([name]) => name === "getTrainingRecommendation");
  assert.equal(checkbox("person").checked, true);
  checkbox("person").onChange();
  assert.equal(checkbox("person").checked, false);
  assert.equal(view.button("클래스 수정"), undefined);
  assert.match(view.text(), /클래스별 이미지 수2개/);
  assert.equal(checkbox("forklift").checked, true);
  checkbox("forklift").onChange();
  await settleRecommendation(view);
  assert.match(view.text(), /학습할 클래스를 하나 이상 선택하세요/);
  assert.equal(view.button("학습 시작").props.disabled, true);
  assert.equal(await submitTraining(view), undefined);
  assert.equal(recommendations().length, 1);

  checkbox("forklift").onChange();
  await settleRecommendation(view);
  const [, , body] = await submitTraining(view);
  assert.deepEqual(body.class_map, [{ name: "forklift", sources: [{ project_id: 31, class_id: 1 }] }]);
  assert.deepEqual(recommendations().at(-1)[2].classMap, body.class_map);
});

test("identical names with different project class IDs train directly and map by name", async t => {
  const inputs = trainingInputs("bbox", [{ id: 91, image_count: 10 }, { id: 92, image_count: 10 }]);
  const sign = inputs.projects[0].classes[0];
  inputs.projects[0].classes.push({ ...sign, class_id: 1, name: "사람" });
  inputs.projects.push({ ...inputs.projects[0], id: 32, name: "B", classes: [
    { ...sign, name: "사람" }, { ...sign, class_id: 1 },
  ] });
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91, extraDatasetIds: [92] }, { getTrainingInputs: inputs });
  assert.equal(view.button("클래스 수정"), undefined);
  assert.equal(view.button("클래스 맞추기"), undefined);
  assert.equal(view.button("학습 시작").props.disabled, false);
  const [, , body] = await submitTraining(view);
  assert.deepEqual(body.class_map, [
    { name: "표지판", sources: [{ project_id: 31, class_id: 0 }, { project_id: 32, class_id: 1 }] },
    { name: "사람", sources: [{ project_id: 31, class_id: 1 }, { project_id: 32, class_id: 0 }] },
  ]);
  assert.deepEqual(view.context.calls.find(([name]) => name === "getTrainingRecommendation")[2].classMap, body.class_map);
});

test("unchecking one project keeps the other source without showing class editing for identical classes", async t => {
  const inputs = trainingInputs("polygon", [{ id: 91, image_count: 10 }, { id: 92, image_count: 10 }]);
  inputs.projects.push({ ...inputs.projects[0], id: 32, name: "B" });
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91, extraDatasetIds: [92] }, {
    getTrainingInputs: inputs,
    getModels: [{ name: "yolo26s-seg.pt", type: "preset", size_mb: 20 }],
  });
  const control = name => view.find(node => node.props["aria-label"] === name).props;
  control("B · 표지판 학습에 포함").onChange();
  await settleRecommendation(view);
  assert.equal(view.button("클래스 수정"), undefined);
  assert.equal(view.button("클래스 맞추기"), undefined);
  assert.equal(view.button("학습 시작").props.disabled, false);
  assert.equal(control("B · 표지판 학습에 포함").checked, false);
  const [, , body] = await submitTraining(view);
  assert.deepEqual(body.class_map, [{ name: "표지판", sources: [{ project_id: 31, class_id: 0 }] }]);
});

test("a stale class map prompts a reload and the next submission uses the refreshed versions", async t => {
  let version = 7;
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
    getTrainingInputs: () => ({ ...trainingInputs(), catalog_versions: { 91: version } }),
    startTraining: (_, body) => {
      if (body.catalog_versions[91] !== version) {
        throw new ApiError(409, "클래스 목록이 바뀌었습니다. 학습 설정을 다시 불러오세요.", { code: "class_catalog_changed" });
      }
      return { run_id: 502, warnings: [] };
    },
  });
  version++;
  await submitTraining(view);
  assert.match(view.text(), /학습 설정을 다시 불러오세요/);
  assert.equal(view.button("학습 시작"), undefined);
  view.button("다시 시도").props.onClick();
  await view.flush();
  await submitTraining(view);
  assert.deepEqual(view.context.calls.filter(([name]) => name === "startTraining")
    .map(([, , body]) => body.catalog_versions), [{ 91: 7 }, { 91: 8 }]);
  assert.deepEqual(view.context.navigated, ["/runs/502"]);
});

test("class matching groups same names, moves a source, validates and submits only checked outputs", async t => {
  const inputs = trainingInputs("bbox", [
    { id: 91, name: "A", image_count: 10 }, { id: 92, name: "B", image_count: 10 },
  ]);
  inputs.projects = [["person", "ball", "player"], ["0", "ball"]].map((names, i) => ({
    id: 31 + i, name: i === 0 ? "Person (Custom)" : "AI_HUB", label_type: "bbox",
    classes: names.map((name, class_id) => ({ name, class_id, image_count: 10, annotation_count: 10 })),
  }));
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91, extraDatasetIds: [92] }, {
    getTrainingInputs: inputs,
    getTrainingRecommendation: (_, { classMap, imgsz }) => {
      assert.equal(imgsz, 640);
      const narrowed = classMap.length === 1;
      return {
        epochs: narrowed ? 120 : 200, batch: -1, imgsz: narrowed ? 640 : 1280, cache: narrowed ? "none" : "ram",
        optimizer: "auto", lr0: 0.01, warmup_epochs: 3, patience: 40, mosaic: 1, mixup: 0, scale: 0.5,
        amp: true, compile: false, train_images: 14, small_object_ratio: 0.1, effective_max_imgsz: narrowed ? 640 : 1280,
        reasons: narrowed ? ["선택한 클래스를 기준으로 계산했습니다."] : [],
      };
    },
  });
  const event = { preventDefault() {}, currentTarget: { isConnected: true } };
  const requests = () => view.context.calls.filter(([name]) => name === "startTraining");
  const toggle = name => view.find(node => node.props["aria-label"] === `${name} 학습`).props.onChange();
  const menu = label => view.find(node => node.props.ariaLabel === `${label} 결과 클래스`);
  const rename = value => view.find(node => node.props["aria-label"] === "3번째 행 결과 클래스 이름")
    .props.onChange({ target: { value } });
  const confirm = () => view.button("클래스 적용");
  const submit = () => view.find(node => node.type === "form" && !node.props.noValidate).props.onSubmit(event);
  assert.ok(view.button("클래스 맞추기"));
  assert.equal(view.button("클래스 수정"), undefined);
  assert.equal(view.button("학습 시작"), undefined);
  const source = () => view.find(node => node.props["aria-label"] === "AI_HUB · ball 학습에 포함");
  source().props.onChange();
  assert.equal(source().props.checked, false);
  assert.equal(await submitTraining(view), undefined);
  assert.match(view.text(), /AI_HUB · ball #1 \(제외\)/);
  assert.equal(view.find(node => node.props["aria-label"] === "ball 학습").props.checked, false);
  toggle("ball");
  assert.equal(view.find(node => node.props["aria-label"] === "ball 학습").props.checked, true);
  assert.equal(requests().length, 0);
  assert.match(view.text(), /클래스 맞추기.*선택하지 않은 클래스의 라벨.*결과 클래스 4개/);
  assert.match(view.text(), /AI_HUB · 0 #0라벨 10개/);
  assert.equal(menu("Person (Custom) · ball #1").props.value, menu("AI_HUB · ball #1").props.value);
  const destination = menu("Person (Custom) · player #2").props.value;
  menu("AI_HUB · 0 #0").props.onChange(destination);
  assert.equal(menu("AI_HUB · 0 #0").props.value, destination);
  assert.match(view.text(), /결과 클래스 3개/);
  rename("ball");
  assert.equal(confirm().props.disabled, true);
  rename(" 선수 ");
  for (const name of ["person", "ball", " 선수 "]) toggle(name);
  assert.equal(confirm().props.disabled, true);
  submit();
  assert.equal(requests().length, 0);
  toggle(" 선수 ");
  assert.equal(confirm().props.disabled, false);
  submit();
  await view.flush();
  assert.equal(requests().length, 0);
  assert.equal(view.button("추천 계산 중…").props.disabled, true);
  await view.find(node => node.type === "form" && node.props.noValidate).props.onSubmit(event);
  assert.equal(requests().length, 0);
  await settleRecommendation(view);
  assert.match(view.text(), /선택한 클래스 1개.*AutoBatch \(-1\).*캐시 사용 안 함.*선택한 클래스를 기준으로/);
  assert.match(view.text(), /person \(제외\).*player → 선수/);
  assert.equal(view.find(node => node.props?.id === "imgsz").props.value, "640");
  assert.equal(view.find(node => node.props?.id === "epochs").props.value, "120");
  view.button("클래스 수정").props.onClick();
  await view.flush();
  assert.equal(view.find(node => node.props["aria-label"] === "person 학습").props.checked, false);
  assert.equal(menu("AI_HUB · 0 #0").props.value, destination);
  view.find(node => node.props["aria-label"] === "닫기").props.onClick();
  await view.flush();
  await submitTraining(view);
  assert.equal(requests().length, 1);
  const body = requests()[0][2];
  const recommendation = view.context.calls.filter(([name]) => name === "getTrainingRecommendation").at(-1)[2];
  assert.deepEqual(recommendation.classMap, body.class_map);
  assert.deepEqual(recommendation.catalogVersions, body.catalog_versions);
  assert.deepEqual([body.batch, body.epochs, body.cache, body.imgsz], [-1, 120, "none", 640]);
  assert.deepEqual(requests()[0][2].class_map, [{ name: "선수", sources: [
    { project_id: 31, class_id: 2 }, { project_id: 32, class_id: 0 },
  ] }]);
  assert.deepEqual(requests()[0][2].extra_dataset_ids, [92]);
});

test("run list keeps class names and detail gives the full output area to the terminal", async t => {
  const run = { id: 51, run_name: "선수 탐지 1차", dataset_name: "경기장", weights: "yolo26s.pt", state: "failed", class_names: ["선수"], epochs: 1, epoch: 0 };
  const list = await harness(t, "RunsPage", "owner", {}, { getRuns: { items: [run], total: 1, other_total: 0 } });
  assert.match(list.text(), /선수 탐지 1차.*run 51.*경기장/);
  assert.match(list.text(), /결과 클래스 · 선수/);
  const detail = await harness(t, "RunDetailPage", "owner", { runId: 51 }, {
    getRunStatus: { ...run, class_map: [{ name: "선수", sources: [
      { project_name: "A", class_name: "player" }, { project_name: "B", class_name: "0" },
    ] }] },
    getRunMetrics: [], getRunLog: "",
  });
  assert.match(detail.text(), /run 51.*선수 탐지 1차.*경기장/);
  assert.equal(textOf(detail.find(node => node.type === "h1")), "선수 탐지 1차");
  assert.doesNotMatch(detail.text(), /결과 클래스|원본 클래스|마지막 200줄/);
  assert.match(detail.text(), /학습 터미널/);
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
    train_images: 7, small_object_ratio: 0, effective_max_imgsz: 640, reasons: [], cache: "none",
  });
  await view.flush();
  assert.equal(batch().props.value, "8");
  // 직접 고친 값이 있을 때만 단추가 살아 있다
  assert.equal(Boolean(view.button("추천값 적용").props.disabled), false);
  view.button("추천값 적용").props.onClick();
  await view.flush();
  assert.equal(batch().props.value, "32");
  // 적용하고 나면 더 누를 것이 없다 — 단추가 상태를 말하고 꺼진다
  assert.equal(view.button("추천값 적용"), undefined);
  assert.equal(view.button("추천값 적용됨").props.disabled, true);
  batch().props.onChange({ target: { value: "4" } });
  assert.equal(Boolean(view.button("추천값 적용").props.disabled), false);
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

test("switching goals starts from the requested size, ignores late results, and reapplies the new cache", async t => {
  let resolveFast;
  const fast = new Promise(resolve => { resolveFast = resolve; });
  const recipe = (goal, imgsz, cache) => ({
    goal, epochs: 100, imgsz, cache, batch: -1, optimizer: "auto", lr0: 0.01, warmup_epochs: 3, patience: 20,
    mosaic: 0.5, mixup: 0, scale: 0.3, amp: true, compile: false, train_images: 7,
    small_object_ratio: 0.6, effective_max_imgsz: imgsz, reasons: [`목표 ${goal}`],
    effective_optimizer: null, effective_lr0: null,
  });
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
    getTrainingRecommendation: (_, { goal, imgsz }) => goal === "fast" ? fast
      : goal === "balanced" ? recipe(goal, 960, "ram") : recipe(goal, imgsz, "none"),
  });
  const field = id => view.find(node => node.props?.id === id).props;
  const request = () => view.context.calls.filter(([name]) => name === "getTrainingRecommendation").at(-1)[2];
  assert.equal(view.button("균형 학습").props["aria-pressed"], true);
  assert.equal(field("imgsz").value, "960");
  view.button("빠른 학습").props.onClick();
  await settleRecommendation(view);
  assert.deepEqual([request().goal, request().imgsz], ["fast", 640]);
  view.button("정확도 우선").props.onClick();
  await settleRecommendation(view);
  resolveFast(recipe("fast", 768, "ram"));
  await view.flush();
  assert.deepEqual([request().goal, field("imgsz").value, field("cache").value], ["accuracy", "640", "none"]);
  assert.doesNotMatch(view.text(), /목표 fast|추정값은/);
  field("cache").onChange("disk");
  field("imgsz").onChange({ target: { value: "800" } });
  await settleRecommendation(view);
  assert.equal(request().imgsz, 800);
  assert.equal(field("cache").value, "disk");
  view.button("추천값 적용").props.onClick();
  await view.flush();
  assert.equal(field("cache").value, "none");
  view.button("2-way · train/valid").props.onClick();
  field("seed").onChange({ target: { value: "" } });
  await settleRecommendation(view);
  const [, , body] = await submitTraining(view);
  assert.deepEqual([request().seed, request().testRatio, request().trainRatio], [undefined, undefined, 0.8]);
  assert.deepEqual(body.ratios, { train: 0.8, valid: 0.2 });
  assert.equal("seed" in body, false);
  assert.equal("goal" in body, false);
  assert.equal(body.cache, "none");
});

test("the recommendation names the past run, lists its reasons and estimates the auto learning rate", async t => {
  const reasons = ["지난 학습 #55(mAP50-95 0.850, imgsz 960)의 설정에서 시작했습니다.", "지난 학습의 최고점이 170 epoch이라 epochs를 210으로 맞췄습니다."];
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
    getTrainingRecommendation: {
      epochs: 210, imgsz: 960, batch: 14, optimizer: "auto", lr0: 0.01, warmup_epochs: 3,
      patience: 50, mosaic: 1, mixup: 0, scale: 0.5, amp: true, compile: true,
      total_images: 10, labeled_images: 10, unlabeled_images: 0, train_images: 7, cache: "ram",
      small_object_ratio: 0.59, effective_max_imgsz: 960, reasons,
      object_px_p10: 32.6, based_on_run_id: 55, effective_optimizer: "AdamW", effective_lr0: 0.001667,
    },
  });
  await view.flush();
  const status = view.find(node => node.props?.className === "training-recommendation");
  assert.match(textOf(status), /^지난 학습 #55 기준 추천 적용됨/);
  assert.deepEqual(view.find(node => node.props?.className === "training-recommendation-reasons").props.children.flat().filter(Boolean).map(textOf), reasons);
  assert.equal(view.find(node => node.props?.id === "epochs").props.value, "210");
  const hint = () => view.find(node => node.props?.className === "hint" && /입력한 lr0를 무시/.test(textOf(node)));
  assert.match(textOf(hint()), /추천 설정 기준 추정값은 AdamW · 0\.001667/);
  // optimizer 를 직접 고르면 lr0 가 그대로 쓰이므로 안내가 사라진다
  view.find(node => node.props?.id === "optimizer").props.onChange("SGD");
  assert.equal(hint(), undefined);
});


// 2026-12-21 사용자: 모델도 추천해야 한다 — 추천 모델로 바꾸고, 그 모델 기준의 imgsz · batch 를 다시 받는다.
test("the recommended model is selected automatically and its own imgsz and batch follow; a manual choice is kept", async t => {
  const recipe = weights => ({
    epochs: 250, imgsz: weights === "yolo26m.pt" ? 640 : 960, batch: weights === "yolo26m.pt" ? 16 : 14,
    optimizer: "auto", lr0: 0.01, warmup_epochs: 3, patience: 50, mosaic: 1, mixup: 0, scale: 0.5, amp: true, compile: true,
    total_images: 10, labeled_images: 10, unlabeled_images: 0, train_images: 7, small_object_ratio: 0,
    effective_max_imgsz: 640, reasons: [], object_px_p10: 40, based_on_run_id: null, cache: "ram",
    effective_optimizer: "AdamW", effective_lr0: 0.001667,
    recommended_weights: "yolo26m.pt", recommended_weights_reason: "train 이미지 2,000장 기준 모델 크기는 m입니다.",
  });
  const view = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
    getModels: [{ name: "yolo26s.pt", type: "preset", size_mb: 20 }, { name: "yolo26m.pt", type: "preset", size_mb: 40 }],
    getTrainingRecommendation: (_, options) => recipe(options.weights),
  });
  // 모델이 바뀐 뒤의 추천 요청은 0.3초 뒤에 나간다
  const settle = () => settleRecommendation(view);
  await settle();
  const model = () => view.find(node => node.props?.id === "preset");
  const value = id => view.find(node => node.props?.id === id).props.value;
  const asked = () => view.context.calls.filter(([name]) => name === "getTrainingRecommendation").map(call => call[2].weights);

  // 기본 s 로 물어본 뒤 추천 모델 m 으로 바뀌고, m 의 imgsz · batch 가 들어온다
  assert.deepEqual(asked(), ["yolo26s.pt", "yolo26m.pt"]);
  assert.equal(model().props.value, "yolo26m.pt");
  assert.deepEqual([value("imgsz"), value("batch")], ["640", "16"]);
  assert.match(textOf(view.find(node => node.props?.className === "training-recommendation-reasons")), /^추천 모델 yolo26m — train 이미지 2,000장 기준/);
  assert.equal(view.button("추천값 적용됨").props.disabled, true);

  // 직접 고른 모델은 그대로 두고 그 모델의 설정을 받는다 — 단추로 추천 모델에 돌아갈 수 있다
  model().props.onChange("yolo26s.pt");
  await settle();
  assert.equal(model().props.value, "yolo26s.pt");
  assert.deepEqual([value("imgsz"), value("batch")], ["960", "14"]);
  view.button("추천값 적용").props.onClick();
  await settle();
  assert.equal(model().props.value, "yolo26m.pt");
  assert.deepEqual([value("imgsz"), value("batch")], ["640", "16"]);
});
