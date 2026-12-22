import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./helpers/page-harness.mjs";

const run = {
  id: 51, state: "done", dataset_name: "경기장", weights: "yolo26s.pt",
  epoch: 5, epochs: 5, artifacts_deleted_at: null,
};
const cleaned = { ...run, id: 52, artifacts_deleted_at: "2026-12-01T00:00:00Z" };

test("selecting a finished run offers confirmed run deletion without a separate cleanup action", async t => {
  const list = await harness(t, "RunsPage", "owner", {}, {
    getRuns: group => group === "running"
      ? { total: 0, other_total: 2, items: [] }
      : { total: 2, other_total: 0, items: [run, cleaned] },
  });
  list.find(node => node.props["aria-label"] === "run 51 선택").props.onClick();
  assert.equal(list.button("선택한 산출물 정리"), undefined);
  assert.equal(list.button("선택한 run 삭제").props.disabled, false);
  assert.doesNotMatch(list.text(), /산출물 정리됨/);
});

test("run details keep the model download without a cleanup action", async t => {
  const view = await harness(t, "RunDetailPage", "owner", { runId: run.id }, {
    getRunStatus: run, getRunMetrics: [], getRunLog: "done",
    getRunInferenceImages: { items: [], total: 0, next_cursor: null },
  });
  assert.equal(view.button("산출물 정리"), undefined);
  assert.equal(view.button("best.pt 다운로드").props.disabled, false);
});

test("previously cleaned runs keep metrics without requesting missing artifacts", async t => {
  const view = await harness(t, "RunDetailPage", "owner", { runId: cleaned.id }, {
    getRunStatus: cleaned, getRunMetrics: [],
  });
  assert.match(view.text(), /학습 산출물이 정리되었습니다/);
  assert.equal(view.button("best.pt 다운로드").props.disabled, true);
  const calls = view.context.calls.map(([name]) => name);
  assert.ok(calls.includes("getRunMetrics"));
  assert.ok(!calls.includes("getRunLog") && !calls.includes("getRunInferenceImages"));
});
