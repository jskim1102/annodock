import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const projectsPage = await readFile(
  new URL("../src/pages/ProjectsPage.tsx", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

// 2026-12-21: 줄 오른쪽은 데이터셋 추가(접힌 줄, 마우스 · 초점이 올 때만) 또는 클래스 칩(펼친 줄) → 진행 → 메뉴 순서다.
// 펼친 프로젝트의 데이터셋 추가는 표 머리 오른쪽에 있다.
test("project actions and class chips stay in the card header; the body holds only datasets", () => {
  const headerStart = projectsPage.indexOf('<header className="project-card-header">');
  const headerEnd = projectsPage.indexOf("</header>", headerStart);
  const bodyStart = projectsPage.indexOf('className="project-card-body"', headerEnd);
  const tableStart = projectsPage.indexOf('<table className="project-dataset-table">', bodyStart);
  const headerMarkup = projectsPage.slice(headerStart, headerEnd);
  const bodyMarkup = projectsPage.slice(bodyStart, tableStart);

  assert.notEqual(headerStart, -1);
  assert.notEqual(headerEnd, -1);
  assert.notEqual(bodyStart, -1);
  assert.notEqual(tableStart, -1);
  assert.match(headerMarkup, /\{isExpanded \? null : <span className="dataset-actions">\{addDataset\}<\/span>\}[\s\S]*project-class-chips[\s\S]*class-image-count[\s\S]*project-progress[\s\S]*ProjectRowMenu/);
  assert.match(projectsPage, /<th scope="col" className="dataset-menu-cell"><span className="sr-only">작업<\/span>\{addDataset\}<\/th>/);
  assert.match(projectsPage, /className="project-empty-child">데이터셋이 없습니다\.\{addDataset\}</);
  assert.doesNotMatch(headerMarkup, /AI 학습/);
  assert.doesNotMatch(bodyMarkup, /class-image-count|dataset-actions/);
  assert.doesNotMatch(projectsPage, /project-class-summary-row/);
  assert.doesNotMatch(projectsPage, /project-selection-summary/);
  assert.match(
    appCss,
    /\.project-card-header\s*\{[^}]*(?:display:\s*flex|display:\s*grid);/,
  );
  assert.match(appCss, /\.project-card-header\s+\.dataset-actions\s*\{[^}]*margin-left:\s*auto;/);
  // 숨겨 둔 단추는 줄에 마우스 · 키보드 초점이 오면 보이고, 빈 프로젝트와 터치 화면에서는 늘 보인다
  assert.match(appCss, /\.project-card-header\s+\.dataset-actions\s*\{[^}]*opacity:\s*0;/);
  assert.match(appCss, /\.project-card-header:hover \.dataset-actions,\s*\.project-card-header:focus-within \.dataset-actions,\s*\.project-card\.is-empty \.dataset-actions\s*\{\s*opacity:\s*1;/);
  assert.match(appCss, /@media \(hover: none\)\s*\{\s*\.project-card-header \.dataset-actions\s*\{\s*opacity:\s*1;/);
  assert.match(projectsPage, /const addDataset = canUpload \? \([\s\S]*?aria-label=\{`\$\{project\.name\}에 데이터셋 추가`\}[\s\S]*?데이터셋 추가<\/a>\s*\) : null;/);
});

test("the chip strip presents the class names without a section title or totals", () => {
  const summaryStart = projectsPage.indexOf('className="project-class-chips"');
  const summaryEnd = projectsPage.indexOf('<div className="project-progress">', summaryStart);
  const summaryMarkup = projectsPage.slice(summaryStart, summaryEnd);

  assert.notEqual(summaryStart, -1);
  assert.notEqual(summaryEnd, -1);
  assert.match(summaryMarkup, /project\.classes\.map/);
  assert.doesNotMatch(summaryMarkup, /is-total|전체 이미지/);
  assert.doesNotMatch(summaryMarkup, /클래스별 이미지/);
  assert.doesNotMatch(summaryMarkup, /className="project-selection-metric"/);
  assert.doesNotMatch(appCss, /\.project-selection-summary/);
  assert.doesNotMatch(appCss, /\.project-selection-metric/);
});
