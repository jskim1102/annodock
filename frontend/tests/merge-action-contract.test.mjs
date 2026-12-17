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

test("one training action beside new project includes checked datasets even in collapsed cards", async t => {
  const items = ["bbox", "bbox", "polygon"].map((label_type, i) => ({
    ...project, id: 31 + i, label_type, name: `프로젝트${i}`,
    datasets: [{ ...dataset, id: 91 + i, name: `데이터${i}`, project_id: 31 + i }],
  }));
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items } });
  const heading = () => view.find(node => node.props.className === "page-heading-row");
  const action = () => view.find(node => node.type === "a" && textOf(node).trim() === "AI 학습");
  const click = label => view.find(node => node.props["aria-label"] === label).props.onClick();
  assert.match(textOf(heading()), /AI 학습.*새 프로젝트/);
  assert.equal(view.button("AI 학습").props.disabled, true);
  assert.match(textOf(heading()), /데이터셋을 선택/);
  for (const i of [0, 1, 2]) click(`프로젝트${i} 펼치기`);
  assert.doesNotMatch(textOf(view.find(node => node.props.className === "project-card-list")), /AI 학습/);
  click("데이터1 선택");
  assert.equal(action().props.href, "/datasets/92/train");
  click("프로젝트1 접기");
  click("데이터0 선택");
  assert.equal(action().props.href, "/datasets/92/train?with=91");
  click("데이터2 선택");
  assert.equal(action(), undefined);
  assert.equal(view.button("AI 학습").props.disabled, true);
  assert.match(textOf(heading()), /박스와 다각형/);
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
  const actionsStart = projectsPage.indexOf('<span className="dataset-actions">');
  const actions = projectsPage.slice(actionsStart, projectsPage.indexOf("</span>", actionsStart));
  assert.ok(actionsStart >= 0);
  assert.match(actions, /\/upload\?project_id=/);
  assert.doesNotMatch(actions, /AI 학습|병합|분리/);
});
