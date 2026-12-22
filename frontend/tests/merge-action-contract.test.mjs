import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

const projectsPage = await readFile(
  new URL("../src/pages/ProjectsPage.tsx", import.meta.url),
  "utf8",
);
const client = await readFile(
  new URL("../src/api/client.ts", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("the API client no longer creates or extends merged datasets", () => {
  assert.match(client, /merge_purpose:\s*"merge"\s*\|\s*"train"\s*\|\s*null/);
  assert.doesNotMatch(client, /mergeDatasets|extendMergedDataset|waitForMergedDataset/);
  assert.doesNotMatch(client, /DatasetMergeInput|DatasetMergeSourcesInput|DatasetMergeOverlap/);
  assert.doesNotMatch(client, /\/api\/datasets\/merge|\/merge-sources/);
});

// 2026-12-21: 실행 단추는 머리가 아니라 선택 바에 있다 — 고른 것이 있을 때만 나오고, 접힌 프로젝트의 선택도 센다.
test("one training action in the selection bar includes checked datasets even in collapsed cards", async t => {
  const items = ["bbox", "bbox", "polygon"].map((label_type, i) => ({
    ...project, id: 31 + i, label_type, name: `프로젝트${i}`,
    datasets: [{ ...dataset, id: 91 + i, name: `데이터${i}`, project_id: 31 + i }],
  }));
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items } });
  const bar = () => view.find(node => node.props.className === "selection-bar");
  const action = () => view.find(node => node.type === "a" && textOf(node).trim() === "AI 학습");
  const click = label => view.find(node => node.props["aria-label"] === label).props.onClick();
  const badge = id => {
    const card = view.find(node => node.type === "article" && node.props["aria-labelledby"] === `project-title-${id}`);
    const stack = [card];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) stack.push(...node);
      else if (node?.props?.className === "project-selected-count") return textOf(node);
      else if (node && typeof node === "object") stack.push(node.props?.children);
    }
  };
  assert.doesNotMatch(textOf(view.find(node => node.props.className === "page-head")), /AI 학습/);
  assert.equal(bar(), undefined);
  assert.equal(view.button("AI 학습"), undefined);
  for (const i of [0, 1, 2]) click(`프로젝트${i} 펼치기`);
  assert.doesNotMatch(textOf(view.find(node => node.props.className === "project-card-list")), /AI 학습/);
  click("데이터1 선택");
  assert.equal(action().props.href, "/datasets/92/train");
  assert.match(textOf(bar()), /^1개 데이터셋 선택데이터1/);
  click("프로젝트1 접기");
  // 접힌 프로젝트의 선택이 줄의 배지와 선택 바에 계속 보인다
  assert.equal(badge(32), "선택 1");
  assert.equal(badge(31), undefined);
  click("데이터0 선택");
  assert.equal(action().props.href, "/datasets/92/train?with=91");
  assert.match(textOf(bar()), /^2개 데이터셋 선택데이터0 · 데이터1/);
  click("데이터2 선택");
  assert.equal(action(), undefined);
  assert.equal(view.button("AI 학습").props.disabled, true);
  assert.match(textOf(bar()), /박스와 다각형/);
  view.button("선택 해제").props.onClick();
  assert.equal(bar(), undefined);
  assert.equal(badge(32), undefined);
});

test("training applies the 200 dataset limit across projects", async t => {
  const items = [100, 101].map((count, i) => ({
    ...project, id: i + 1, label_type: "bbox", name: `P${i}`,
    datasets: Array.from({ length: count }, (_, id) => ({ ...dataset, id: 1 + id + i * 100, project_id: i + 1 })),
  }));
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items } });
  for (const label of ["P0 펼치기", "P0 데이터셋 전체 선택", "P1 펼치기", "P1 데이터셋 전체 선택"]) {
    view.find(node => node.props["aria-label"] === label).props.onClick();
  }
  assert.equal(view.button("AI 학습").props.disabled, true);
  assert.match(view.text(), /최대 200개/);
});

test("multi-selection training asks for no name and builds no visible dataset", () => {
  assert.doesNotMatch(projectsPage, /MergeDatasetsDialog|onMergeAction|openMergeDialog|submitMerge/);
  assert.doesNotMatch(projectsPage, /mergeDatasets|extendMergedDataset|mergeConflictFrom|dataset_merge_source_overlap/);
  assert.doesNotMatch(projectsPage, /merge-dataset-name|merge-target-dataset|기존 병합으로 진행/);
  assert.doesNotMatch(appCss, /\.merge-datasets-dialog|\.merge-dataset-list|\.merge-target-|\.merge-conflict-notice|\.merge-name-field/);
  assert.doesNotMatch(projectsPage, /startDatasetExport/);
});

test("the project row offers no standalone merge or class extraction action", () => {
  // 줄의 실행 단추는 데이터셋 추가 하나뿐이다
  const actionsStart = projectsPage.indexOf("const addDataset = canUpload");
  const actions = projectsPage.slice(actionsStart, projectsPage.indexOf(") : null;", actionsStart));
  assert.ok(actionsStart >= 0);
  assert.match(projectsPage, /<span className="dataset-actions">\{addDataset\}<\/span>/);
  assert.match(actions, /\/upload\?project_id=/);
  assert.doesNotMatch(actions, /AI 학습|병합|분리/);
});
