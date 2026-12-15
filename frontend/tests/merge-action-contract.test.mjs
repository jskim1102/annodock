import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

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

test("project actions send one or many selected datasets straight to training", () => {
  assert.match(
    projectsPage,
    /const selectedRows = isExpanded && selected\.size\s*\? getProjectSelectionRows\(project\.datasets\)[\s\S]*?dataset\.status === "ready"/,
  );
  assert.match(projectsPage, /selectedRows\.length === 0 \|\| tooManySelected/);
  assert.match(projectsPage, /const MAX_SELECTED_DATASETS = 200/);
  assert.match(projectsPage, /const selectedDatasetKey = tooManySelected \? ""/);
  assert.ok(projectsPage.includes(
    'href={appHref(`/datasets/${selectedRows[0].id}/train${selectedRows.length > 1 ? `?with=${selectedRows.slice(1).map((row) => row.id).join(",")}` : ""}`)}',
  ));
  assert.doesNotMatch(projectsPage, /for \(const dataset of datasets\)/);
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
  assert.equal(actions.match(/<button/g)?.length, 1);
  assert.doesNotMatch(actions, /병합|분리/);
});
