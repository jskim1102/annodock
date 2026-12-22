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

const progress = (unlabeled, in_progress, labeled) => ({
  progress: { total: unlabeled + in_progress + labeled, unlabeled, in_progress, labeled },
});

// 2026-12-21: 구분은 업로드 상태가 아니라 프로젝트 안 이미지의 라벨링 상태다.
test("project summary groups projects by the labelling state of their images", async () => {
  const { getProjectSummary, getProjectLabelState, getProjectProgress, matchesProjectStatus } = await loadProjectSummary();
  const empty = { datasets: [] };
  const noImages = { datasets: [progress(0, 0, 0)] };
  const untouched = { datasets: [progress(10, 0, 0)] };
  // 손대지 않은 이미지가 하나라도 있으면 라벨링 필요 — 데이터셋을 합쳐서 본다
  const partly = { datasets: [progress(0, 0, 5), progress(1, 3, 6)] };
  const working = { datasets: [progress(0, 4, 6)] };
  const done = { datasets: [progress(0, 0, 7), progress(0, 0, 3)] };

  assert.deepEqual(getProjectProgress(partly), { total: 15, unlabeled: 1, in_progress: 3, labeled: 11 });
  assert.deepEqual(
    [empty, noImages, untouched, partly, working, done].map(row => getProjectLabelState(getProjectProgress(row))),
    [null, null, "needsLabeling", "needsLabeling", "working", "done"],
  );
  assert.deepEqual(getProjectSummary([empty, noImages, untouched, partly, working, done]), {
    total: 6,
    needsLabeling: 2,
    working: 1,
    done: 1,
  });
  // 이미지가 없는 프로젝트는 전체에만 든다
  assert.equal(matchesProjectStatus(empty, "total"), true);
  for (const status of ["needsLabeling", "working", "done"]) assert.equal(matchesProjectStatus(empty, status), false);
});
