import assert from "node:assert/strict";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

const first = { ...dataset, id: 1, name: "산책로 A", is_merged: false };
const second = { ...first, id: 2, name: "출입구 B" };
const getProjects = { items: [{ ...project, label_type: "bbox", datasets: [first, second] }] };
const job = {
  id: 101, dataset_id: 1, dataset_name: first.name, project_id: project.id, model: "yolo26x.onnx",
  model_classes: [{ class_id: 0, name: "person" }, { class_id: 2, name: "car" }],
  threshold: .5, status: "ready", processed: 10, reviewed: 3, total: 10,
  cursor: 7, updated_at: "2026-12-18T12:00:00Z", version: 6,
};
const queued = { ...job, id: 102, dataset_id: 2, dataset_name: second.name, status: "queued", reviewed: 0, processed: 0, cursor: 0 };
const link = (view, name) => view.find(node => node.type === "a" && textOf(node).trim() === name)?.props.href;
const click = (view, label) => view.find(node => node.props["aria-label"] === label).props.onClick();
const calls = (view, api) => view.context.calls.filter(([name]) => name === api);
const submit = view => view.find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
const input = view => view.find(node => node.type === "textarea" && node.props.id === "al-class-names").props;
const type = (view, value) => input(view).onChange({ currentTarget: { value }, nativeEvent: {} });
function addNames(view) {
  const button = view.button("입력").props;
  assert.equal(button.type, "button");
  assert.equal(button.disabled, false);
  button.onClick();
}
function press(view, key, isComposing = false) {
  let prevented = false;
  input(view).onKeyDown({ key, nativeEvent: { isComposing }, preventDefault() { prevented = true; } });
  return prevented;
}

// 2026-12-21: 오토 라벨링 · AI 학습은 선택 바에 있다 — 고른 데이터셋이 없으면 바가 없다.
test("project entry appears with a dataset selection and goes away again when cleared", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects });
  const bar = () => view.find(node => node.props.className === "selection-bar");
  assert.equal(bar(), undefined);
  assert.equal(view.button("오토 라벨링"), undefined);
  assert.equal(link(view, "오토 라벨링"), undefined);
  click(view, "도로 프로젝트 펼치기");
  click(view, "출입구 B 선택");
  assert.equal(link(view, "오토 라벨링"), "/auto-labeling/new?dataset_ids=2");
  click(view, "산책로 A 선택");
  assert.equal(link(view, "오토 라벨링"), "/auto-labeling/new?dataset_ids=2,1");
  assert.equal(link(view, "AI 학습"), "/datasets/2/train?with=1");
  assert.match(textOf(bar().props.children[1]), /선택 해제.*오토 라벨링.*AI 학습.*삭제\s*$/);
  click(view, "출입구 B 선택");
  click(view, "산책로 A 선택");
  assert.equal(bar(), undefined);
  assert.equal(link(view, "오토 라벨링"), undefined);
  assert.equal(calls(view, "startAutoLabels").length, 0);
});

test("temporary rows for merged and source datasets link to review or queue and have no checkbox", async t => {
  const merged = { ...first, is_merged: true, source_datasets: [second] };
  const view = await harness(t, "ProjectsPage", "editor", {}, {
    getProjects: { items: [{ ...project, label_type: "bbox", datasets: [merged] }] },
    listAutoLabels: { items: [job, queued] },
  });
  click(view, "도로 프로젝트 펼치기");
  click(view, "산책로 A 원본 데이터셋 펼치기");
  // 고른 것이 없으면 실행 단추 대신 화면 머리에 진행 중인 오토 라벨링 수가 링크로 보인다
  assert.equal(view.button("오토 라벨링"), undefined);
  assert.equal(link(view, "진행 중인 오토 라벨링 2개"), "/auto-labeling");
  const resume = name => view.find(node => node.type === "a" && textOf(node).startsWith(name + " (오토 라벨링)"));
  assert.equal(resume(first.name).props.href, "/auto-labeling/101");
  assert.equal(resume(second.name).props.href, "/auto-labeling");
  assert.equal(view.find(node => node.props["aria-label"] === "산책로 A (오토 라벨링) 선택"), undefined);
  click(view, "출입구 B 선택");
  assert.equal(view.button("오토 라벨링").props.disabled, true);
  assert.equal(link(view, "AI 학습"), "/datasets/2/train");
});

test("polygon projects retain training and block auto labeling", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: { items: [{ ...project, label_type: "polygon", datasets: [first] }] },
  });
  click(view, "도로 프로젝트 펼치기");
  click(view, "산책로 A 선택");
  assert.equal(view.button("오토 라벨링").props.disabled, true);
  assert.equal(link(view, "AI 학습"), "/datasets/1/train");
});

test("missing role does not request or render job data", async t => {
  const view = await harness(t, "ProjectsPage", null);
  assert.equal(link(view, "오토 라벨링"), undefined);
  assert.equal(calls(view, "listAutoLabels").length, 0);
  const direct = await harness(t, "AutoLabelPage", null, { datasetIds: "1" });
  assert.match(direct.text(), /권한/);
  assert.equal(direct.context.calls.length, 0);
});

test("setup requires confirmation of each draft and launches only the new jobs in selection order", async t => {
  const props = { datasetIds: "2,1" };
  const view = await harness(t, "AutoLabelPage", "editor", props, {
    getProjects, startAutoLabels: { ids: [102, 101] },
    listAutoLabels: { items: [{ ...queued, id: 103 }, { ...queued, id: 101 }, queued] },
    runAutoLabels: () => {},
  });
  assert.equal(link(view, "검수 목록"), undefined);
  assert.equal(link(view, "프로젝트로 돌아가기"), "/projects");
  assert.match(view.text(), /2개 · 20장.*출입구 B \(오토 라벨링\).*산책로 A \(오토 라벨링\)/);
  assert.equal(calls(view, "startAutoLabels").length, 0);
  assert.equal(calls(view, "getAutoLabelOptions").length, 0);
  assert.equal(view.find(node => ["checkbox", "search"].includes(node.props.type)), undefined);
  assert.doesNotMatch(view.text(), /YOLO|전체 선택|80개|person/i);
  assert.equal(input(view).placeholder, "예) 사람, 트럭, 지게차");
  assert.equal(view.button("입력").props.disabled, true);
  const pasted = " 사람, 트럭, 지게차, ,사람\n traffic  light, TRAFFIC LIGHT".normalize("NFD");
  type(view, pasted);
  assert.equal(input(view).value, pasted);
  assert.equal(view.button("지게차"), undefined);
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  await submit(view);
  assert.equal(calls(view, "startAutoLabels").length, 0);
  addNames(view);
  assert.equal(input(view).value, "");
  assert.ok(view.button("지게차"));
  assert.ok(view.button("traffic light"));
  assert.equal(view.button("오토 라벨링 시작").props.disabled, false);
  type(view, " bicycle ");
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  await submit(view);
  assert.equal(calls(view, "startAutoLabels").length, 0);
  addNames(view);
  assert.ok(view.button("bicycle"));
  assert.equal(calls(view, "startAutoLabels").length, 0);
  view.find(node => node.props.id === "al-threshold").props.onChange({ currentTarget: { value: "0.75" } });
  await submit(view);
  assert.deepEqual(calls(view, "startAutoLabels")[0][1], {
    dataset_ids: [2, 1], class_names: ["사람", "트럭", "지게차", "traffic light", "bicycle"], threshold: .75,
  });
  assert.equal(view.context.navigated[0], "/auto-labeling?run=102,101");
  delete props.datasetIds;
  window.location.search = "?run=102,101";
  await view.flush();
  assert.equal(calls(view, "runAutoLabels").length, 1);
  assert.deepEqual(calls(view, "runAutoLabels")[0][1], [102, 101]);
  assert.equal(view.context.navigated[1], "/auto-labeling");
});

test("tags support Korean composition, keyboard edits and removal without submitting", async t => {
  const view = await harness(t, "AutoLabelPage", "owner", { datasetIds: "1" }, { getProjects });
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  type(view, "사람");
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  assert.equal(press(view, "Enter", true), false);
  assert.equal(input(view).value, "사람");
  assert.equal(press(view, "Enter"), true);
  assert.equal(input(view).value, "");
  assert.equal(view.button("오토 라벨링 시작").props.disabled, false);
  type(view, "truk");
  assert.equal(press(view, ","), false);
  type(view, "truk,");
  assert.equal(view.button("truk"), undefined);
  addNames(view);
  assert.ok(view.button("truk"));
  assert.equal(press(view, "Backspace"), true);
  assert.equal(input(view).value, "truk");
  assert.equal(view.button("truk"), undefined);
  type(view, "truck");
  press(view, "Enter");
  click(view, "사람 삭제");
  click(view, "truck 삭제");
  type(view, " , \n ");
  assert.equal(view.button("입력").props.disabled, true);
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  await submit(view);
  assert.equal(calls(view, "startAutoLabels").length, 0);
});

test("invalid input stays editable and does not submit a partial list", async t => {
  const view = await harness(t, "AutoLabelPage", "owner", { datasetIds: "1" }, { getProjects });
  const names = Array.from({ length: 101 }, (_, i) => "object " + i);
  for (const value of [names.join(","), "person," + "가".repeat(65)]) {
    type(view, value);
    assert.equal(input(view).value, value);
    assert.equal(input(view)["aria-invalid"], true);
    assert.equal(view.button("입력").props.disabled, true);
    press(view, "Enter");
    assert.equal(input(view).value, value);
    assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
    await submit(view);
  }
  assert.equal(calls(view, "startAutoLabels").length, 0);
  type(view, names.slice(0, 100).join(","));
  assert.equal(input(view)["aria-invalid"], false);
  addNames(view);
  assert.equal(view.button("오토 라벨링 시작").props.disabled, false);
});

test("a server validation error leaves the names available for correction", async t => {
  const view = await harness(t, "AutoLabelPage", "owner", { datasetIds: "1" }, {
    getProjects, startAutoLabels: () => { throw new Error("truk 이름을 확인해 주세요."); },
  });
  type(view, "person, truk");
  addNames(view);
  await submit(view);
  assert.equal(link(view, "검수 목록 보기"), undefined);
  assert.match(view.text(), /truk 이름을 확인/);
  assert.ok(view.button("person"));
  click(view, "truk 삭제");
  assert.equal(view.find(node => node.props.role === "alert"), undefined);
  assert.equal(view.context.navigated.length, 0);
});

test("invalid and inaccessible setup selections cannot start jobs", async t => {
  for (const datasetIds of ["", "1,1", "1,missing", "3", Array.from({ length: 201 }, (_, i) => i + 1).join(",")]) {
    const view = await harness(t, "AutoLabelPage", "editor", { datasetIds }, { getProjects });
    assert.ok(view.find(node => node.props.role === "alert"));
    assert.equal(view.button("오토 라벨링 시작"), undefined);
    assert.equal(calls(view, "startAutoLabels").length, 0);
  }
});

test("WebGPU support is required before creating a temporary job", async t => {
  const view = await harness(t, "AutoLabelPage", "editor", { datasetIds: "1" }, {
    getProjects, webgpuSupportError: "WebGPU 지원이 필요합니다.",
  });
  type(view, "person");
  addNames(view);
  assert.match(view.text(), /WebGPU 지원이 필요/);
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  await submit(view);
  assert.equal(calls(view, "startAutoLabels").length, 0);
});

test("list resumes the saved position rather than inferring it from reviewed count, and confirms versioned discard", async t => {
  const view = await harness(t, "AutoLabelPage", "owner", {}, { listAutoLabels: { items: [job] }, discardAutoLabel: () => {} });
  assert.match(view.text(), /3 \/ 10장30%.*8번부터/);
  assert.match(view.text(), /person, car · 신뢰도/);
  assert.doesNotMatch(view.text(), /YOLO/i);
  assert.equal(link(view, "이어서 검수"), "/auto-labeling/101");
  assert.equal(link(view, "산책로 A (오토 라벨링)"), "/auto-labeling/101");
  window.confirm = () => false;
  click(view, "산책로 A (오토 라벨링) 삭제");
  assert.equal(calls(view, "discardAutoLabel").length, 0);
  window.confirm = () => true;
  click(view, "산책로 A (오토 라벨링) 삭제");
  await view.flush();
  assert.deepEqual(calls(view, "discardAutoLabel"), [["discardAutoLabel", job.id, job.version]]);
});

test("only the owner is offered discard while members can still resume a review", async t => {
  const view = await harness(t, "AutoLabelPage", "editor", {}, { listAutoLabels: { items: [job] } });
  assert.equal(link(view, "이어서 검수"), "/auto-labeling/101");
  assert.equal(view.find(node => node.props["aria-label"]?.endsWith("삭제")), undefined);
});

test("untrusted run query does not launch inference, explicit resume supports pause and retry after failure", async t => {
  let runs = 0;
  const view = await harness(t, "AutoLabelPage", "owner", {}, {
    listAutoLabels: () => { window.location.search = "?run=102"; return { items: [queued] }; },
    runAutoLabels: (_, signal, update) => {
      if (!runs++) throw new Error("WebGPU 실행 실패");
      update(queued.id, 5, 10);
      return new Promise(resolve => signal.addEventListener("abort", resolve));
    },
  });
  assert.equal(calls(view, "runAutoLabels").length, 0);
  view.button("추론 계속").props.onClick();
  await view.flush();
  assert.match(view.text(), /WebGPU 실행 실패/);
  view.button("추론 계속").props.onClick();
  await view.flush();
  assert.match(view.text(), /추론 중.*5 \/ 10장50%/);
  const signal = calls(view, "runAutoLabels")[1][2];
  assert.equal(signal.aborted, false);
  window.confirm = () => false;
  assert.equal(window.dispatchEvent(new Event("annodock:before-navigate", { cancelable: true })), false);
  view.button("추론 일시 중지").props.onClick();
  await view.flush();
  assert.equal(signal.aborted, true);
  assert.ok(view.button("추론 계속"));
});

test("completion link opens the actual result project with both datasets", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: () => {
      window.location.search = "?auto_label_pass=10&auto_label_fail=11";
      return { items: [{ ...project, label_type: "bbox", datasets: [
        { ...first, id: 10, name: "산책로 A_pass" }, { ...second, id: 11, name: "산책로 A_fail" },
      ] }] };
    },
  });
  assert.ok(view.find(node => node.props["aria-label"] === "도로 프로젝트 접기"));
  assert.match(view.text(), /생성됨산책로 A_pass · 산책로 A_fail/);
  assert.deepEqual(view.context.navigated, ["/projects"]);
});

test("training mode uses my AI training history even when the server has no dedicated weight list", async t => {
  const run = { id: 5, created_by: 1, run_name: "배송", dataset_name: "창고", weights: "yolo26s.pt",
    state: "done", artifacts_deleted_at: null, finished_at: "2026-12-23T00:00:00Z", class_names: ["상자", "지게차"] };
  const others = [
    { ...run, id: 7, run_name: "다른 계정", created_by: 9 },
    { ...run, id: 8, run_name: "삭제됨", artifacts_deleted_at: "2026-12-20" },
    { ...run, id: 9, run_name: "실패함", state: "failed" },
    { ...run, id: 10, run_name: "폴리곤", weights: "yolo26s-seg.pt" },
    { ...run, id: 11, run_name: "파일 없음", checkpoints: [] },
  ];
  const view = await harness(t, "AutoLabelPage", "editor", { datasetIds: "2,1" }, {
    getProjects, getRuns: (group, offset) => ({
      items: offset === 0 ? others : [run], total: others.length + 1,
    }), startRunAutoLabels: { ids: [102, 101] },
  });
  type(view, "보류");
  assert.equal(calls(view, "getRuns").length, 0);
  view.button("학습 가중치").props.onClick();
  await view.flush();
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  assert.deepEqual(calls(view, "getRuns").map(([, group, offset]) => [group, offset]), [["ended", 0], ["ended", 5]]);
  assert.match(view.text(), /내 AI 학습 내역.*배송/);
  assert.doesNotMatch(view.text(), /준비 중|다른 계정|삭제됨|실패함|폴리곤|파일 없음/);
  view.find(node => node.props.id === "al-run").props.onChange({ currentTarget: { value: "5" } });
  assert.equal(view.button("best.pt").props["aria-pressed"], true);
  assert.doesNotMatch(view.text(), /창고|2026|검증 성능이 가장 좋았던/);
  view.button("last.pt").props.onClick();
  assert.doesNotMatch(view.text(), /마지막 학습 시점의 가중치/);
  assert.match(view.text(), /상자, 지게차/);
  await submit(view);
  assert.deepEqual(calls(view, "startRunAutoLabels")[0][1],
    { dataset_ids: [2, 1], threshold: .5, run_id: 5, checkpoint: "last.pt" });
  assert.equal(calls(view, "startAutoLabels").length, 0);
  assert.deepEqual(view.context.navigated, ["/auto-labeling?run=102,101"]);
});

test("personal history does not require a creator field and honors remaining checkpoints", async t => {
  const view = await harness(t, "AutoLabelPage", "owner", { datasetIds: "1" }, {
    getProjects, getRuns: { items: [
      { id: 1, state: "done", dataset_name: "개인 학습", weights: "yolo26n.pt", class_names: null, artifacts_deleted_at: null },
      { id: 2, state: "done", dataset_name: "최근 학습", weights: "yolo26s.pt", checkpoints: ["last.pt"],
        class_names: ["버스"], artifacts_deleted_at: null },
    ], total: 2 }, startRunAutoLabels: { ids: [101] },
  });
  view.context.workspace.active.kind = "personal";
  view.button("학습 가중치").props.onClick();
  await view.flush();
  assert.match(view.text(), /개인 학습/);
  view.find(node => node.props.id === "al-run").props.onChange({ currentTarget: { value: "2" } });
  assert.equal(view.button("best.pt"), undefined);
  assert.equal(view.button("last.pt").props["aria-pressed"], true);
  await submit(view);
  assert.deepEqual(calls(view, "startRunAutoLabels")[0][1],
    { dataset_ids: [1], threshold: .5, run_id: 2, checkpoint: "last.pt" });
});

test("only valid PT and ONNX uploads can start, even after switching modes", async t => {
  const view = await harness(t, "AutoLabelPage", "owner", { datasetIds: "1" }, {
    getProjects, getRuns: { items: [] }, uploadAutoLabels: { ids: [101] },
  });
  view.button("학습 가중치").props.onClick();
  await view.flush();
  assert.match(view.text(), /가중치가 없습니다/);
  view.button("파일 업로드").props.onClick();
  const choose = file => view.find(node => node.props.type === "file").props.onChange({ currentTarget: { files: [file] } });
  for (const file of [{ name: "a.txt", size: 1 }, { name: "a.pt", size: 0 }, { name: "a.onnx", size: 257 * 1024 ** 2 }]) {
    choose(file);
    assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
    await submit(view);
  }
  assert.equal(calls(view, "uploadAutoLabels").length, 0);
  choose({ name: "model.PT", size: 123 });
  assert.equal(view.button("오토 라벨링 시작").props.disabled, false);
  view.button("객체명 입력").props.onClick();
  assert.equal(view.button("오토 라벨링 시작").props.disabled, true);
  view.button("파일 업로드").props.onClick();
  const model = { name: "model.onnx", size: 1024 };
  choose(model);
  await submit(view);
  assert.equal(calls(view, "uploadAutoLabels")[0][2], model);
  assert.deepEqual(view.context.navigated, ["/auto-labeling?run=101"]);
});
