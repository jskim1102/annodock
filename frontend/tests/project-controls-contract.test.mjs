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

test("project row menu exposes rename and delete controls", () => {
  assert.match(projectsPage, /role="menu"/);
  assert.match(projectsPage, />이름 변경</);
  assert.match(projectsPage, />삭제</);
  assert.match(projectsPage, /renameProject/);
  assert.match(projectsPage, /deleteProject/);
});

test("project API client follows the PATCH and confirmed DELETE contract", () => {
  assert.match(client, /export function renameProject/);
  assert.match(client, /jsonInit\("PATCH", \{ name \}\)/);
  assert.match(client, /export function deleteProject/);
  assert.match(client, /confirm=true/);
});

test("dataset deletion uses one confirmed request for either one or many datasets", () => {
  assert.match(client, /export function deleteDatasets\(datasetIds: number\[\]\): Promise<void>/);
  assert.match(client, /datasetIds\.length === 1[\s\S]*?\/api\/datasets\/\$\{datasetIds\[0\]\}.*jsonInit\("DELETE"\)/);
  assert.match(client, /"\/api\/datasets\/bulk-delete", jsonInit\("POST", \{ dataset_ids: datasetIds \}\)/);
  assert.match(projectsPage, /function DatasetRowMenu/);
  assert.match(projectsPage, /aria-haspopup="menu"/);
  assert.match(projectsPage, /aria-controls=\{`dataset-row-menu-\$\{datasetId\}`\}/);
  assert.match(projectsPage, /function DeleteDatasetDialog/);
  assert.match(
    projectsPage,
    /await deleteDatasets\(\[\.\.\.ids\]\)[\s\S]*?withoutDeletedDatasets\(current, ids\)[\s\S]*?reloadProjects\(\)/,
  );
  assert.match(projectsPage, /const liveDatasetIds = new Set/);
  assert.match(projectsPage, /setProjects\(response\.items\)/);
  assert.match(projectsPage, /liveDatasetIds\.has\(datasetId\)/);
  assert.match(projectsPage, /데이터셋 삭제/);
  assert.match(projectsPage, /이 작업은 되돌릴 수 없습니다/);
  assert.match(projectsPage, /aria-describedby="delete-dataset-warning"/);
  assert.match(projectsPage, /error \? <div className="error-text project-dialog-error" role="alert"/);
  assert.match(projectsPage, /완료된 학습 기록과 산출물은 유지/);
});

test("non-empty project deletion requires a destructive confirmation dialog", () => {
  assert.match(projectsPage, /requires_confirmation/);
  assert.match(projectsPage, /aria-describedby="delete-project-warning"/);
  assert.match(
    projectsPage,
    /id="delete-project-warning">\s*<Icon[^>]*\/>\s*<strong>\{deleteConfirmation\.warning \|\| "이 작업은 되돌릴 수 없습니다\."\}<\/strong>\s*<\/div>/,
  );
  assert.match(projectsPage, /deleteConfirmation\.datasets\.map/);
  assert.match(projectsPage, /aria-modal="true"/);
});

test("successful project and dataset deletions invalidate storage quota", () => {
  const projectDeleteHandler = projectsPage.match(
    /const requestProjectDelete = async \([^)]*\) => \{(?<body>[\s\S]*?)\n  \};/,
  )?.groups?.body ?? "";
  const datasetDeleteHandler = projectsPage.match(
    /const requestDatasetDelete = async \([^)]*\) => \{(?<body>[\s\S]*?)\n  \};/,
  )?.groups?.body ?? "";

  assert.match(projectsPage, /invalidateStorageQuotaCache/);
  assert.match(
    projectDeleteHandler,
    /await deleteProject\(project\.id, confirmed\);\s*invalidateStorageQuotaCache\(\);/,
  );
  assert.match(
    datasetDeleteHandler,
    /await deleteDatasets\(\[\.\.\.ids\]\);\s*invalidateStorageQuotaCache\(\);/,
  );
});
