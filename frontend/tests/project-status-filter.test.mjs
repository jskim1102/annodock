import assert from "node:assert/strict";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

const ready = { ...dataset, is_merged: false };
const progress = (unlabeled, in_progress, labeled) => ({ total: unlabeled + in_progress + labeled, unlabeled, in_progress, labeled });
const items = [
  { ...project, id: 1, name: "남은 프로젝트", datasets: [{ ...ready, id: 11, project_id: 1, progress: progress(4, 1, 5) }] },
  { ...project, id: 2, name: "작업 프로젝트", datasets: [{ ...ready, id: 12, project_id: 2, progress: progress(0, 3, 7) }] },
  { ...project, id: 3, name: "끝난 프로젝트", datasets: [{ ...ready, id: 13, project_id: 3, progress: progress(2, 0, 8), labeling_confirmed_at: "2026-12-23T00:00:00Z" }] },
  { ...project, id: 4, name: "빈 프로젝트", datasets: [], dataset_count: 0 },
];

test("the list filter is one radio group that shows only the projects in the chosen labelling state", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items } });
  const group = () => view.find(node => node.props.role === "radiogroup");
  const radios = () => group().props.children;
  const radio = label => radios().find(node => textOf(node).startsWith(label));
  const shown = () => items.filter(({ id }) => view.find(node => node.type === "article"
    && node.props["aria-labelledby"] === `project-title-${id}`)).map(({ name }) => name);

  assert.deepEqual(radios().map(textOf), ["전체4", "시작 전1", "진행 중2", "완료1"]);
  assert.deepEqual(radios().map(node => node.props.role), ["radio", "radio", "radio", "radio"]);
  assert.equal(radio("전체").props["aria-checked"], true);
  // 고른 칸만 Tab 으로 닿는다 (나머지는 방향키)
  assert.deepEqual(radios().map(node => node.props.tabIndex), [0, -1, -1, -1]);
  assert.equal(shown().length, 4);
  assert.equal(view.find(node => node.props["aria-pressed"] !== undefined), undefined);

  radio("시작 전").props.onClick();
  assert.deepEqual(shown(), ["빈 프로젝트"]);
  radio("진행 중").props.onClick();
  assert.equal(radio("진행 중").props["aria-checked"], true);
  assert.equal(radio("전체").props["aria-checked"], false);
  assert.deepEqual(shown(), ["남은 프로젝트", "작업 프로젝트"]);
  radio("완료").props.onClick();
  assert.deepEqual(shown(), ["끝난 프로젝트"]);

  // 방향키: 다음 칸을 고르고 초점도 옮긴다 (끝에서 처음으로 돈다)
  const focused = [];
  const key = name => group().props.onKeyDown({
    key: name, preventDefault() {},
    currentTarget: { children: radios().map((_, index) => ({ focus: () => focused.push(index) })) },
  });
  key("ArrowRight");
  assert.equal(radio("전체").props["aria-checked"], true);
  key("ArrowLeft");
  assert.equal(radio("완료").props["aria-checked"], true);
  assert.deepEqual(focused, [0, 3]);
});

test("each project row states its labelling state with the same words as the filter", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items } });
  const row = id => view.find(node => node.type === "article" && node.props["aria-labelledby"] === `project-title-${id}`);
  const progressBlock = id => {
    const stack = [row(id)];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) { stack.push(...node); continue; }
      if (!node || typeof node !== "object") continue;
      if (node.props?.className === "project-progress") return node;
      stack.push(node.props?.children);
    }
  };
  assert.deepEqual([1, 2, 3, 4].map(id => textOf(progressBlock(id))),
    ["진행 중5 / 10", "진행 중7 / 10", "완료8 / 10", "시작 전"]);
  assert.match(row(4).props.className, /is-empty/);
  assert.match(textOf(view.find(node => node.props.className === "page-head-sub")), /남은 라벨링 10장/);
});
