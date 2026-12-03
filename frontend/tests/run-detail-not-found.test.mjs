import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, harness } from "./helpers/page-harness.mjs";

function fail(status) {
  throw new ApiError(status, `요청 실패 (${status})`);
}

test("a missing run shows only the notice and a link back to the run list", async (t) => {
  const view = await harness(t, "RunDetailPage", "owner", { runId: 999999 }, {
    getRun: () => fail(404), getRunMetrics: () => fail(404), getRunLog: () => fail(404),
  });
  assert.equal(view.text(), "학습 run을 찾을 수 없습니다.AI 학습 목록으로 돌아가기");
  const link = view.find(node => node.type === "a");
  assert.equal(link.props.href, "/runs");
  assert.equal(typeof link.props.onClick, "function");
});

for (const endpoint of ["getRun", "getRunMetrics", "getRunLog"]) {
  test(`${endpoint} failure keeps the detail page unless the run itself is missing`, async (t) => {
    const status = endpoint === "getRun" ? 500 : 404;
    const view = await harness(t, "RunDetailPage", "owner", { runId: 77 }, {
      getRun: { id: 77, state: "canceled", weights: "yolo26n.pt", epoch: 1, epochs: 5 },
      getRunMetrics: [], getRunLog: "", [endpoint]: () => fail(status),
    });
    assert.equal(view.find(node => node.props?.role === "alert").props.children, `요청 실패 (${status})`);
    assert.ok(view.find(node => node.props?.className === "card run-progress-card"));
  });
}
