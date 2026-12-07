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

test("the progress bar reaches 100% only after the whole upload completes", () => {
  assert.match(
    uploadPage,
    /const percentage = done[\s\S]*?\? 100[\s\S]*?: Math\.min\(99\.9, measuredPercentage\)/,
  );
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
  assert.match(uploadPage, /\{collecting \? \(/);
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

async function finishedPage(t, { role = "owner", names = ["a.zip", "b.zip"], overrides = {} } = {}) {
  let nextId = 10;
  const result = id => ({ id, name: String(id), status: "ready", image_count: 1, annotation_count: 2, class_count: 1 });
  const view = await harness(t, "UploadPage", role, {}, {
    createDatasetForUpload: () => result(++nextId),
    withUploadBatchRestart: (_id, run) => run(),
    beginUploadBatch: id => ({ knownJobId: id }),
    pollUploadJob: id => ({ state: "done", datasets: [result(id)] }),
    getAllIssues: () => [],
    clearUploadDatasetTarget: () => {}, clearUploadBatchResume: () => {},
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
  assert.deepEqual(finishingCalls(view)[0], ["commitUploadDatasets", [11, 42], 71, "합본"]);
});

for (const role of ["owner", "editor"]) {
  test(`${role}: several bundles are committed once under the typed name and leave after the merge job`, async t => {
    let finishMerge;
    const view = await finishedPage(t, { role, overrides: {
      waitForUploadMerge: () => new Promise(resolve => { finishMerge = resolve; }),
    } });
    assert.deepEqual(finishingCalls(view), []);
    assert.equal(view.context.calls.some(([n]) => n === "getDataset" || n === "clearUploadDatasetTarget"), false);
    view.button("업로드 완료").props.onClick();
    await view.flush();
    assert.deepEqual(finishingCalls(view), [
      ["commitUploadDatasets", [11, 12], 71, "합본"], ["waitForUploadMerge", reserved, 71],
    ]);
    // 합치는 동안에는 떠나지 않고, 탭을 닫아도 초안을 지우지 않는다
    assert.deepEqual(view.context.navigated, []);
    assert.match(view.text(), /2개 항목을 데이터셋 하나로 합치는 중/);
    eventAllowed("pagehide");
    assert.equal(finishingCalls(view).length, 2);
    finishMerge();
    await view.flush();
    assert.deepEqual(view.context.navigated, ["/projects"]);
    assert.equal(eventAllowed("beforeunload"), true);
    eventAllowed("pagehide");
    assert.equal(finishingCalls(view).length, 2);
  });
}

test("one bundle is committed without a name and waits for no merge job", async t => {
  const view = await finishedPage(t, { names: ["a.zip"], overrides: {
    commitUploadDatasets: () => ({ datasets: [{ id: 11 }], job_id: null }),
    waitForUploadMerge: () => assert.fail("a single bundle has no merge job"),
  } });
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(finishingCalls(view), [["commitUploadDatasets", [11], 71, undefined]]);
  assert.deepEqual(view.context.navigated, ["/projects"]);
});

test("pagehide preserves drafts during commit and discards them after a failed commit", async t => {
  let rejectCommit;
  const view = await finishedPage(t, { overrides: {
    commitUploadDatasets: () => new Promise((_, reject) => { rejectCommit = reject; }),
  } });
  view.button("업로드 완료").props.onClick();
  eventAllowed("pagehide");
  assert.deepEqual(finishingCalls(view), [["commitUploadDatasets", [11, 12], 71, "합본"]]);
  assert.equal(view.context.calls.some(([name]) => name === "clearUploadDatasetTarget"), false);
  rejectCommit(Error("commit failed"));
  await view.flush();
  eventAllowed("pagehide");
  assert.deepEqual(finishingCalls(view), [
    ["commitUploadDatasets", [11, 12], 71, "합본"], ["discardUploadDatasets", [11, 12], 71, true],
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
  assert.equal(commits, 2);
  // 작업이 아직 돌 수 있다 — 다시 예약하지 않고 같은 작업을 기다린다
  click();
  await view.flush();
  assert.match(view.text(), /merge failed/);
  assert.equal(commits, 2);
  assert.equal(waits, 2);
  // 합치기가 끝나지 않았으므로 아직 초안이다 — 떠나면 지워진다고 묻는다
  assert.equal(eventAllowed("beforeunload"), false);
  assert.deepEqual(view.context.navigated, []);
  click();
  await view.flush();
  assert.equal(commits, 3);
  assert.equal(waits, 3);
  assert.deepEqual(view.context.navigated, ["/projects"]);
});

for (const closeTab of [false, true]) {
  test(`abandon both drafts once on ${closeTab ? "pagehide with keepalive" : "confirmed app navigation"}`, async t => {
    const view = await finishedPage(t);
    assert.equal(eventAllowed("beforeunload"), false);
    window.confirm = msg => { assert.match(msg, /데이터가 지워/); return false; };
    assert.equal(eventAllowed("annodock:before-navigate"), false);
    assert.deepEqual(finishingCalls(view), []);
    window.confirm = () => true;
    if (!closeTab) assert.equal(eventAllowed("annodock:before-navigate"), true);
    eventAllowed("pagehide");
    eventAllowed("pagehide");
    assert.deepEqual(finishingCalls(view), [["discardUploadDatasets", [11, 12], 71, closeTab]]);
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
  assert.equal(textOf(view.find(node => node.props?.className === "drop-actions")), "클래스 설정업로드 완료");
  assert.equal(classDialog(view), undefined);
});

test("an upload that brought labels has no 클래스 설정", async t => {
  const view = await finishedPage(t);
  assert.equal(view.button("클래스 설정"), undefined);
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
