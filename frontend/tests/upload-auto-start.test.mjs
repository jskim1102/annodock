import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { harness, textOf } from "./helpers/page-harness.mjs";

const created = view => view.context.calls.filter(([name]) => name === "createDatasetForUpload");
const pendingUpload = { createDatasetForUpload: () => new Promise(() => {}), invalidateStorageQuotaCache: () => {} };
const fileInput = view => view.find(node => node.type === "input" && node.props.type === "file");

test("dropping files starts the upload without a click", async t => {
  const view = await harness(t, "UploadPage", "editor", {}, pendingUpload);
  const zone = view.find(node => node.type === "div" && String(node.props.className).startsWith("drop-zone"));
  zone.props.onDrop({ preventDefault() {}, dataTransfer: { items: [], files: [new File(["x"], "drop.jpg")] } });
  // 끌어 놓은 것을 읽는 일은 타이머를 거친다 — 읽기가 끝날 때까지 기다린다
  for (let turn = 0; turn < 20 && created(view).length === 0; turn++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    await view.flush();
  }
  assert.deepEqual(created(view).map(([, name]) => name), ["drop"]);
});

test("several picked items wait for a dataset name, then the same button starts the upload", async t => {
  const view = await harness(t, "UploadPage", "owner", {}, pendingUpload);
  fileInput(view).props.onChange({ target: { files: [new File(["x"], "a.zip"), new File(["x"], "b.zip")] } });
  await view.flush();
  assert.equal(created(view).length, 0);
  assert.match(view.text(), /데이터셋 이름을 입력해야 업로드를 시작할 수 있습니다/);
  // 고른 것이 있으면 고르기 단추(v3 두 단추) 대신 시작 단추만 남는다
  assert.equal(Boolean(view.button("파일 · ZIP 선택") || view.button("폴더 선택")), false);

  view.find(node => node.type === "input" && node.props.id === "dataset-name").props.onChange({ target: { value: "합본" } });
  view.button("업로드 시작").props.onClick();
  await view.flush();
  assert.equal(created(view).length, 1);
});

test("a pick with nothing to upload is cleared so the user can pick again", async t => {
  const view = await harness(t, "UploadPage", "editor", {}, pendingUpload);
  fileInput(view).props.onChange({ target: { files: [new File(["x"], "notes.pdf")] } });
  await view.flush();
  assert.match(view.text(), /업로드할 수 있는 파일이 없습니다/);
  assert.match(view.text(), /0개 항목 · 0개 파일 선택됨/);
  assert.ok(view.button("파일 · ZIP 선택") && view.button("폴더 선택"));
  assert.equal(created(view).length, 0);
});

test("the drop zone invites a drop only while it can take one", async t => {
  let finish;
  const view = await harness(t, "UploadPage", "editor", {}, {
    ...pendingUpload,
    createDatasetForUpload: () => new Promise((_, reject) => { finish = reject; }),
  });
  assert.match(view.text(), /끌어다 놓으세요/);
  fileInput(view).props.onChange({ target: { files: [new File(["x"], "sample.jpg")] } });
  await view.flush();
  // 올리는 중에는 제목 없이 "처리 중…" 버튼만 있다
  const zone = textOf(view.find(node => node.type === "div" && String(node.props.className).startsWith("drop-zone")));
  assert.doesNotMatch(zone, /끌어다 놓으세요|업로드 중/);
  assert.match(zone, /처리 중…/);
  finish(new Error("서버 오류"));
  await view.flush();
  // 올라간 것이 없으면 다시 놓을 수 있다
  assert.match(view.text(), /끌어다 놓으세요/);
  // 화살표 그림(v3 놓는 칸 그림)과 안내 한 줄도 같은 때에만 보인다
  const page = await readFile(new URL("../src/pages/UploadPage.tsx", import.meta.url), "utf8");
  assert.match(page, /\{acceptsDrop \? <UploadArt \/> : null\}\s*\{dropTitle \? <strong>\{dropTitle\}<\/strong> : null\}\s*\{acceptsDrop \? <p className="drop-zone-sub">/);
});

// v3 06 (4차): 끝난 뒤 단추 줄 = 왼쪽 업로드 취소 · 오른쪽 업로드 완료 (전에는 취소가 칸 밖 따로 있었다)
test("a finished upload shows 업로드 완료 beside 업로드 취소, and 업로드 완료 returns to the projects", async t => {
  const uploaded = { id: 501, name: "sample", status: "ready", image_count: 1, annotation_count: 0, class_count: 0 };
  const view = await harness(t, "UploadPage", "editor", {}, {
    createDatasetForUpload: () => uploaded,
    withUploadBatchRestart: (_target, run) => run(),
    beginUploadBatch: () => ({ knownJobId: 7 }),
    pollUploadJob: () => ({ state: "done", datasets: [uploaded] }),
    commitUploadDatasets: () => ({ datasets: [uploaded], job_id: null }),
    getAllIssues: () => [],
    rememberUploadDatasetTarget: () => {},
    clearUploadDatasetTarget: () => {},
    invalidateStorageQuotaCache: () => {},
  });
  fileInput(view).props.onChange({ target: { files: [new File(["x"], "sample.jpg")] } });
  for (let turn = 0; turn < 4; turn++) await view.flush();
  const zone = view.find(node => node.type === "div" && String(node.props.className).startsWith("drop-zone"));
  // 제목 없이 진행 막대와 "업로드 완료" 버튼만 있다 — 누르면 프로젝트로 돌아간다
  assert.match(textOf(zone), /^처리 완료100%업로드 취소업로드 완료$/);
  view.button("업로드 완료").props.onClick();
  await view.flush();
  assert.deepEqual(view.context.navigated, ["/projects"]);
  for (const name of ["다시 시도", "이어 올리기", "업로드", "파일 · ZIP 선택", "폴더 선택", "업로드 시작", "처리 중…", "프로젝트", "라벨링"]) {
    assert.equal(Boolean(view.button(name)), false, name);
  }
  assert.equal(Boolean(view.find(node => node.type === "a" && /viewer/.test(node.props.href))), false);
});
