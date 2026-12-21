import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, harness } from "./helpers/page-harness.mjs";

function fail(status) {
  throw new ApiError(status, `요청 실패 (${status})`);
}

test("a missing run shows only the notice and a link back to the run list", async (t) => {
  const view = await harness(t, "RunDetailPage", "owner", { runId: 999999 }, {
    getRunStatus: () => fail(404), getRunMetrics: () => fail(404), getRunLog: () => fail(404),
  });
  assert.equal(view.text(), "학습 run을 찾을 수 없습니다.AI 학습 목록으로 돌아가기");
  const link = view.find(node => node.type === "a");
  assert.equal(link.props.href, "/runs");
  assert.equal(typeof link.props.onClick, "function");
});

for (const endpoint of ["getRunStatus", "getRunMetrics", "getRunLog"]) {
  test(`${endpoint} failure keeps the detail page unless the run itself is missing`, async (t) => {
    const status = endpoint === "getRunStatus" ? 500 : 404;
    const view = await harness(t, "RunDetailPage", "owner", { runId: 77 }, {
      getRunStatus: { id: 77, state: "canceled", weights: "yolo26n.pt", epoch: 1, epochs: 5 },
      getRunMetrics: [], getRunLog: "", [endpoint]: () => fail(status),
    });
    assert.equal(view.find(node => node.props?.role === "alert").props.children, `요청 실패 (${status})`);
    assert.ok(view.find(node => node.props?.className?.split(" ").includes("run-progress-card")));
  });
}

test("late logs do not block status and a failed cancellation returns to the server state", async t => {
  let statusReads = 0;
  const view = await harness(t, "RunDetailPage", "owner", { runId: 77 }, {
    getRunStatus: () => {
      statusReads++;
      return { id: 77, state: "running", weights: "yolo26n.pt", epoch: 2, epochs: 5 };
    },
    getRunMetrics: [], getRunLog: () => new Promise(() => {}),
    cancelRun: () => fail(409),
  });
  assert.equal(view.button("취소").props.disabled, false);
  view.button("취소").props.onClick();
  await view.flush();
  assert.equal(statusReads, 2);
  assert.equal(view.button("취소").props.disabled, false);
  assert.match(view.text(), /요청 실패 \(409\)/);
});

test("faster status polls coalesce behind a slow metric history read", async t => {
  let epoch = 0;
  let finishHistory;
  const reads = [];
  const view = await harness(t, "RunDetailPage", "owner", { runId: 77 }, {
    getRunStatus: () => ({ id: 77, state: "running", weights: "yolo26n.pt", epoch: ++epoch, epochs: 5 }),
    getRunLog: () => new Promise(() => {}),
    getRunMetrics: (_id, signal, from) => {
      reads.push({ signal, from });
      if (from === undefined) return new Promise(resolve => { finishHistory = resolve; });
      return [{ epoch: 1, box_loss: 0.9 }, { epoch: 2, box_loss: 0.6 }, { epoch: 3, box_loss: 0.4 }];
    },
  });
  for (let i = 0; i < 2; i++) {
    [...view.context.timers.values()].find(timer => timer.delay === 2500).fire();
    await view.flush();
  }
  assert.equal(epoch, 3);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].signal.aborted, false);
  finishHistory([{ epoch: 1, box_loss: 1.0 }]);
  await view.flush();
  assert.deepEqual(reads.map(read => read.from), [undefined, 1]);
  assert.match(view.text(), /0\.4000/);
});
