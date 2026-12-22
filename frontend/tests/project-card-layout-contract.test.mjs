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

test("projects render as expandable cards with metadata and header actions", () => {
  assert.match(projectsPage, /className="project-card-list"/);
  assert.match(
    projectsPage,
    /<article[\s\S]*?project-card[\s\S]*?is-expanded[\s\S]*?aria-labelledby=\{`project-title-\$\{project\.id\}`\}/,
  );

  const headerStart = projectsPage.indexOf('<header className="project-card-header">');
  const headerEnd = projectsPage.indexOf("</header>", headerStart);
  const headerMarkup = projectsPage.slice(headerStart, headerEnd);

  assert.notEqual(headerStart, -1);
  assert.notEqual(headerEnd, -1);
  assert.match(headerMarkup, /id=\{`project-title-\$\{project\.id\}`\}/);
  assert.match(headerMarkup, /className="project-card-meta"/);
  assert.match(headerMarkup, /데이터셋/);
  assert.match(headerMarkup, /project\.dataset_count\.toLocaleString\(\)/);
  assert.match(headerMarkup, /이미지/);
  assert.match(headerMarkup, /project\.image_count\.toLocaleString\(\)/);
  // 이미지 수 다음은 날짜 — 클래스 수 · 라벨 유형(박스 · 객체 탐지)은 줄에 보이지 않고, 날짜 앞에 "생성" 을 붙이지 않는다 (2026-12-21 사용자)
  assert.match(
    headerMarkup,
    /project\.image_count\.toLocaleString\(\)\}<\/span>\s*<span aria-hidden="true">·<\/span>\s*<span><time/,
  );
  const meta = headerMarkup.match(/<p className="project-card-meta">[\s\S]*?<\/p>/)[0];
  assert.doesNotMatch(meta, /class_count|생성|label_type|객체 탐지|세그멘테이션/);
  assert.match(headerMarkup, /dateLabel\(project\.created_at\)/);
  assert.doesNotMatch(headerMarkup, /AI 학습|\/train/);
  assert.match(headerMarkup, /dataset-actions">\{addDataset\}/);
});

test("the expansion toggle and card body have a labelled ARIA relationship", () => {
  assert.match(projectsPage, /aria-expanded=\{isExpanded\}/);
  assert.match(projectsPage, /aria-controls=\{`project-details-\$\{project\.id\}`\}/);
  assert.match(
    projectsPage,
    /id=\{`project-details-\$\{project\.id\}`\}[\s\S]*?className="project-card-body"[\s\S]*?aria-labelledby=\{`project-title-\$\{project\.id\}`\}/,
  );
});

test("expanded project cards contain chips and a nested dataset table", () => {
  assert.match(projectsPage, /className="project-class-chips"/);
  assert.match(projectsPage, /className="class-image-count"/);
  assert.doesNotMatch(projectsPage, /class-image-count is-total|>전체 이미지</);
  assert.doesNotMatch(projectsPage, /클래스별 이미지/);

  assert.match(projectsPage, /<table className="project-dataset-table">/);
  assert.match(projectsPage, /<thead>[\s\S]*?<tbody>/);
  assert.match(projectsPage, /aria-label=\{`\$\{project\.name\} 데이터셋 전체 선택`\}/);
  for (const label of ["데이터셋", "용량", "라벨링 진행"]) {
    assert.match(projectsPage, new RegExp(`>${label}<`));
  }
  assert.doesNotMatch(projectsPage, />검수 상태</);
  assert.match(projectsPage, /formatBytes\(dataset\.storage_bytes\)/);
  assert.match(projectsPage, /formatBytes\(source\.storage_bytes\)/);
  assert.match(projectsPage, /<span className="sr-only">작업<\/span>\{addDataset\}/);
  assert.match(projectsPage, /<tr className=\{`dataset-row/);
  assert.doesNotMatch(projectsPage, /<td colSpan=\{6\}>\s*<div className="dataset-row-content">/);
});

// 2026-12-21: 펼친 줄은 옅은 면 하나로만 구분한다 — 옆 강조선 · 그라데이션 없이, 데이터셋 표도 카드 속 카드가 아니다.
test("expanded cards are marked by one pale fill, with no side rule, gradient or nested card", () => {
  const listRule = appCss.match(/\.project-card-list\s*\{([^}]*)\}/)?.[1] ?? "";
  const groupRule = appCss.match(/\.project-card\s*\{([^}]*)\}/)?.[1] ?? "";
  const expandedHeaderRule = appCss.match(
    /\.project-card\.is-expanded\s*>\s*\.project-card-header\s*\{([^}]*)\}/,
  )?.[1] ?? "";

  assert.match(listRule, /gap:/);
  assert.match(groupRule, /border:/);
  assert.match(expandedHeaderRule, /background:\s*var\(--color-pale\);/);
  assert.doesNotMatch(expandedHeaderRule, /box-shadow|gradient|min-height/);
  assert.doesNotMatch(expandedHeaderRule, /#[0-9a-f]{3,8}|rgba?\(/i);
  assert.doesNotMatch(appCss, /\.dataset-row\.is-selected[^{]*\{[^}]*box-shadow/);
  const tableRule = appCss.match(/\.project-dataset-table\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(tableRule, /width:\s*100%;/);
  assert.doesNotMatch(tableRule, /border:|border-radius|background/);
  assert.match(appCss, /\.project-card-body\s*\{[^}]*padding:\s*0;/);
});
