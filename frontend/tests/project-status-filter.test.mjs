import assert from "node:assert/strict";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

const ready = { ...dataset, is_merged: false };
const progress = (unlabeled, in_progress, labeled) => ({ total: unlabeled + in_progress + labeled, unlabeled, in_progress, labeled });
const items = [
  { ...project, id: 1, name: "남은 프로젝트", datasets: [{ ...ready, id: 11, project_id: 1, progress: progress(4, 1, 5) }] },
  { ...project, id: 2, name: "작업 프로젝트", datasets: [{ ...ready, id: 12, project_id: 2, progress: progress(0, 3, 7) }] },
  { ...project, id: 3, name: "끝난 프로젝트", datasets: [{ ...ready, id: 13, project_id: 3, progress: progress(0, 0, 10) }] },
  { ...project, id: 4, name: "빈 프로젝트", datasets: [], dataset_count: 0 },
];

// 2026-12-21: 상태 카드 넷 대신 목록 툴바의 구분 칸 — 프로젝트 안 이미지의 라벨링 상태로 나눈다.
test("the list filter is one radio group that shows only the projects in the chosen labelling state", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items } });
  const group = () => view.find(node => node.props.role === "radiogroup");
  const radios = () => group().props.children;
  const radio = label => radios().find(node => textOf(node).startsWith(label));
  const shown = () => items.filter(({ id }) => view.find(node => node.type === "article"
    && node.props["aria-labelledby"] === `project-title-${id}`)).map(({ name }) => name);

  assert.deepEqual(radios().map(textOf), ["전체4", "라벨링 필요1", "작업 중1", "라벨 완료1"]);
  assert.deepEqual(radios().map(node => node.props.role), ["radio", "radio", "radio", "radio"]);
  assert.equal(radio("전체").props["aria-checked"], true);
  // 고른 칸만 Tab 으로 닿는다 (나머지는 방향키)
  assert.deepEqual(radios().map(node => node.props.tabIndex), [0, -1, -1, -1]);
  assert.equal(shown().length, 4);
  assert.equal(view.find(node => node.props["aria-pressed"] !== undefined), undefined);

  radio("라벨링 필요").props.onClick();
  assert.equal(radio("라벨링 필요").props["aria-checked"], true);
  assert.equal(radio("전체").props["aria-checked"], false);
  assert.deepEqual(shown(), ["남은 프로젝트"]);
  radio("작업 중").props.onClick();
  assert.deepEqual(shown(), ["작업 프로젝트"]);
  radio("라벨 완료").props.onClick();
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
  assert.equal(radio("라벨 완료").props["aria-checked"], true);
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
  assert.deepEqual([1, 2, 3].map(id => textOf(progressBlock(id).props.children.props.children[0])),
    ["라벨링 필요5 / 10", "작업 중7 / 10", "라벨 완료10 / 10"]);
  // 이미지가 없는 프로젝트는 상태 글자가 없고, 자리만 남는다
  assert.equal(textOf(progressBlock(4)), "");
  assert.match(row(4).props.className, /is-empty/);
  // 남은 라벨링 = 전체 - 완료 를 화면 머리에 합쳐 적는다 (5 + 3 + 0)
  assert.match(textOf(view.find(node => node.props.className === "page-head-sub")), /남은 라벨링 8장/);
});
