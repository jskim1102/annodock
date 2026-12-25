import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
const pages = await Promise.all(["MarketPage", "LabelingMarketPage", "MarketImportPage"]
  .map(name => read(`../src/pages/${name}.tsx`)));
const appCss = await read("../src/styles/app.css");

test("market screens share the app heading, content width and filters", () => {
  for (const page of pages) {
    assert.match(page, /<header className="page-head">\s*<div>\s*<p className="kicker" aria-hidden="true">[^<]+<\/p>\s*<h1>/);
  }
  assert.match(pages[0], /className="list-filter market-filter"/);
  assert.doesNotMatch(appCss, /\.market(-import)?-page\s*\{[^}]*max-width/);
});

test("workspace lists keep the same heading rows and toolbar dimensions", async () => {
  for (const page of ["ProjectsPage", "RunsPage", "MembersPage", "MarketPage", "LabelingMarketPage"]) {
    const source = await read(`../src/pages/${page}.tsx`);
    assert.match(source, /mainClassName="workspace-list\b/);
    assert.match(source, /<header className="page-head">\s*<div>\s*<p className="kicker"[^>]*>[^<]+<\/p>\s*<h1>[^<]+<\/h1>\s*<p className="page-head-sub"/);
  }
  assert.match(appCss, /\.members-card-head,\s*\.runs-toolbar,\s*\.project-toolbar\s*\{[^}]*min-height:\s*79px/);
  assert.doesNotMatch(appCss, /\.members-page\s*\{[^}]*max-width/);
});

// 2026-12-21 사용자 "격자 다시 보이게": 배경 격자 · 빛은 어느 화면에서도 끄지 않는다 (base.css body::before · ::after).
test("no screen hides the page grid and glow; these screens use a flat primary button", async () => {
  const baseCss = await read("../src/styles/base.css");
  assert.match(baseCss, /body::after \{[^}]*var\(--color-grid\)[^}]*background-size: 48px 48px;/);
  for (const css of [appCss, baseCss]) {
    assert.doesNotMatch(css, /body[^{}]*::(?:before|after)[^{}]*\{[^}]*display:\s*none/);
  }
  const scope = String.raw`body:has\(\.projects-page, \.market-page, \.market-import-page\)`;
  assert.match(appCss, new RegExp(`${scope} \\.btn-primary:not\\(:disabled\\) \\{\\s*background: var\\(--color-accent\\);\\s*box-shadow: none;`));
});

test("market headings and values use the same weight steps as the project list", () => {
  for (const [selector, weight] of [
    [String.raw`\.market-item h3`, 700], [String.raw`\.studio-item h3`, 700], [String.raw`\.market-import-item-body h2`, 700],
    [String.raw`\.market-item-meta b`, 650],
  ]) {
    assert.match(appCss, new RegExp(`${selector} \\{[^}]*font-weight: ${weight};`), selector);
  }
});

test("the trial preview and controls fill the same grid row in both modes", () => {
  assert.match(appCss, /\.market-test-page \.market-import\s*\{[^}]*align-items:\s*stretch;/);
  assert.match(appCss, /\.market-test-page \.market-import-item-body\s*\{[^}]*flex-grow:\s*1;/);
  assert.match(appCss, /\.market-test-page \.trial-choices\s*\{[^}]*flex-grow:\s*1;/);
});
