import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

async function loadProjectSummary() {
  const source = await readFile(
    new URL("../src/utils/projectSummary.ts", import.meta.url),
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

const progress = (unlabeled, in_progress, labeled, confirmed = false) => ({
  progress: { total: unlabeled + in_progress + labeled, unlabeled, in_progress, labeled },
  labeling_confirmed_at: confirmed ? "2026-12-23T00:00:00Z" : null,
});

test("only explicit confirmations determine status, independently of image progress", async () => {
  const { getProjectSummary, getProjectLabelState, getProjectProgress, isDatasetLabelingDone, matchesProjectStatus } = await loadProjectSummary();
  const empty = { datasets: [] };
  const partial = { datasets: [progress(0, 0, 5, true), progress(1, 3, 6, true)] };
  const incomplete = [
    { datasets: [progress(0, 0, 0)] },
    { datasets: [progress(10, 0, 0)] },
    { datasets: [progress(0, 4, 6)] },
    { datasets: [progress(0, 0, 7, true), progress(0, 0, 3)] },
    { datasets: [progress(0, 0, 7, true), progress(0, 0, 0)] },
  ];
  const done = [
    partial,
    { datasets: [progress(10, 0, 0, true)] },
    { datasets: [progress(0, 0, 0, true)] },
    { datasets: [progress(0, 0, 7, true), progress(0, 0, 3, true)] },
  ];

  assert.deepEqual(getProjectProgress(partial), { total: 15, unlabeled: 1, in_progress: 3, labeled: 11 });
  assert.equal(isDatasetLabelingDone(progress(0, 0, 7)), false);
  assert.equal(isDatasetLabelingDone(progress(1, 3, 6, true)), true);
  for (const [state, rows] of Object.entries({ empty: [empty], incomplete, done })) {
    for (const row of rows) {
      assert.equal(getProjectLabelState(row), state);
      assert.equal(matchesProjectStatus(row, "total"), true);
      assert.equal(matchesProjectStatus(row, "empty"), state === "empty");
      assert.equal(matchesProjectStatus(row, "incomplete"), state === "incomplete");
      assert.equal(matchesProjectStatus(row, "done"), state === "done");
    }
  }
  assert.deepEqual(getProjectSummary([empty, ...incomplete, ...done]), { total: 10, empty: 1, incomplete: 5, done: 4 });
});
