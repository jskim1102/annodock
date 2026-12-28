import assert from "node:assert/strict";
import test from "node:test";
import { harness, textOf } from "./helpers/page-harness.mjs";

const run = (id, listing_id, state = "done") => ({
  id, listing_id, state, run_name: `마켓 모델 · 상품 ${listing_id}`, dataset_name: "볼트_bbox · 박스", class_names: ["bolt"],
  weights: "yolo26s.pt", epochs: 50, epoch: state === "done" ? 50 : 10, started_at: "2026-12-27T00:00:00Z",
  finished_at: state === "done" ? "2026-12-27T01:30:00Z" : null, artifacts_deleted_at: null,
  listing_title: `상품 ${listing_id}`, workspace_id: 156,
});
const detail = { getRunMetrics: [], getRunLog: () => new Promise(() => {}), getRunInferenceImages: { items: [], total: 0, next_cursor: null } };
const opened = view => view.context.calls.find(call => call[0] === "getRunStatus");

test("a product's training result opens that product's model through the workspace that holds it", async t => {
  // An editor of the current workspace: the market run is still the admin's to cancel.
  const view = await harness(t, "MarketRunPage", "editor", { listingId: 15 }, {
    ...detail, getMarketRuns: { items: [run(91, 17), run(90, 15)] },
    getRunStatus: { ...run(90, 15), created_by: 7 },
  });
  assert.deepEqual(opened(view).filter(value => typeof value === "number"), [90, 156]);
  for (const name of ["getRunMetrics", "getRunLog"]) {
    assert.equal(view.context.calls.find(call => call[0] === name).at(-1), 156, name);
  }
  assert.equal(view.find(node => node.type === "AppShell").props.active, "admin-market");
  assert.equal(view.find(node => node.type === "a" && /돌아가기/.test(textOf(node))).props.href, "/admin/market?tab=dataset");
  assert.equal(view.find(node => node.type === "RunCreatorTag"), undefined);
});

test("while a product is retrained its training result shows the run in progress", async t => {
  const view = await harness(t, "MarketRunPage", "owner", { listingId: 15 }, {
    ...detail, getMarketRuns: { items: [run(92, 15, "running"), run(93, 15, "failed"), run(90, 15)] },
    getRunStatus: run(92, 15, "running"),
  });
  assert.equal(opened(view)[1], 92);
  assert.equal(view.button("취소").props.disabled, false);
});

test("a product without a finished model says so and leads back to market management", async t => {
  const view = await harness(t, "MarketRunPage", "owner", { listingId: 15 }, { getMarketRuns: { items: [run(93, 15, "failed"), run(91, 17)] } });
  assert.match(view.text(), /아직 학습한 모델이 없습니다/);
  assert.equal(view.find(node => node.type === "a").props.href, "/admin/market?tab=dataset");
  assert.equal(opened(view), undefined);
});

test("a training result that cannot be read shows why", async t => {
  const view = await harness(t, "MarketRunPage", "owner", { listingId: 15 },
    { getMarketRuns: () => { throw new Error("관리자만 사용할 수 있습니다."); } });
  assert.equal(textOf(view.find(node => node.props?.role === "alert")), "관리자만 사용할 수 있습니다.");
});
