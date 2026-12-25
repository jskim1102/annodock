import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, harness } from "./helpers/page-harness.mjs";

const listing = { id: 8, title: "판매 상품", label_type: "polygon", image_count: 30, class_names: ["불꽃"] };
const project = { id: 11, name: "현장", label_type: "polygon", datasets: [
  { id: 71, name: "작업장", image_count: 10, annotation_count: 20, status: "ready" },
  { id: 72, name: "라벨 없음", image_count: 10, annotation_count: 0, status: "ready" },
] };

async function page(t, state = "ready") {
  const view = await harness(t, "MarketTestPage", "owner", { listingId: 8 }, {
    getMarketListings: { listings: [listing] }, getMarketPreview: new Blob(["sample"]),
    getProjects: { items: [project] }, getTrialStatus: typeof state === "function" ? state : { state },
    getRunInferenceImages: { supports_batch: true, split: "test", total: 1, items: [{ id: 3, filename: "photo.jpg" }] },
    inferRunBatch: () => new Map([[3, new Blob(["rendered"])]]),
    uploadTrial: "temporary", discardTrial: undefined, trainTrial: { run_id: 91, warnings: [] },
  });
  const submit = () => view.find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  return { ...view, submit, choose: () => view.find(node => node.props.id === "trial-input").props };
}

test("inference accepts an unlabeled project and opens only the shared result viewer", async t => {
  const h = await page(t);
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
  assert.equal(h.button("테스트 시작").props.disabled, true);
  h.button("합쳐서 학습").props.onClick();
  assert.deepEqual(h.choose().options.map(row => row.value), ["", "71"]);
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
  h.button("합쳐서 학습").props.onClick();
  assert.equal(h.button("학습 시작").props.disabled, true);
  unavailable = false;
  h.button("다시 시도").props.onClick();
  await h.flush();
  h.choose().onChange("71");
  assert.equal(h.button("학습 시작").props.disabled, false);
});

test("closing the page releases an upload once, while a cached page keeps it", async t => {
  const h = await page(t);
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
