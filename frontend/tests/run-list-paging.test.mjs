import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./helpers/page-harness.mjs";

const row = id => ({
  id, state: "done", dataset_name: `데이터셋-${id}`, dataset_id: id, weights: "yolo26s.pt",
  epoch: 1, epochs: 1, started_at: null, finished_at: null, artifacts_deleted_at: null,
});
const select = (view, id) => view.find(node => node.props?.["aria-label"] === `run ${id} 선택`).props.onClick();

test("changing pages clears the previous page's selection", async t => {
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: (group, offset) => group === "running"
      ? { total: 0, other_total: 51, items: [] }
      : { total: 51, other_total: 0, items: [row(offset + 1)] },
  });
  assert.match(view.text(), /최근 종료한 학습/);
  assert.ok(view.find(node => node.props.href === "/runs/1"));
  assert.equal(view.find(node => node.props["aria-label"] === "run 펼치기"), undefined);
  select(view, 1);
  assert.equal(view.button("선택한 run 삭제").props.disabled, false);
  view.button("전체 보기").props.onClick();
  assert.equal(view.button("선택한 run 삭제").props.disabled, true);
  await view.flush();
  select(view, 1);
  assert.equal(view.button("선택한 run 삭제").props.disabled, false);
  view.button("다음").props.onClick();
  await view.flush();
  assert.match(view.text(), /데이터셋-51/);
  assert.equal(view.button("선택한 run 삭제").props.disabled, true);
  assert.deepEqual(view.context.calls.filter(([name]) => name === "getRuns")
    .map(call => call.slice(1, 4)), [["running", 0, 50], ["ended", 0, 6], ["ended", 0, 50], ["ended", 50, 50]]);
});

test("a return visit keeps active and recent rows visible until the fresh response", async t => {
  let reply = { total: 1, other_total: 1, items: [{ ...row(3), state: "running" }] };
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: group => group === "running" ? reply : { items: [row(2)] },
  });
  view.unmount();
  let finish;
  reply = new Promise(resolve => { finish = resolve; });
  assert.match(view.text(), /데이터셋-3/);
  assert.match(view.text(), /데이터셋-2/);
  assert.doesNotMatch(view.text(), /학습 기록을 불러오는 중/);
  finish({ total: 0, other_total: 1, items: [] });
  await view.flush();
  assert.doesNotMatch(view.text(), /데이터셋-3/);
  assert.equal(view.find(node => node.type === "AppShell").props.trainingActive, false);
});

test("an idle list keeps the sidebar in sync when a new run starts elsewhere", async t => {
  let running = false;
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: () => ({ total: running ? 1 : 0, other_total: 0, items: running ? [{ ...row(1), state: "running" }] : [] }),
  });
  const shell = () => view.find(node => node.type === "AppShell");
  assert.equal(shell().props.trainingActive, false);
  running = true;
  [...view.context.timers.values()].find(timer => timer.delay === 15000).fire();
  await view.flush();
  assert.equal(shell().props.trainingActive, true);
});

test("a slow recent list does not stall live polling or duplicate a run that just ended", async t => {
  let release;
  const recent = new Promise(resolve => { release = resolve; });
  let polls = 0;
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: group => group === "running"
      ? { total: 1, other_total: 3, items: [{ ...row(5), state: "running", epoch: ++polls, epochs: 10 }] }
      : recent,
  });
  const poll = [...view.context.timers.values()].find(timer => timer.delay === 2500);
  poll.fire();
  await view.flush();
  assert.match(view.text(), /2 \/ 10/);
  release({ total: 3, other_total: 0, items: [row(5), row(4), row(3)] });
  await view.flush();
  assert.equal(view.text().split("데이터셋-5").length, 2);
  assert.match(view.text(), /데이터셋-4/);
  assert.equal(view.context.calls.filter(([name, group]) => name === "getRuns" && group === "ended").length, 1);
});

test("after partial deletion and a failed refresh, retry targets only the remaining record", async t => {
  const deleted = [];
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: group => {
      if (group === "running") return { total: 0, other_total: 2, items: [] };
      if (deleted.length) throw new Error("새로고침 실패");
      return { total: 2, other_total: 0, items: [row(9), row(10)] };
    },
    deleteRun: id => {
      deleted.push(id);
      if (deleted.length === 2) throw new Error("삭제 실패");
    },
  });
  view.button("종료 2").props.onClick();
  await view.flush();
  select(view, 9);
  select(view, 10);
  view.button("선택한 run 삭제").props.onClick();
  view.button("run 삭제").props.onClick();
  await view.flush();
  assert.doesNotMatch(view.text(), /데이터셋-9/);
  assert.match(view.text(), /새로고침 실패/);
  assert.match(view.text(), /삭제 대상 run 1개/);
  view.button("run 삭제").props.onClick();
  await view.flush();
  assert.deepEqual(deleted, [9, 10, 10]);
});

test("run deletion ignores Escape and backdrop clicks while the request is pending", async t => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: group => group === "running"
      ? { total: 0, other_total: 1, items: [] }
      : { total: 1, other_total: 0, items: [row(9)] },
    deleteRun: () => blocked,
  });
  view.button("종료 1").props.onClick();
  await view.flush();
  select(view, 9);
  view.button("선택한 run 삭제").props.onClick();
  const backdrop = () => view.find(node => node.props?.className === "dialog-backdrop");
  const clickOutside = () => {
    const element = backdrop();
    element.props.onMouseDown({ target: element, currentTarget: element });
  };
  backdrop().props.onMouseDown({ target: {}, currentTarget: {} });
  assert.ok(backdrop());
  window.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(backdrop(), undefined);
  view.button("선택한 run 삭제").props.onClick();
  clickOutside();
  assert.equal(backdrop(), undefined);
  view.button("선택한 run 삭제").props.onClick();
  view.button("run 삭제").props.onClick();
  await view.flush();
  clickOutside();
  window.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.ok(backdrop());
  release();
  await view.flush();
  assert.equal(backdrop(), undefined);
});
