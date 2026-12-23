import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { ApiError, harness, project, textOf } from "./helpers/page-harness.mjs";

const uploadPage = await readFile(
  new URL("../src/pages/UploadPage.tsx", import.meta.url),
  "utf8",
);

const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("a finished upload leaves one 업로드 완료 button that returns to the projects", () => {
  assert.match(uploadPage, /setDone\(true\);/);
  assert.match(uploadPage, /<button className="btn btn-primary"[^>]*?onClick=\{\(\) => void finishUpload\(\)\}>.*업로드 완료.*<\/button>/);
  // 아래 결과 칸의 프로젝트 · 라벨링 버튼은 없다
  assert.doesNotMatch(uploadPage, /upload-result-actions|>라벨링<|>프로젝트<\/a>|\/viewer/);
  assert.doesNotMatch(appCss, /upload-result-actions/);
  assert.doesNotMatch(uploadPage, /upload-complete-dialog/);
  assert.doesNotMatch(uploadPage, /completeProjectLinkRef/);
  assert.doesNotMatch(uploadPage, /dialog-backdrop/);
  assert.doesNotMatch(uploadPage, /어떤 페이지로 이동하시겠습니까\?/);
});

test("the drop zone shows live collection and upload progress", () => {
  assert.match(uploadPage, /collectDroppedSources\(event\.dataTransfer, setCollectionProgress\)/);
  assert.match(uploadPage, /collectionProgress\.treePercentage/);
  assert.match(uploadPage, /collectionProgress\.filePercentage/);
  assert.match(uploadPage, />폴더 트리 검색<\/span>/);
  assert.match(uploadPage, />실제 파일 읽기<\/span>/);
  assert.match(uploadPage, /className="drop-live-progress"/);
  assert.match(uploadPage, /role="progressbar"/);
  assert.match(uploadPage, /aria-valuenow=\{collectionProgress\.treePercentage\}/);
  assert.match(uploadPage, /aria-valuenow=\{collectionProgress\.filePercentage\}/);
  assert.ok(uploadPage.includes(
    'style={{ width: `${collectionProgress.treePercentage}%` }}',
  ));
  assert.ok(uploadPage.includes(
    'style={{ width: `${collectionProgress.filePercentage}%` }}',
  ));
  // v3 05: 올릴 곳이 정해진 전송은 먼저 전송 판, 그다음 모으기 · 처리 진행
  assert.match(uploadPage, /\{transferring \? \([\s\S]*?\) : collecting \? \(/);
  assert.match(uploadPage, /\) : busy \|\| done \? \(/);
  assert.match(appCss, /\.drop-live-progress \.bar/);
  assert.doesNotMatch(appCss, /\.drop-live-progress \.bar\.is-indeterminate > i/);
  assert.doesNotMatch(uploadPage, />확인 중<\/strong>/);
});

test("an active upload blocks internal navigation and a failed target creation leaves freely", async t => {
  let rejectCreate;
  const view = await harness(t, "UploadPage", "editor", {}, {
    createDatasetForUpload: () => new Promise((_, reject) => { rejectCreate = reject; }),
    invalidateStorageQuotaCache: () => {},
  });
  const alerts = [];
  window.alert = message => alerts.push(message);
  const canLeave = () => window.dispatchEvent(new Event("annodock:before-navigate", {cancelable: true}));
  assert.equal(canLeave(), true);
  const input = view.find(node => node.type === "input" && node.props.type === "file");
  input.props.onChange({target: {files: [new File(["x"], "sample.jpg")]}});
  await view.flush();
  // 고르면 버튼을 더 누르지 않아도 올라가기 시작한다
  assert.equal(view.context.calls.filter(([name]) => name === "createDatasetForUpload").length, 1);
  assert.ok(view.button("처리 중…"));
  assert.equal(canLeave(), false);
  assert.match(alerts[0], /업로드가 진행 중/);
  rejectCreate(new TypeError("network unavailable"));
  await view.flush();
  window.confirm = () => assert.fail("no draft exists");
  assert.equal(canLeave(), true);
});

const eventAllowed = (type) => {
  const event = new Event(type, { cancelable: true });
  if (type === "beforeunload") Object.defineProperty(event, "returnValue", { writable: true });
  return window.dispatchEvent(event);
};

const reserved = { datasets: [{ id: 20, name: "합본", status: "pending" }], job_id: 55 };

async function finishedPage(t, { role = "owner", names = ["a.zip", "b.zip"], overrides = {}, choose = "진행 중" } = {}) {
  let nextId = 10;
  const result = id => ({ id, name: String(id), status: "ready", image_count: 1, annotation_count: 2, class_count: 1 });
  const view = await harness(t, "UploadPage", role, {}, {
    createDatasetForUpload: () => result(++nextId),
    withUploadBatchRestart: (_id, run) => run(),
    beginUploadBatch: id => ({ knownJobId: id }),
    pollUploadJob: id => ({ state: "done", datasets: [result(id)] }),
    getAllIssues: () => [],
    clearUploadDatasetTarget: () => {},
    invalidateStorageQuotaCache: () => {}, rememberUploadDatasetTarget: () => {},
    commitUploadDatasets: () => reserved, waitForUploadMerge: () => {},
    discardUploadDatasets: () => {},
    ...overrides,
  });
  view.find(n => n.type === "input" && n.props.type === "file").props.onChange({
    target: { files: names.map(name => new File([name], name)) },
  });
  await view.flush();
  // 묶음이 하나면 이름이 저절로 채워져 바로 올라간다
  if (names.length > 1) {
    view.find(n => n.props.id === "dataset-name").props.onChange({ target: { value: "합본" } });
    view.button("업로드 시작").props.onClick();
    await view.flush();
  }
  assert.ok(view.button("업로드 완료"));
  if (choose && view.button(choose)) view.button(choose).props.onClick();
  return view;
}

const finishingCalls = view => view.context.calls.filter(([name]) =>
  ["commitUploadDatasets", "waitForUploadMerge", "discardUploadDatasets"].includes(name));

test("reselecting files replaces a discarded saved target and resumes a surviving target", async t => {
  const saved = [41, 42];
  const view = await finishedPage(t, { overrides: {
    resumeUploadDatasetTarget: () => saved.shift(),
    beginUploadBatch: id => {
      if (id === 41) throw new ApiError(404, "missing dataset");
      return { knownJobId: id };
    },
  } });
  assert.deepEqual(view.context.calls.filter(([name]) => name === "beginUploadBatch").map(([, id]) => id), [41, 11, 42]);
  assert.equal(view.context.calls.filter(([name]) => name === "createDatasetForUpload").length, 1);
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(finishingCalls(view)[0], ["commitUploadDatasets", [11, 42], 71, "합본", false]);
});

for (const role of ["owner", "editor"]) {
  test(`${role}: several bundles are committed once under the typed name and leave after the merge job`, async t => {
    let finishMerge;
    const view = await finishedPage(t, { role, overrides: {
      waitForUploadMerge: () => new Promise(resolve => { finishMerge = resolve; }),
    } });
    assert.deepEqual(finishingCalls(view), []);
    assert.ok(view.button("진행 중"));
    assert.equal(view.context.calls.some(([n]) => n === "getDataset" || n === "clearUploadDatasetTarget"), false);
    view.button("업로드 완료").props.onClick();
    await view.flush();
    const signal = finishingCalls(view)[1][3];
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.deepEqual(finishingCalls(view), [
      ["commitUploadDatasets", [11, 12], 71, "합본", false], ["waitForUploadMerge", reserved, 71, signal],
    ]);
    // 합치는 동안에는 떠나지 않고, 탭을 닫아도 초안을 지우지 않는다
    assert.deepEqual(view.context.navigated, []);
    assert.match(view.text(), /2개 항목을 데이터셋 하나로 합치는 중/);
    eventAllowed("pagehide");
    assert.equal(finishingCalls(view).length, 2);
    const quotaRefreshes = () => view.context.calls.filter(([name]) => name === "invalidateStorageQuotaCache").length;
    const beforeCommit = quotaRefreshes();
    finishMerge();
    await view.flush();
    assert.equal(quotaRefreshes(), beforeCommit + 1);
    assert.deepEqual(view.context.navigated, ["/projects"]);
    assert.equal(eventAllowed("beforeunload"), true);
    eventAllowed("pagehide");
    assert.equal(finishingCalls(view).length, 2);
  });
}

test("unmount stops the upload poll and a late merge cannot navigate the next screen", async t => {
  let finish;
  const view = await finishedPage(t, { overrides: {
    waitForUploadMerge: () => new Promise(resolve => { finish = resolve; }),
  } });
  view.button("업로드 완료").props.onClick();
  await view.flush();
  const signal = finishingCalls(view)[1][3];
  assert.equal(view.context.calls.find(([name]) => name === "pollUploadJob")[4], signal);
  view.unmount();
  assert.equal(signal.aborted, true);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(view.context.navigated, []);
});

test("one bundle is committed without a name and waits for no merge job", async t => {
  const view = await finishedPage(t, { names: ["a.zip"], overrides: {
    commitUploadDatasets: () => ({ datasets: [{ id: 11 }], job_id: null }),
    waitForUploadMerge: () => assert.fail("a single bundle has no merge job"),
  } });
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(finishingCalls(view), [["commitUploadDatasets", [11], 71, undefined, false]]);
  assert.deepEqual(view.context.navigated, ["/projects"]);
});

test("pagehide preserves drafts during commit and after a failed commit", async t => {
  let rejectCommit;
  const view = await finishedPage(t, { overrides: {
    commitUploadDatasets: () => new Promise((_, reject) => { rejectCommit = reject; }),
  } });
  view.button("업로드 완료").props.onClick();
  eventAllowed("pagehide");
  assert.deepEqual(finishingCalls(view), [["commitUploadDatasets", [11, 12], 71, "합본", false]]);
  assert.equal(view.context.calls.some(([name]) => name === "clearUploadDatasetTarget"), false);
  rejectCommit(Error("commit failed"));
  await view.flush();
  eventAllowed("pagehide");
  assert.deepEqual(finishingCalls(view), [
    ["commitUploadDatasets", [11, 12], 71, "합본", false],
  ]);
});

test("a lost poll waits for the same merge job again, and a failed merge job is reserved again", async t => {
  let rejectCommit, commits = 0, waits = 0;
  const view = await finishedPage(t, { overrides: {
    commitUploadDatasets: () => ++commits === 1 ? new Promise((_, reject) => { rejectCommit = reject; }) : reserved,
    waitForUploadMerge: () => {
      if (++waits === 1) throw new TypeError("network lost");
      if (waits === 2) throw new ApiError(409, "merge failed", { code: "upload_merge_failed" });
    },
  } });
  const click = () => view.button("업로드 완료").props.onClick();
  click();
  assert.equal(view.button("업로드 완료").props.disabled, true);
  assert.equal(view.button("업로드 완료").props["aria-busy"], true);
  window.alert = () => {};
  assert.equal(eventAllowed("annodock:before-navigate"), false);
  rejectCommit(Error("commit failed"));
  await view.flush();
  assert.match(view.text(), /commit failed/);
  assert.deepEqual(view.context.navigated, []);
  click();
  await view.flush();
  assert.match(view.text(), /network lost/);
  assert.equal(view.button("완료").props.disabled, true);
  assert.equal(commits, 2);
  // 작업이 아직 돌 수 있다 — 다시 예약하지 않고 같은 작업을 기다린다
  click();
  await view.flush();
  assert.match(view.text(), /merge failed/);
  assert.equal(view.button("완료").props.disabled, false);
  assert.equal(commits, 2);
  assert.equal(waits, 2);
  // 합치기가 끝나지 않았으므로 아직 초안이다 — 떠나기 전에 확인한다
  assert.equal(eventAllowed("beforeunload"), false);
  assert.deepEqual(view.context.navigated, []);
  click();
  await view.flush();
  assert.equal(commits, 3);
  assert.equal(waits, 3);
  assert.deepEqual(view.context.navigated, ["/projects"]);
});

for (const closeTab of [false, true]) {
  test(`preserve both drafts on ${closeTab ? "pagehide" : "confirmed app navigation"}`, async t => {
    const view = await finishedPage(t);
    assert.equal(eventAllowed("beforeunload"), false);
    window.confirm = msg => { assert.match(msg, /임시 보관/); return false; };
    assert.equal(eventAllowed("annodock:before-navigate"), false);
    assert.deepEqual(finishingCalls(view), []);
    window.confirm = () => true;
    if (!closeTab) assert.equal(eventAllowed("annodock:before-navigate"), true);
    eventAllowed("pagehide");
    eventAllowed("pagehide");
    assert.deepEqual(finishingCalls(view), []);
  });
}

test("a split over the 200 dataset limit shows the error and offers no way to publish the bundles separately", async t => {
  const view = await finishedPage(t, { overrides: {
    commitUploadDatasets: () => {
      throw new ApiError(409, "분할 후 데이터셋이 201개입니다.", {code: "too_many_merge_sources"});
    },
  } });
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(view.context.navigated, []);
  assert.match(view.text(), /분할 후 데이터셋이 201개입니다\./);
  assert.equal(view.button("병합 없이 업로드 완료"), undefined);
  assert.doesNotMatch(uploadPage, /병합 없이|mergeLimitReached/);
  assert.equal(eventAllowed("beforeunload"), false);
});

// 라벨 없이 이미지만 올린 결과
const imageOnly = {
  pollUploadJob: id => ({ state: "done", datasets: [{ id, name: String(id), status: "ready", image_count: 1, annotation_count: 0, class_count: 0 }] }),
};
const classDialog = view => view.find(node => node.type === "EditProjectClassesDialog");

test("an image-only upload puts 클래스 설정 left of 업로드 완료", async t => {
  const view = await finishedPage(t, { overrides: imageOnly });
  assert.equal(view.button("진행 중"), undefined);
  assert.equal(view.button("업로드 완료").props.disabled, false);
  // v3 06 (4차): 같은 줄 맨 왼쪽에 업로드 취소 (지금 동작, 전에는 줄 밖)
  assert.equal(textOf(view.find(node => node.props?.className === "drop-actions")), "업로드 취소클래스 설정업로드 완료");
  assert.equal(classDialog(view), undefined);
});

test("a team member can publish images without editing the project catalog", async t => {
  const view = await finishedPage(t, { role: "editor", overrides: imageOnly });
  assert.equal(view.button("클래스 설정"), undefined);
  assert.equal(view.button("업로드 완료").props.disabled, false);
});

test("a labeled upload by a team member requires an explicit choice before publishing", async t => {
  const view = await finishedPage(t, { role: "editor", choose: null });
  assert.equal(view.button("클래스 설정"), undefined);
  assert.equal(view.button("진행 중").props["aria-pressed"], false);
  assert.equal(view.button("완료").props["aria-pressed"], false);
  assert.equal(view.button("업로드 완료").props.disabled, true);
  view.button("업로드 완료").props.onClick();
  assert.deepEqual(finishingCalls(view), []);
  view.button("완료").props.onClick();
  assert.equal(view.button("완료").props["aria-pressed"], true);
  assert.equal(view.button("업로드 완료").props.disabled, false);
  view.context.workspace.viewCache.projects = [project];
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(finishingCalls(view)[0], ["commitUploadDatasets", [11, 12], 71, "합본", true]);
  assert.equal(view.context.workspace.viewCache.projects, undefined);
});

test("matching background labels allow one confirmation for every split", async t => {
  const view = await finishedPage(t, { names: ["bg.zip"], choose: "완료", overrides: {
    pollUploadJob: id => ({
      state: "done", has_label_source: true,
      datasets: [id, id + 1].map(part => ({ ...readyRow(part), annotation_count: 0 })),
    }),
    commitUploadDatasets: () => ({ datasets: [readyRow(11), readyRow(12)], job_id: null }),
  } });
  assert.match(view.text(), /데이터셋 2개 모두/);
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(finishingCalls(view), [["commitUploadDatasets", [11], 71, undefined, true]]);
});

test("클래스 설정 edits the project as it is after the upload, without publishing the upload", async t => {
  let revision = 0;
  const view = await finishedPage(t, { overrides: {
    ...imageOnly, getProject: () => ({
      ...structuredClone(project), updated_at: `rev-${++revision}`,
      classes: [{ class_id: 0, name: `class-${revision}`, color: "#abcdef" }],
    }),
  } });
  const loaded = revision;
  view.button("클래스 설정").props.onClick();
  await view.flush();
  // 올리는 동안 프로젝트가 바뀐다 — 열 때 다시 받은 updated_at 과 클래스 목록으로 저장해야 서버가 받는다
  assert.equal(classDialog(view).props.project.updated_at, `rev-${loaded + 1}`);
  assert.equal(classDialog(view).props.project.classes[0].name, `class-${loaded + 1}`);
  // 클래스를 정하는 동안에는 공개되지 않는다
  assert.equal(view.button("업로드 완료").props.disabled, true);
  assert.deepEqual(finishingCalls(view), []);
  classDialog(view).props.onSaved();
  await view.flush();
  assert.equal(classDialog(view), undefined);
  assert.equal(view.button("업로드 완료").props.disabled, false);
});

test("업로드 완료 waits while 클래스 설정 is still loading the project", async t => {
  let release;
  const view = await finishedPage(t, { overrides: imageOnly });
  view.context.calls.length = 0;
  const loading = new Promise(resolve => { release = resolve; });
  const original = view.context.call;
  view.context.call = (name, args) => name === "getProject" ? loading : original(name, args);
  view.button("클래스 설정").props.onClick();
  view.render();
  assert.equal(view.button("업로드 완료").props.disabled, true);
  release(structuredClone(project));
  await view.flush();
  assert.ok(classDialog(view));
});

test("클래스 설정 reports a project it could not load instead of opening the dialog", async t => {
  let fail = false;
  const view = await finishedPage(t, { overrides: {
    ...imageOnly, getProject: () => { if (fail) throw Error("프로젝트를 찾을 수 없습니다."); return structuredClone(project); },
  } });
  fail = true;
  view.button("클래스 설정").props.onClick();
  await view.flush();
  assert.equal(classDialog(view), undefined);
  assert.match(view.text(), /프로젝트를 찾을 수 없습니다\./);
  assert.equal(Boolean(view.button("클래스 설정").props.disabled), false);
});

const readyRow = id => ({
  id, name: String(id), status: "ready", image_count: 1, annotation_count: 2, class_count: 1,
});

async function uploadingPage(t, overrides, names = ["one.zip"]) {
  let nextId = 10;
  const view = await harness(t, "UploadPage", "editor", {}, {
    createDatasetForUpload: () => readyRow(++nextId),
    rememberUploadDatasetTarget() {}, clearUploadDatasetTarget() {}, invalidateStorageQuotaCache() {},
    beginUploadBatch: id => ({ knownJobId: id }),
    withUploadBatchRestart: (_id, run) => run(),
    pollUploadJob: id => ({ state: "done", datasets: [readyRow(id)] }),
    getAllIssues: () => [],
    ...overrides,
  });
  view.find(n => n.type === "input" && n.props.type === "file").props.onChange({
    target: { files: names.map(name => new File([name], name)) },
  });
  await view.flush();
  if (names.length > 1) {
    view.find(n => n.props.id === "dataset-name").props.onChange({ target: { value: "합본" } });
    const start = view.button("업로드 시작");
    start.props.onClick();
    start.props.onClick();
    await view.flush();
  }
  return view;
}

test("only explicit retry replaces a failed draft, retaining the other completed unit and its issues", async t => {
  let cleanups = 0;
  const view = await uploadingPage(t, {
    pollUploadJob: id => id === 12
      ? { state: "failed", phase: "lock_retry_exhausted", datasets: [{ ...readyRow(id), status: "failed" }] }
      : { state: "done", datasets: [readyRow(id)] },
    discardUploadDatasets() { if (++cleanups === 1) throw new ApiError(409, "busy"); },
    commitUploadDatasets: () => reserved, waitForUploadMerge() {},
  }, ["one.zip", "two.zip"]);
  const ids = name => view.context.calls.filter(([call]) => call === name).map(([, id]) => id);
  assert.deepEqual(ids("beginUploadBatch"), [11, 12]);
  assert.deepEqual(ids("discardUploadDatasets"), []);
  assert.deepEqual(ids("clearUploadDatasetTarget"), []);
  assert.match(view.text(), /1\/2개 완료/);
  assert.equal(view.button("업로드 완료"), undefined);
  view.button("실패 항목 다시 올리기").props.onClick();
  await view.flush();
  assert.deepEqual(ids("beginUploadBatch"), [11, 12], "failed discard must not trigger a new upload");
  assert.deepEqual(ids("clearUploadDatasetTarget"), []);
  view.button("실패 항목 다시 올리기").props.onClick();
  await view.flush();
  assert.deepEqual(ids("discardUploadDatasets"), [[12], [12]]);
  const cleanup = view.context.calls.filter(([name]) =>
    name === "discardUploadDatasets" || name === "clearUploadDatasetTarget");
  assert.deepEqual(cleanup.map(([name]) => name), [
    "discardUploadDatasets", "discardUploadDatasets", "clearUploadDatasetTarget",
  ]);
  const [, projectId, resumeName, failedId, files, workspaceId] = cleanup[2];
  assert.deepEqual([projectId, resumeName, failedId, workspaceId], [project.id, null, 12, 71]);
  assert.deepEqual(files.map(item => item.file.name), ["two.zip"]);
  assert.deepEqual(ids("beginUploadBatch"), [11, 12, 13]);
  assert.deepEqual(ids("getAllIssues"), [11, 13]);
  view.button("진행 중").props.onClick();
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(ids("commitUploadDatasets"), [[11, 13]]);
});

test("a sealed manifest restores transfer progress while the job is still running", async t => {
  let finish;
  const view = await uploadingPage(t, {
    pollUploadJob: () => new Promise(resolve => { finish = resolve; }),
  });
  assert.match(view.text(), /전송 완료/);
  assert.match(view.text(), /서버 처리 중/);
  assert.doesNotMatch(view.text(), /100%|0\/1개 완료|남은 시간/);
  assert.equal(view.find(n => n.props["aria-label"] === "파일 전송률").props["aria-valuenow"], 100);
  finish({ state: "done", datasets: [readyRow(11)] });
  await view.flush();
  assert.match(view.text(), /처리 완료100%/);
  assert.ok(view.button("업로드 완료"));
});

for (const stage of ["commit", "poll"]) {
  test(`pagehide preserves merge sources after a lost ${stage} response`, async t => {
    const view = await finishedPage(t, { overrides: {
      commitUploadDatasets() {
        if (stage === "commit") throw new TypeError("lost response");
        return reserved;
      },
      waitForUploadMerge() { throw new TypeError("lost poll"); },
    } });
    view.button("업로드 완료").props.onClick();
    await view.flush();
    eventAllowed("pagehide");
    assert.equal(finishingCalls(view).some(([name]) => name === "discardUploadDatasets"), false);
  });
}

const mappingPlan = {
  revision: "a",
  version: 2,
  project_classes: ["person", "full_body", "upper_body"].map((name, class_id) => ({ name, class_id })),
  conflicts: [0, 1].map(class_id => ({ key: `class:${class_id}`, class_id })),
  mappings: [0, 1].map(id => ({
    key: `upload:${id}`, uploaded_class_id: id, uploaded_name: String(id), source_path: "labels.txt",
    default: { action: "map", project_class_id: id },
  })),
};

test("selecting two destinations sends both to the job and reuses them for a matching bundle", async t => {
  const answered = new Set();
  const view = await uploadingPage(t, {
    pollUploadJob: id => answered.has(id)
      ? { state: "done", datasets: [readyRow(id)] }
      : { state: "awaiting_class_resolution", class_resolution: { ...mappingPlan, revision: String(id) } },
    resolveJobClassConflicts: id => answered.add(id),
  }, ["one.zip", "two.zip"]);
  const menu = id => view.find(n => n.type === "SelectMenu" && n.props.ariaLabel.includes(`클래스 ${id} `));
  for (const id of [0, 1]) {
    assert.equal(menu(id).props.value, String(id));
    assert.deepEqual(menu(id).props.options.map(option => option.label), [
      "0 person", "1 full_body", "2 upper_body", "새 클래스로 추가", "가져오지 않음",
    ]);
  }
  assert.equal(menu(2), undefined);
  menu(0).props.onChange("drop");
  menu(1).props.onChange("0");
  view.find(n => n.type === "form" && n.props.onSubmit).props.onSubmit({ preventDefault() {} });
  await view.flush();
  const resolutions = [{ key: "upload:0", action: "drop" }, { key: "upload:1", action: "map", project_class_id: 0 }];
  assert.deepEqual(view.context.calls.filter(([name]) => name === "resolveJobClassConflicts"), [
    ["resolveJobClassConflicts", 11, { revision: "11", resolutions }, 71],
    ["resolveJobClassConflicts", 12, { revision: "12", resolutions }, 71],
  ]);
  assert.ok(view.button("업로드 완료"));
});

test("a legacy pause refreshes the plan and a changed project prompts again with fresh options", async t => {
  const legacy = { revision: "old", conflicts: mappingPlan.conflicts };
  const changed = structuredClone(mappingPlan);
  changed.revision = "b";
  changed.project_classes[0].name = "worker";
  let plan = legacy;
  const view = await uploadingPage(t, {
    pollUploadJob: () => ({ state: "awaiting_class_resolution", class_resolution: plan }),
    resolveJobClassConflicts() {
      if (plan === legacy) plan = mappingPlan;
      else throw new ApiError(409, "changed");
    },
    getJob: () => ({ state: "awaiting_class_resolution", class_resolution: changed }),
  });
  assert.deepEqual(view.context.calls.find(([name]) => name === "resolveJobClassConflicts"),
    ["resolveJobClassConflicts", 11, { revision: "old", resolutions: [] }, 71]);
  const firstMenu = () => view.find(n => n.type === "SelectMenu");
  firstMenu().props.onChange("drop");
  view.find(n => n.type === "form" && n.props.onSubmit).props.onSubmit({ preventDefault() {} });
  await view.flush();
  assert.match(view.text(), /새 목록에서 다시 선택/);
  assert.equal(firstMenu().props.options[0].label, "0 worker");
  assert.equal(firstMenu().props.value, "0");
});

// 4차 (v3 06): 클래스 확인을 기다리는 동안 서버는 아직 이미지 · 라벨을 넣지 않았다 — 0 대신 "—", "확인할 항목이 없습니다" 도 아직 말하지 않는다.
// 단추 줄은 클래스 표의 한 줄 — 왼쪽 업로드 취소, 오른쪽 계속 (놓는 칸의 두 번째 단추 줄은 없다)
test("while a class choice waits, counts read — and 업로드 취소 shares the class table's button row", async t => {
  const view = await uploadingPage(t, {
    pollUploadJob: () => ({ state: "awaiting_class_resolution", class_resolution: mappingPlan }),
  });
  assert.equal(textOf(view.find(n => n.props?.className === "upload-stats")), "유효 이미지—라벨—확인 필요—");
  assert.doesNotMatch(view.text(), /확인할 항목이 없습니다/);
  assert.match(textOf(view.find(n => n.props?.className === "class-resolution-actions")), /^업로드 취소.*선택대로 업로드 계속$/);
  assert.equal(view.find(n => n.props?.className === "drop-actions"), undefined);
});

test("a lost class choice response rechecks the job before resuming and prevents duplicate submission", async t => {
  let polls = 0;
  const plan = mappingPlan;
  const view = await uploadingPage(t, {
    pollUploadJob: () => ++polls === 1
      ? { state: "awaiting_class_resolution", class_resolution: plan }
      : { state: "done", datasets: [readyRow(11)] },
    resolveJobClassConflicts() { throw new TypeError("lost choice response"); },
    getJob: () => ({ state: "queued" }),
  });
  const form = view.find(n => n.type === "form" && n.props.onSubmit);
  form.props.onSubmit({ preventDefault() {} });
  form.props.onSubmit({ preventDefault() {} });
  await view.flush();
  assert.equal(view.context.calls.filter(([name]) => name === "resolveJobClassConflicts").length, 1);
  const signal = view.context.calls.find(([name]) => name === "pollUploadJob")[4];
  assert.ok(signal instanceof AbortSignal && !signal.aborted);
  const getJob = view.context.calls.find(([name]) => name === "getJob");
  assert.deepEqual(getJob.slice(0, 3), ["getJob", 11, 71]);
  assert.equal(getJob[3], signal);
  assert.ok(view.button("업로드 완료"));
});

test("issue paths render only for the expanded category and in bounded groups", async t => {
  const view = await uploadingPage(t, {
    getAllIssues: () => Array.from({ length: 101 }, (_, i) => ({
      path: `file-${i}.jpg`, kind: "broken_image", detail: "broken",
    })),
  });
  assert.doesNotMatch(view.text(), /file-0.jpg/);
  view.find(n => n.props.id === "upload-issue-trigger-broken_image").props.onClick();
  assert.match(view.text(), /file-99.jpg/);
  assert.doesNotMatch(view.text(), /file-100.jpg/);
  view.button("더 보기 (100 / 101)").props.onClick();
  assert.match(view.text(), /file-100.jpg/);
});

test("online resumes one interrupted transfer and reuses the draft without another manifest", async t => {
  let attempts = 0;
  const view = await harness(t, "UploadPage", "editor", {}, {
    createDatasetForUpload: () => ({ id: 11, name: "sample" }),
    withUploadBatchRestart: (_id, run) => run(),
    beginUploadBatch: () => ({ knownJobId: null }),
    prepareUploadBatch: () => ({ totalBytes: 1 }),
    transferUploadBatch: () => { if (++attempts === 1) throw new TypeError("network"); },
    completeUploadBatch: () => 99,
    pollUploadJob: () => ({ state: "done", datasets: [
      { id: 11, name: "sample", status: "ready", image_count: 1, annotation_count: 0, class_count: 0 },
    ] }),
    getAllIssues: () => [], invalidateStorageQuotaCache: () => {}, rememberUploadDatasetTarget: () => {},
  });
  view.find(node => node.type === "input" && node.props.type === "file")
    .props.onChange({ target: { files: [new File(["x"], "sample.jpg")] } });
  await view.flush();
  assert.ok(view.button("이어 올리기"));
  assert.match(view.text(), /자동으로 이어/);
  eventAllowed("online");
  eventAllowed("online");
  await view.flush();
  assert.ok(view.button("업로드 완료"));
  assert.equal(attempts, 2);
  for (const method of ["beginUploadBatch", "prepareUploadBatch", "createDatasetForUpload"]) {
    assert.equal(view.context.calls.filter(([name]) => name === method).length, 1);
  }
});

test("only explicit cancellation deletes a stored draft and requires confirmation", async t => {
  const view = await harness(t, "UploadPage", "editor", {}, {
    listResumableUploads: () => [{ dataset_id: 12, batch_id: "a", file_count: 2, received_bytes: 12, total_size: 16,
      name: "saved", expires_at: "2026-12-18T03:00:00Z" }],
    discardUploadDatasets: () => {}, invalidateStorageQuotaCache: () => {},
  });
  assert.match(view.text(), /saved/);
  window.confirm = () => false;
  view.button("임시 파일 삭제").props.onClick();
  assert.deepEqual(finishingCalls(view), []);
  window.confirm = () => true;
  view.button("임시 파일 삭제").props.onClick();
  await view.flush();
  assert.deepEqual(finishingCalls(view), [["discardUploadDatasets", [12], 71]]);
  assert.doesNotMatch(view.text(), /saved/);
});

test("manual pause finishes outstanding work, ignores online, and cancels once", async t => {
  let finish, operation;
  const view = await harness(t, "UploadPage", "editor", {}, {
    createDatasetForUpload: () => ({ id: 11, name: "sample" }),
    withUploadBatchRestart: (_id, run) => run(),
    beginUploadBatch: () => ({ knownJobId: null }),
    prepareUploadBatch: (_id, _files, op) => { operation = op; return { totalBytes: 1 }; },
    transferUploadBatch: () => new Promise((_, reject) => { finish = reject; }),
    isResumableUploadError: e => e.status === 0,
    invalidateStorageQuotaCache: () => {}, rememberUploadDatasetTarget: () => {},
    discardUploadDatasets: () => {}, clearUploadDatasetTarget: () => {},
  });
  view.find(node => node.type === "input" && node.props.type === "file")
    .props.onChange({ target: { files: [new File(["x"], "sample.jpg")] } });
  await view.flush();
  assert.equal(operation.shouldPause(), false);
  view.button("일시 정지").props.onClick();
  assert.equal(operation.shouldPause(), true);
  finish(Object.assign(new Error("paused"), { status: 0 }));
  await view.flush();
  eventAllowed("online");
  await view.flush();
  assert.ok(view.button("이어 올리기"));
  assert.equal(view.context.calls.filter(([name]) => name === "transferUploadBatch").length, 1);
  window.confirm = () => true;
  const cancel = view.button("업로드 취소");
  cancel.props.onClick();
  cancel.props.onClick();
  await view.flush();
  assert.deepEqual(finishingCalls(view), [["discardUploadDatasets", [11], 71]]);
  assert.deepEqual(view.context.navigated, ["/projects"]);
});

test("preparation, transfer and processing never share a percentage or a clock", async t => {
  let prepared, transferred, progress, tick, poll, finish;
  const view = await uploadingPage(t, {
    beginUploadBatch: () => ({ knownJobId: null }),
    prepareUploadBatch: (_id, files, _operation, onPrepare) => {
      onPrepare({ preparedFiles: files.length, totalFiles: files.length });
      return new Promise(resolve => { prepared = () => resolve({ totalBytes: 8 }); });
    },
    transferUploadBatch: (_batch, onProgress, onStats) => {
      progress = (bytes, images) => onProgress({ uploadedBytes: bytes, uploadedImages: images, totalImages: 1, currentPath: "demo.jpg" });
      tick = onStats;
      return new Promise(resolve => { transferred = resolve; });
    },
    completeUploadBatch: () => 99,
    pollUploadJob: (_id, onJob) => {
      poll = onJob;
      return new Promise(resolve => { finish = resolve; });
    },
  }, ["demo.jpg"]);
  const meter = () => view.find(n => n.props["aria-label"] === "파일 전송률").props["aria-valuenow"];
  assert.equal(meter(), 0);
  assert.match(view.text(), /준비 중/);
  assert.doesNotMatch(view.text(), /남은 시간/);
  prepared();
  await view.flush();
  progress(3, 0);
  tick({ bytesPerSecond: 2, etaBytesPerSecond: null, stalled: false, retryInSeconds: 0 });
  // v3 05: 전송 중 진행은 왼쪽 전송 판 한 곳에 모인다 (오른쪽은 전송 내역) — 이름과 값은 나뉜 칸
  assert.equal(view.text().match(/전송 남은 시간계산 중…/g).length, 1);
  tick({ bytesPerSecond: 2, etaBytesPerSecond: 1, stalled: false, retryInSeconds: 0 });
  assert.equal(meter(), 37.5);
  assert.equal(view.text().match(/37\.5%/g).length, 1);
  assert.equal(view.text().match(/서버 수신 확인3 B \/ 8 B/g).length, 1);
  assert.equal(view.text().match(/2 B\/s/g).length, 1);
  assert.equal(view.text().match(/전송 남은 시간약 5초/g).length, 1);
  tick({ bytesPerSecond: 2, etaBytesPerSecond: 1, stalled: true, retryInSeconds: 0 });
  assert.doesNotMatch(view.text(), /남은 시간/);
  progress(8, 1);
  transferred();
  await view.flush();
  poll({ phase: "storing", state: "running", image_total: 200, image_processed: 50 });
  assert.equal(meter(), 100);
  assert.equal(view.find(n => n.props["aria-label"] === "서버 이미지 처리율").props["aria-valuenow"], 25);
  assert.match(view.text(), /이미지 200장 중 50장 처리/);
  assert.doesNotMatch(view.text(), /전송 남은 시간|속도 측정|100%/);
  finish({ state: "done", datasets: [readyRow(11)] });
  await view.flush();
  assert.match(view.text(), /처리 완료100%/);
});

test("a later bundle's class check shows that bundle, not the counts of the bundle already finished (annodock-10)", async t => {
  const answered = new Set();
  const plan = (id, names) => ({ ...mappingPlan, revision: String(id), mappings: names.map((name, index) => ({
    key: `upload:${index}`, uploaded_class_id: index, uploaded_name: name, source_path: "labels.txt",
    default: { action: "map", project_class_id: 0 },
  })) });
  const view = await uploadingPage(t, {
    // 첫 묶음은 4,500장으로 끝나고, 둘째 묶음은 클래스 구성이 달라 다시 묻는다.
    pollUploadJob: id => answered.has(id)
      ? { state: "done", datasets: [{ ...readyRow(id), image_count: 4500 }] }
      : { state: "awaiting_class_resolution", class_resolution: plan(id, id === 11 ? ["a"] : ["b", "c"]) },
    resolveJobClassConflicts: id => answered.add(id),
  }, ["walk_one_photo.jpg", "gate_two.zip"]);
  view.find(n => n.type === "form" && n.props.onSubmit).props.onSubmit({ preventDefault() {} });
  await view.flush();
  const preview = view.find(n => n.props?.className?.includes?.("upload-preview") && n.type === "section");
  assert.match(textOf(preview), /gate_two/, "the bundle being checked is named");
  assert.doesNotMatch(textOf(view.render()), /4,500장/, "the finished bundle's count is not shown as this bundle's");
  // 사진 · 용량도 이 묶음 것이다 — ZIP 하나뿐인 묶음이면 앞 묶음의 사진이 보이지 않고 용량은 ZIP 크기(12 B)다
  assert.equal(view.find(n => n.props?.className === "upload-preview-image"), undefined, "no photo of another bundle");
  assert.match(textOf(preview), /용량12 B/);
});
