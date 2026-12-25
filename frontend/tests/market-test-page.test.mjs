import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, harness, textOf } from "./helpers/page-harness.mjs";

const trainTitle = "새 모델 학습";
const inferenceTitle = "학습된 모델 사용";
const listing = { id: 8, title: "판매 상품", label_type: "polygon", image_count: 30, class_names: ["불꽃"] };
const project = { id: 11, name: "현장", label_type: "polygon", datasets: [
  { id: 71, name: "작업장", image_count: 10, annotation_count: 20, status: "ready" },
  { id: 72, name: "라벨 없음", image_count: 10, annotation_count: 0, status: "ready" },
] };

async function page(t, state = "ready", getProjects = { items: [project] }) {
  const view = await harness(t, "MarketTestPage", "owner", { listingId: 8 }, {
    getMarketListings: { listings: [listing] }, getMarketPreview: new Blob(["sample"]),
    getProjects, getTrialStatus: typeof state === "function" ? state : { state },
    getRunInferenceImages: { supports_batch: true, split: "test", total: 1, items: [{ id: 3, filename: "photo.jpg" }] },
    inferRunBatch: () => new Map([[3, new Blob(["rendered"])]]),
    uploadTrial: "temporary", discardTrial: undefined, trainTrial: { run_id: 91, warnings: [] },
  });
  const submit = () => view.find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  const selectMode = async name => {
    const button = view.find(node => node.type === "button" && node.props["aria-label"] === name);
    assert.ok(button && textOf(button).startsWith(name), name);
    button.props.onClick();
    await view.flush();
    assert.ok(view.find(node => node.type === "h2" && textOf(node) === name));
  };
  return { ...view, submit, selectMode, choose: () => view.find(node => node.props.id === "trial-input").props };
}

test("the first step asks about training before loading or displaying buyer data", async t => {
  const h = await page(t);
  assert.ok(h.text().includes(trainTitle + "해당 데이터셋과 내 데이터셋을 합쳐서 학습된 모델로 테스트합니다."));
  assert.ok(h.text().includes(inferenceTitle + "해당 데이터셋으로 학습된 모델로 내 데이터셋을 테스트합니다."));
  assert.ok(h.text().indexOf(trainTitle) < h.text().indexOf(inferenceTitle));
  assert.doesNotMatch(h.text(), /프로젝트에서 선택|직접 업로드|학습 시작|테스트 시작/);
  assert.equal(h.find(node => node.type === "form" || node.type === "input"), undefined);
  assert.ok(!h.context.calls.some(([name]) => name === "getProjects"));
  await h.selectMode(trainTitle);
  assert.ok(h.button("프로젝트에서 선택"));
  assert.ok(h.button("직접 업로드"));
  assert.equal(h.find(node => node.props.id === "trial-ratio").props.value, "20");
  assert.ok(!h.context.calls.some(([name]) => name === "trainTrial" || name === "uploadTrial"));
});

test("changing modes returns to the question and clears the previous data selection", async t => {
  const h = await page(t);
  await h.selectMode(inferenceTitle);
  h.button("직접 업로드").props.onClick();
  h.find(n => n.props.type === "file").props.onChange({ target: { files: [{ name: "private.zip" }] } });
  assert.equal(h.button("테스트 시작").props.disabled, false);
  h.button("방식 변경").props.onClick();
  assert.ok(h.text().includes(trainTitle) && h.text().includes(inferenceTitle));
  assert.equal(h.find(node => node.type === "form"), undefined);
  await h.selectMode(trainTitle);
  h.button("직접 업로드").props.onClick();
  assert.doesNotMatch(h.text(), /private.zip/);
  assert.equal(h.button("학습 시작").props.disabled, true);
  assert.ok(!h.context.calls.some(([name]) => name === "uploadTrial"));
});

test("a project lookup failure leaves upload available and can be retried without changing modes", async t => {
  let attempts = 0;
  const h = await page(t, "ready", () => {
    if (!attempts++) throw new Error("unavailable");
    return { items: [project] };
  });
  assert.equal(attempts, 0);
  await h.selectMode(inferenceTitle);
  assert.match(h.text(), /프로젝트를 불러오지 못했습니다/);
  h.button("직접 업로드").props.onClick();
  assert.ok(h.button("파일 · ZIP 선택"));
  h.button("프로젝트에서 선택").props.onClick();
  h.button("다시 불러오기").props.onClick();
  await h.flush();
  assert.equal(attempts, 2);
  assert.deepEqual(h.choose().options.map(row => row.value), ["", "71", "72"]);
});

test("only training defaults to upload when all the buyer's projects lack labels", async t => {
  const h = await page(t, "ready", { items: [{ ...project, datasets: [project.datasets[1]] }] });
  await h.selectMode(trainTitle);
  assert.equal(h.button("직접 업로드").props["aria-pressed"], true);
  h.button("방식 변경").props.onClick();
  await h.selectMode(inferenceTitle);
  assert.equal(h.button("프로젝트에서 선택").props["aria-pressed"], true);
  assert.deepEqual(h.choose().options.map(row => row.value), ["", "72"]);
});

test("inference accepts an unlabeled project and opens only the shared result viewer", async t => {
  const h = await page(t);
  await h.selectMode(inferenceTitle);
  assert.equal(h.find(node => node.props.id === "trial-ratio" || node.props.id === "trial-epochs"), undefined);
  h.choose().onChange("72");
  await h.submit();
  await h.flush();
  assert.match(h.text(), /테스트 결과/);
  assert.doesNotMatch(h.text(), /학습 진행률|학습 터미널/);
  assert.equal(h.context.calls.find(([name]) => name === "getRunInferenceImages").at(-1), "dataset_id=72");
  assert.ok(!h.context.calls.some(([name]) => name === "trainTrial"));
});

test("a combined run works before the listing model is ready and uses the chosen test share", async t => {
  const h = await page(t, "unprepared");
  assert.ok(h.text().includes(inferenceTitle + "모델 준비 전"));
  await h.selectMode(inferenceTitle);
  h.choose().onChange("71");
  assert.equal(h.button("테스트 시작").props.disabled, true);
  h.button("방식 변경").props.onClick();
  await h.selectMode(trainTitle);
  assert.deepEqual(h.choose().options.map(row => row.value), ["", "71"]);
  assert.equal(h.choose().value, "");
  h.choose().onChange("71");
  const ratio = h.find(node => node.props.id === "trial-ratio").props;
  assert.equal(ratio.value, "20");
  ratio.onChange({ target: { value: "35" } });
  await h.submit();
  assert.deepEqual(h.context.calls.find(([name]) => name === "trainTrial").slice(1, 5),
    [8, { dataset_id: 71 }, 35, 30]);
  assert.deepEqual(h.context.navigated, ["/runs/91"]);
});

test("direct inference ignores loose labels and releases the upload on exit", async t => {
  const h = await page(t);
  await h.selectMode(inferenceTitle);
  h.button("직접 업로드").props.onClick();
  h.find(n => n.props.type === "file").props.onChange({
    target: { files: [{ name: "a.jpg" }, { name: "a.txt" }, { name: "classes.yaml" }] },
  });
  await h.submit();
  await h.flush();
  assert.deepEqual(h.context.calls.find(([name]) => name === "uploadTrial")[2], [{ name: "a.jpg" }]);
  assert.equal(h.context.calls.find(([name]) => name === "uploadTrial").at(-1), true);
  h.button("테스트 종료").props.onClick();
  assert.deepEqual(h.context.calls.find(([name]) => name === "discardTrial"), ["discardTrial", 8, "temporary", 71]);
});

test("an unavailable trial API keeps the retry action visible in both modes", async t => {
  let unavailable = true;
  const h = await page(t, () => {
    if (unavailable) throw new ApiError(404, "Not Found");
    return { state: "ready" };
  });
  assert.match(h.text(), /테스트 서버가 아직 준비되지 않았습니다/);
  await h.selectMode(trainTitle);
  assert.equal(h.button("학습 시작").props.disabled, true);
  unavailable = false;
  h.button("다시 시도").props.onClick();
  await h.flush();
  h.choose().onChange("71");
  assert.equal(h.button("학습 시작").props.disabled, false);
});

test("closing the page releases an upload once, while a cached page keeps it", async t => {
  const h = await page(t);
  await h.selectMode(inferenceTitle);
  h.button("직접 업로드").props.onClick();
  h.find(n => n.props.type === "file").props.onChange({ target: { files: [{ name: "photos.zip" }] } });
  await h.submit();
  await h.flush();
  const discards = () => h.context.calls.filter(([name]) => name === "discardTrial");
  window.dispatchEvent({ type: "pagehide", persisted: true });
  assert.equal(discards().length, 0);
  window.dispatchEvent({ type: "pagehide", persisted: false });
  h.button("테스트 종료").props.onClick();
  assert.equal(discards().length, 1);
});
