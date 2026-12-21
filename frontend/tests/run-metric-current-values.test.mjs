import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

async function loadRunMetricChart() {
  const source = await readFile(
    new URL("../src/utils/runMetricChart.ts", import.meta.url),
    "utf8",
  );
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);
}

const runDetailPage = await readFile(
  new URL("../src/pages/RunDetailPage.tsx", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("current values use the last finite metric and a stable four-decimal format", async () => {
  const { formatMetricValue, latestMetricValue } = await loadRunMetricChart();
  const metrics = [
    { box_loss: 0.81234 },
    { box_loss: null },
    { box_loss: Number.NaN },
  ];

  assert.equal(latestMetricValue(metrics, "box_loss"), 0.81234);
  assert.equal(latestMetricValue(metrics, "cls_loss"), null);
  assert.equal(formatMetricValue(0.81234), "0.8123");
  assert.equal(formatMetricValue(0), "0.0000");
});

test("nearby current values are separated without leaving the chart", async () => {
  const { positionMetricValueLabels } = await loadRunMetricChart();
  const positioned = positionMetricValueLabels([
    { key: "box", y: 50 },
    { key: "cls", y: 52 },
    { key: "dfl", y: 54 },
  ], 10, 110, 12);
  const sorted = positioned.toSorted((left, right) => left.labelY - right.labelY);

  assert.ok(sorted[0].labelY >= 10);
  assert.ok(sorted.at(-1).labelY <= 110);
  assert.ok(sorted[1].labelY - sorted[0].labelY >= 12);
  assert.ok(sorted[2].labelY - sorted[1].labelY >= 12);
});

test("metric cards expose a title, explanation, legend, and latest values", () => {
  assert.match(runDetailPage, /Training loss by epoch/);
  assert.match(runDetailPage, /Validation mAP by epoch/);
  assert.match(runDetailPage, /className="chart-legend"/);
  assert.match(runDetailPage, /aria-label="최신 측정값"/);
  assert.match(runDetailPage, /className="chart-latest-value"/);
  assert.match(runDetailPage, /formatMetricValue\(currentValue\)/);
});

test("each metric line renders axes, its latest point, and a right-edge value badge", () => {
  assert.match(runDetailPage, /const CHART_PLOT_LEFT = 44;/);
  assert.match(runDetailPage, /const CHART_PLOT_RIGHT = 584;/);
  assert.match(runDetailPage, /const CHART_VIEW_WIDTH = 600;/);
  assert.match(runDetailPage, /viewBox="0 0 600 218"/);
  assert.match(runDetailPage, /className="chart-grid-line"/);
  assert.match(runDetailPage, /className="chart-axis-label"/);
  assert.match(runDetailPage, /className="chart-current-point"/);
  assert.match(runDetailPage, /className="chart-current-badge"/);
  assert.match(runDetailPage, /className="chart-current-value"/);
  assert.match(runDetailPage, /fill=\{line\.color\}/);
  assert.match(runDetailPage, /formatMetricValue\(current\.value\)/);
});

test("chart hierarchy and current value badges remain visually distinct", () => {
  assert.match(runDetailPage, /className="card card-pad chart-card"/);
  assert.match(appCss, /\.chart-legend\s*\{[^}]*justify-content:\s*end/);
  assert.match(appCss, /\.metric-chart\s*\{[^}]*var\(--font-num\)/);
  assert.match(appCss, /\.metric-chart polyline\s*\{[^}]*stroke-width:\s*2\.15/);
  assert.match(appCss, /\.chart-grid-line\s*\{[^}]*stroke:\s*var\(--color-line\)/);
  assert.match(runDetailPage, /className="metric-chart"[^>]*tabIndex=\{0\}/);
  assert.match(appCss, /\.metric-chart:not\(:hover\):not\(:focus-visible\) \.chart-current-point ~ \*/);
  assert.match(appCss, /\.chart-current-badge\s*\{[^}]*fill:\s*var\(--color-card\)/);
  assert.match(appCss, /\.chart-current-value\s*\{[^}]*font-size:\s*12px/);
});
