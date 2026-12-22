import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

const projectsPage = await readFile(
  new URL("../src/pages/ProjectsPage.tsx", import.meta.url),
  "utf8",
);
const classesDialog = await readFile(
  new URL("../src/components/EditProjectClassesDialog.tsx", import.meta.url),
  "utf8",
);
const newProjectDialog = await readFile(
  new URL("../src/components/NewProjectDialog.tsx", import.meta.url),
  "utf8",
);
const uploadPage = await readFile(
  new URL("../src/pages/UploadPage.tsx", import.meta.url),
  "utf8",
);
const client = await readFile(
  new URL("../src/api/client.ts", import.meta.url),
  "utf8",
);
const uploadApi = await readFile(
  new URL("../src/api/upload.ts", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("the project page renders parent projects with selectable child datasets", () => {
  assert.match(projectsPage, /getProjects/);
  assert.match(projectsPage, /createProject/);
  assert.match(projectsPage, /className="project-card-list"/);
  assert.match(projectsPage, /project-card/);
  assert.match(projectsPage, /className="project-card-header"/);
  assert.match(projectsPage, /className="project-card-body"/);
  assert.match(projectsPage, /className="project-dataset-table"/);
  assert.match(projectsPage, /project\.datasets/);
  assert.match(projectsPage, /project_id/);
  assert.doesNotMatch(projectsPage, /createDataset\(/);
  assert.doesNotMatch(projectsPage, /개 선택됨/);
});

test("projects expand independently so datasets in different projects can be selected together", () => {
  assert.match(
    projectsPage,
    /const next = new Set\(current\);\s*if \(next\.has\(projectId\)\) next\.delete\(projectId\);\s*else next\.add\(projectId\);\s*return next;/,
  );
  assert.doesNotMatch(projectsPage, /if \(current\.has\(projectId\)\) return new Set\(\);/);
  assert.match(projectsPage, /setExpanded\(new Set\(\[project\.id\]\)\)/);
});

test("project card headers present real aggregates as metadata", () => {
  assert.match(projectsPage, /className="project-card-meta"/);
  for (const label of ["데이터셋", "이미지", "클래스", "수정"]) {
    assert.match(projectsPage, new RegExp(label));
  }
  assert.match(projectsPage, /project\.dataset_count\.toLocaleString\(\)/);
  assert.match(projectsPage, /project\.image_count\.toLocaleString\(\)/);
  assert.match(projectsPage, /dateLabel\(project\.created_at\)/);
  // 2026-12-21 사용자: 줄에는 클래스 수를 보이지 않고, 날짜 앞에 "생성" 을 붙이지 않는다 (날짜만으로 안다)
  const meta = projectsPage.match(/<p className="project-card-meta">[\s\S]*?<\/p>/)[0];
  assert.doesNotMatch(meta, /class_count|클래스/);
  assert.doesNotMatch(meta, /생성/);
});

// The folder mark stands in when a project has no thumbnail yet; the project name is heavier than dataset names and meta (DESIGN.md).
test("project cards use a folder mark and a heavier project name", () => {
  assert.match(projectsPage, /<Icon className="project-folder-icon" name="folder-solid" size=\{23\}/);
  assert.match(
    appCss,
    /\.project-folder-icon\s*\{[^}]*color:\s*var\(--color-accent\)/,
  );
  assert.match(
    appCss,
    /\.project-card-title\s*\{[^}]*font-size:\s*18px;[^}]*font-weight:\s*700;/,
  );
  // 2026-12-21 사용자 "글씨가 너무 두껍네": 굵기는 시안 값 — 프로젝트 이름 700 > 데이터셋 이름 650
  assert.match(appCss, /\.dataset-name strong\s*\{[^}]*font-weight:\s*650;/);
});

// 2026-12-21: 머리에는 새 프로젝트만 — 고른 데이터셋으로 하는 일(오토 라벨링 · AI 학습)은 아래 선택 바에 있다.
test("the page heading holds only the new-project action; selection actions live in the selection bar", () => {
  const head = projectsPage.slice(projectsPage.indexOf('<header className="page-head">'), projectsPage.indexOf("</header>"));
  assert.match(head, /새 프로젝트/);
  assert.doesNotMatch(head, /AI 학습|오토 라벨링</);
  assert.match(projectsPage, /className="selection-bar"[\s\S]*선택 해제[\s\S]*오토 라벨링[\s\S]*AI 학습/);
  assert.doesNotMatch(projectsPage, /selectionSummary|전체 이미지/);
  assert.doesNotMatch(projectsPage, /project-selection-summary/);
  assert.doesNotMatch(projectsPage, /project-selection-metric/);
});

// 프로젝트의 클래스 이름은 늘 보이고, 데이터셋을 고르면 그 장수가 이름 옆에 붙는다 (2026-12-18 사용자)
test("an expanded project always lists its class names; selected datasets add per-class image counts", () => {
  // v3: the expanded project's class names sit on the right of its row.
  const strip = projectsPage.slice(
    projectsPage.indexOf('className="project-class-chips"'),
    projectsPage.indexOf('<div className="project-progress">'),
  );

  assert.match(strip, /project\.classes\.map\(\(item\) => \(/);
  assert.match(strip, /className="class-image-count" key=\{item\.class_id\}/);
  assert.match(strip, /style=\{\{ background: item\.color \}\}/);
  assert.match(strip, /<span>\{item\.name\}<\/span>/);
  // 장수는 고른 데이터셋의 집계가 왔을 때만 — 안 고르면 이름만
  assert.match(strip, /\{classImageCounts \? \([\s\S]*classImageCounts\.get\(item\.class_id\) \?\? 0\)\.toLocaleString\(\)\}장[\s\S]*\) : null\}/);
  assert.match(projectsPage, /getProjectClassImageCounts\(project\.id, datasetIds, controller\.signal\)/);
  assert.match(client, /query\.append\("dataset_ids", String\(datasetId\)\)/);
  assert.match(strip, /<span className="sr-only" role="status">\{classImageCountsStatus\}<\/span>/);
  assert.doesNotMatch(strip, /is-total|전체 이미지/);
  assert.doesNotMatch(projectsPage, /project-class-summary-row/);
  assert.doesNotMatch(projectsPage, /클래스별 이미지/);
  assert.doesNotMatch(projectsPage, /className="project-class-image-title"/);
  assert.doesNotMatch(appCss, /\.project-class-image-title/);
  assert.doesNotMatch(projectsPage, /project-class-image-summary" aria-live/);
  assert.match(appCss, /\.project-class-image-list/);
});

test("dataset rows do not repeat project class counts or expose a second training action", () => {
  assert.doesNotMatch(projectsPage, /className="dataset-owner/);
  assert.doesNotMatch(projectsPage, /dataset\.name\} 학습/);
  assert.doesNotMatch(projectsPage, /dataset\.name\} 처리 중/);
  assert.doesNotMatch(appCss, /\.dataset-owner/);
});

test("dataset rows use semantic cells inside the nested full-width table", () => {
  const datasetRowCellRule = appCss.match(/\.dataset-row\s*>\s*td\s*\{([^}]*)\}/)?.[1] ?? "";
  const datasetTableRule = appCss.match(/\.project-dataset-table\s*\{([^}]*)\}/)?.[1] ?? "";
  const datasetProgressRule = appCss.match(/\.dataset-progress\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(
    projectsPage,
    /<table className="project-dataset-table">[\s\S]*?<tr className=\{`dataset-row[\s\S]*?<td/,
  );
  assert.doesNotMatch(projectsPage, /<td colSpan=\{6\}>\s*<div className="dataset-row-content">/);
  assert.doesNotMatch(datasetRowCellRule, /display:\s*flex;/);
  assert.match(datasetTableRule, /width:\s*100%;/);
  assert.match(datasetProgressRule, /gap:\s*var\(--space-5\);/);
  assert.match(appCss, /\.dataset-row-menu\s*\{[^}]*margin-left:\s*auto;/);
});

test("project cards keep a relaxed row rhythm and approved expanded treatment", () => {
  const toolbarRule = appCss.match(/\.project-toolbar\s*\{([^}]*)\}/)?.[1] ?? "";
  const cardHeaderRule = appCss.match(/\.project-card-header\s*\{([^}]*)\}/)?.[1] ?? "";
  const datasetRowRule = appCss.match(/\.dataset-row\s*>\s*td\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(toolbarRule, /padding:\s*18px 26px;/);
  assert.match(cardHeaderRule, /min-height:\s*115px;/);
  assert.match(appCss, /\.project-card-identity\s*\{[^}]*gap:\s*9px;/);
  assert.match(appCss, /\.project-progress\s*\{[^}]*gap:\s*11px;/);
  assert.match(datasetRowRule, /height:\s*78px;/);
  assert.doesNotMatch(appCss, /\.project-work-list::before/);
  assert.doesNotMatch(appCss, /\.dataset-timeline-marker/);
  assert.doesNotMatch(projectsPage, /dataset-timeline-marker/);
  assert.match(appCss, /\.project-card\.is-expanded\s*>\s*\.project-card-header\s*\{[^}]*background:\s*var\(--color-pale\);/);
});

test("project toolbar keeps the sort menu fixed-width beside intrinsic controls", () => {
  const scopedSortRule = appCss.match(/\.project-toolbar\s+\.sort-select\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(scopedSortRule, /width:\s*164px;/);
  assert.match(scopedSortRule, /flex:\s*0 0 164px;/);
  assert.match(scopedSortRule, /margin-left:\s*auto;/);
});

// 2026-12-21: 프로젝트 줄의 체크박스는 없다 — 통합은 프로젝트 메뉴에서 열고, 함께 통합할 프로젝트는 창 안에서 고른다.
test("projects are consolidated from the row menu with an explicit class plan", () => {
  assert.doesNotMatch(projectsPage, /selectedProjectIds|project-select-checkbox|project-merge-button/);
  assert.match(projectsPage, />다른 프로젝트와 통합</);
  const dialog = projectsPage.slice(projectsPage.indexOf("function MergeProjectsDialog"), projectsPage.indexOf("interface RenameProjectDialogProps"));
  assert.match(dialog, /aria-label=\{`\$\{project\.name\} 프로젝트 선택`\}/);
  assert.match(dialog, /disabled=\{busy \|\| project === origin\}/);
  assert.match(appCss, /\.project-toolbar-end\s*\{[^}]*margin-left:\s*auto;/);
  assert.match(client, /export interface ProjectMergeInput/);
  assert.match(client, /export function mergeProjects/);
  assert.match(client, /"\/api\/projects\/merge"/);
  assert.match(projectsPage, /expected_updated_at: project\.updated_at/);
  assert.match(projectsPage, /function MergeProjectsDialog/);
  assert.match(projectsPage, /동일한 이름끼리 통합/);
  assert.match(projectsPage, /프로젝트별 분리/);
  assert.match(projectsPage, /통합 프로젝트 이름/);
  assert.match(projectsPage, /className="class-order-index mono"/);
  assert.match(projectsPage, /draggable=\{!busy\}/);
  assert.match(projectsPage, /결과 클래스 인덱스/);
  assert.match(projectsPage, /이미지 파일은 복사하지 않습니다/);
  assert.match(projectsPage, /원본 프로젝트는 사라집니다/);
  assert.match(appCss, /\.project-merge-class-sources/);
});

test("new project dialog has no class input — classes come from the first dataset upload", () => {
  assert.match(newProjectDialog, /onCreate:\s*\(project:/);
  assert.match(newProjectDialog, /const canCreate = Boolean\(name\.trim\(\)\);/);
  assert.match(newProjectDialog, /classes: \[\]/);
  // The label type is two radio cards now (v3); classes are still not entered here.
  assert.doesNotMatch(newProjectDialog, /class-editor-row|ClassColorPicker|클래스 추가/);
  assert.match(projectsPage, /projects=\{projects\}/);
});

test("project classes can be reordered by drag or keyboard and save atomically", () => {
  assert.match(client, /export function updateProjectClasses/);
  assert.match(client, /expected_updated_at: expectedUpdatedAt/);
  assert.match(classesDialog, /draggable=\{!busy\}/);
  assert.match(classesDialog, /onDragStart=/);
  assert.match(classesDialog, /onDragOver=/);
  assert.match(classesDialog, /onDrop=/);
  assert.match(classesDialog, /event\.key === "ArrowUp"/);
  assert.match(classesDialog, /event\.key === "ArrowDown"/);
  assert.match(classesDialog, /className="class-order-index mono"/);
  assert.match(
    classesDialog,
    /await updateProjectClasses\(project\.id, project\.updated_at, rows\.map/,
  );
  assert.doesNotMatch(classesDialog, /for \(const row of changedRows\)/);
  assert.match(appCss, /\.class-reorder-handle\s*\{[^}]*cursor:\s*grab/);
  assert.match(appCss, /\.class-editor-row\.is-drag-over/);
});

test("dataset upload requires and submits the fixed project context", () => {
  assert.match(uploadPage, /URLSearchParams/);
  assert.match(uploadPage, /project_id/);
  assert.match(uploadPage, /getProject/);
  assert.match(uploadPage, /createDatasetForUpload\(candidateName,\s*project\.id,\s*workspaceId\)/);
  assert.match(uploadApi, /projectId:\s*number/);
  assert.match(uploadApi, /project_id:\s*projectId/);
  assert.match(client, /export function getProjects/);
  assert.match(client, /export function createProject/);
});

async function openClassChips(t, datasets, getProjectClassImageCounts) {
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: { items: [{ ...project, datasets, dataset_count: datasets.length }] },
    getProjectClassImageCounts,
  });
  const chips = () => textOf(view.find(node => node.props.className === "project-class-image-list"));
  const click = label => {
    view.find(node => node.props["aria-label"] === label).props.onClick();
    view.render();
  };
  const countCalls = () => view.context.calls.filter(([name]) => name === "getProjectClassImageCounts");
  click("도로 프로젝트 펼치기");
  return { view, chips, click, countCalls };
}

test("class chips show names alone until datasets are checked, then each class gets its image count", async t => {
  const { view, chips, click, countCalls } = await openClassChips(t, [dataset], {
    items: [{ class_id: 0, image_count: 7 }],
  });
  assert.deepEqual(countCalls().map(call => call.slice(1, 3)), [[31, [91]]]);
  await view.flush();
  assert.equal(chips(), "표지판");

  click("합친 데이터 선택");
  assert.equal(chips(), "표지판7장");
  click("합친 데이터 선택");
  assert.equal(chips(), "표지판");
  assert.equal(countCalls().length, 1);
});

test("checking during prefetch shares the request and missing classes show zero", async t => {
  let finish;
  const { view, chips, click, countCalls } = await openClassChips(t, [dataset], () =>
    new Promise(resolve => { finish = resolve; }));
  click("합친 데이터 선택");
  assert.equal(chips(), "표지판");
  finish({ items: [] });
  await view.flush();
  assert.equal(chips(), "표지판0장");
  assert.equal(countCalls().length, 1);
});

test("an expired prefetch is discarded and checking fetches fresh counts immediately", async t => {
  let count = 1;
  const { view, chips, click, countCalls } = await openClassChips(t, [dataset], () => ({
    items: [{ class_id: 0, image_count: count++ }],
  }));
  await view.flush();
  [...view.context.timers.values()].find(timer => timer.delay === 5000).fire();
  await view.flush();
  click("합친 데이터 선택");
  assert.equal(countCalls().length, 2);
  assert.equal(chips(), "표지판");
  await view.flush();
  assert.equal(chips(), "표지판2장");
});

test("prefetch errors stay hidden and an explicit selection retries and reports failure", async t => {
  const { view, chips, click, countCalls } = await openClassChips(t, [dataset], () => { throw Error("offline"); });
  await view.flush();
  assert.equal(chips(), "표지판");
  click("합친 데이터 선택");
  assert.equal(countCalls().length, 2);
  await view.flush();
  assert.equal(chips(), "표지판클래스 이미지 수를 불러오지 못했습니다.");
  click("합친 데이터 선택");
  assert.equal(chips(), "표지판");
});

test("multiple datasets fetch on check and a late response cannot replace the new selection", async t => {
  let finish;
  const other = { ...dataset, id: 92, name: "다른 데이터" };
  const { view, chips, click, countCalls } = await openClassChips(t, [dataset, other], (_, ids) =>
    ids.length === 1 ? new Promise(resolve => { finish = resolve; }) : { items: [{ class_id: 0, image_count: 10 }] });
  assert.equal(countCalls().length, 0);
  click("합친 데이터 선택");
  assert.equal(countCalls().length, 1);
  click("다른 데이터 선택");
  assert.deepEqual(countCalls().map(call => call[2]), [[91], [91, 92]]);
  assert.equal(countCalls()[0][3].aborted, true);
  await view.flush();
  assert.equal(chips(), "표지판10장");
  finish({ items: [{ class_id: 0, image_count: 1 }] });
  await view.flush();
  assert.equal(chips(), "표지판10장");
});

test("a merged dataset with selectable sources only requests the checked IDs", async t => {
  const source = { ...dataset, id: 90, name: "원본", is_merged: false };
  const merged = { ...dataset, source_datasets: [source] };
  const { click, countCalls } = await openClassChips(t, [merged], { items: [] });
  click("합친 데이터 원본 데이터셋 펼치기");
  assert.equal(countCalls().length, 0);
  click("원본 선택");
  assert.deepEqual(countCalls().map(call => call[2]), [[90]]);
});

test("selecting over 200 datasets appends the limit message without requesting counts", async t => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ ...dataset, id: i + 1 }));
  const { chips, click, countCalls } = await openClassChips(t, rows, { items: [] });
  click("도로 프로젝트 데이터셋 전체 선택");
  assert.equal(chips(), "표지판클래스 집계는 데이터셋을 최대 200개까지 선택할 수 있습니다.");
  assert.equal(countCalls().length, 0);
});
