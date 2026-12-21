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

// v3: the open project's class chips sit on its row, right before the dataset button.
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
  assert.match(headerMarkup, /project-class-chips[\s\S]*class-image-count[\s\S]*dataset-actions[\s\S]*데이터셋/);
  assert.doesNotMatch(headerMarkup, /AI 학습/);
  assert.doesNotMatch(bodyMarkup, /class-image-count|dataset-actions/);
  assert.doesNotMatch(projectsPage, /project-class-summary-row/);
  assert.doesNotMatch(projectsPage, /project-selection-summary/);
  assert.match(
    appCss,
    /\.project-card-header\s*\{[^}]*(?:display:\s*flex|display:\s*grid);/,
  );
  assert.match(appCss, /\.project-card-header\s+\.dataset-actions\s*\{[^}]*margin-left:\s*auto;/);
});

test("the chip strip presents the class names without a section title or totals", () => {
  const summaryStart = projectsPage.indexOf('className="project-class-chips"');
  const summaryEnd = projectsPage.indexOf('<span className="dataset-actions">', summaryStart);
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
