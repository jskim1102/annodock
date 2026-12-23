import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const projectsPage = await readFile(
  new URL("../src/pages/ProjectsPage.tsx", import.meta.url),
  "utf8",
);
const newProjectDialog = await readFile(
  new URL("../src/components/NewProjectDialog.tsx", import.meta.url),
  "utf8",
);

test("project and dataset dialogs share focus, Escape and backdrop handling", async () => {
  const dialog = await readFile(new URL("../src/hooks/useDialog.ts", import.meta.url), "utf8");
  assert.equal(projectsPage.match(/useDialog\(inputRef, busy, onClose\)/g).length, 2);
  assert.equal(projectsPage.match(/useDialog\(cancelRef, busy, onClose\)/g).length, 3);
  assert.match(dialog, /target\?\.focus\(\);[\s\S]*?target\.select\(\);[\s\S]*?\}, \[initialFocus\]\);/);
});

test("new-project focus is mount-only and Escape remains subscribed to onClose", () => {
  assert.match(newProjectDialog, /nameRef\.current\?\.focus\(\);\s*\}, \[\]\);/);
  assert.match(
    newProjectDialog,
    /window\.addEventListener\("keydown", onKeyDown\)[\s\S]*?\}, \[onClose\]\);/,
  );
});

// 5차 (규칙 검사): 창이 열린 동안 Tab 은 창 안에서 돌고, 닫히면 연 단추로 돌아간다 (새 팀 만들기 창과 같은 방식)
test("new-project Tab stays inside the dialog and closing returns focus to the opener", () => {
  assert.match(newProjectDialog, /const opener = document\.activeElement[\s\S]*?return \(\) => opener\?\.focus\(\);\s*\}, \[\]\);/);
  assert.match(newProjectDialog, /if \(event\.key !== "Tab"\) return;[\s\S]*?dialogRef\.current\?\.querySelectorAll[\s\S]*?last\?\.focus\(\)[\s\S]*?first\?\.focus\(\)/);
  assert.match(newProjectDialog, /<section\s+ref=\{dialogRef\}/);
});
