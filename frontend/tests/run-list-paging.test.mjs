import assert from "node:assert/strict";
import test from "node:test";
import { harness, textOf } from "./helpers/page-harness.mjs";

const row = id => ({
  id, state: "done", dataset_name: `데이터셋-${id}`, dataset_id: id, weights: "yolo26s.pt",
  epoch: 1, epochs: 1, started_at: null, finished_at: null, artifacts_deleted_at: null,
});
const select = (view, id) => view.find(node => node.props?.["aria-label"] === `run ${id} 선택`).props.onClick();

test("team rows only show badges for runs from a personal or different team space", async t => {
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: group => group === "running"
      ? { total: 1, other_total: 2, items: [
        { ...row(3), state: "running", origin_workspace: { kind: "personal", name: "개인" } },
      ] }
      : { total: 2, other_total: 1, items: [
        { ...row(2), run_name: "탐지 실험", origin_workspace: { kind: "team", name: "딥아이" } }, row(1),
      ] },
  });
  view.context.workspace.active.name = "현재 팀";
  await view.flush();
  const badge = title => view.find(node => node.props?.title === title);
  assert.match(badge("학습 시작 공간 · 개인").props.className, /tag-neutral/);
  assert.match(badge("학습 시작 공간 · 딥아이").props.className, /tag-info/);
  assert.equal(badge("현재 소속 공간 · 현재 팀"), undefined);
  view.button("전체 보기").props.onClick();
  await view.flush();
  assert.ok(badge("학습 시작 공간 · 딥아이"));
  assert.match(view.text(), /탐지 실험.*딥아이/);
  view.context.workspace.active.name = "딥아이";
  assert.equal(badge("학습 시작 공간 · 딥아이"), undefined);
  assert.match(view.text(), /탐지 실험/);
});

test("running and recent team runs share a creator lookup across polls", async t => {
  const view = await harness(t, "RunsPage", "editor", {}, {
    getWorkspaceMembers: { items: [
      { user_id: 12, username: "김진수", email: "jinsu@example.test" },
      { user_id: 13, username: null, email: "lee@example.test" },
    ] },
    getRuns: group => group === "running"
      ? { total: 1, other_total: 3, items: [
        { ...row(4), state: "running", created_by: 12, origin_workspace: { kind: "team", name: "딥아이" } },
      ] }
      : { total: 3, other_total: 1, items: [
        { ...row(3), created_by: 13 }, { ...row(2), created_by: 14 },
        { ...row(1), origin_workspace: { kind: "personal", name: "개인" } },
      ] },
  });
  view.context.workspace.active.name = "딥아이";
  assert.doesNotMatch(view.text(), /딥아이/);
  const creator = name => view.find(node => node.props?.title === `학습 실행자 · ${name}`);
  assert.ok(view.find(node => node.type === "th" && textOf(node) === "실행자"));
  assert.ok(creator("김진수"));
  assert.equal(textOf(creator("lee@example.test")), "학습 실행자 lee");
  assert.ok(creator("확인 불가"));
  assert.equal(view.text().match(/학습 실행자/g)?.length, 3);
  [...view.context.timers.values()].find(timer => timer.delay === 2500).fire();
  await view.flush();
  assert.deepEqual(view.context.calls.filter(([name]) => name === "getWorkspaceMembers"), [["getWorkspaceMembers", 71]]);
});

test("personal runs have no creator column or team lookup", async t => {
  const view = await harness(t, "RunsPage", "owner", {}, {
    getRuns: { total: 1, other_total: 0, items: [row(1)] },
  });
  view.context.workspace.active.kind = "personal";
  await view.flush();
  assert.doesNotMatch(view.text(), /실행자/);
  assert.ok(!view.context.calls.some(([name]) => name === "getWorkspaceMembers"));
});

test("a directory outage leaves the team's training detail available", async t => {
  const view = await harness(t, "RunDetailPage", "owner", { runId: 7 }, {
    getRunStatus: { ...row(7), state: "running", created_by: 42 },
    getWorkspaceMembers: () => { throw new Error("unavailable"); },
    getRunMetrics: [], getRunLog: "",
  });
  assert.match(view.text(), /학습 실행자 확인 불가/);
  assert.match(view.text(), /데이터셋-7/);
  assert.doesNotMatch(view.text(), /unavailable/);
});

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
  assert.equal(view.find(node => node.props.className === "toast workspace-toast"), undefined);
  view.button("run 삭제").props.onClick();
  await view.flush();
  assert.deepEqual(deleted, [9, 10, 10]);
  assert.match(view.text(), /학습 기록 1개를 삭제했습니다/);
  view.button("닫기").props.onClick();
  await view.flush();
  assert.doesNotMatch(view.text(), /학습 기록 1개를 삭제했습니다/);
  assert.ok(![...view.context.timers.values()].some(timer => timer.delay === 3000));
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
  view.context.workspace.message = "팀 워크스페이스로 전환됨";
  release();
  await view.flush();
  assert.equal(backdrop(), undefined);
  assert.equal(view.context.workspace.message, null);
  const toast = () => view.find(node => node.props.className === "toast workspace-toast");
  assert.equal(toast().props.role, "status");
  assert.match(textOf(toast()), /학습 기록 1개를 삭제했습니다/);
  [...view.context.timers.values()].find(timer => timer.delay === 3000).fire();
  assert.equal(toast(), undefined);
});
