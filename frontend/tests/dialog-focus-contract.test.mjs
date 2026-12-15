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
  assert.equal(projectsPage.match(/useDialog\(inputRef, busy, onClose\)/g).length, 3);
  assert.equal(projectsPage.match(/useDialog\(cancelRef, busy, onClose\)/g).length, 2);
  assert.match(dialog, /target\?\.focus\(\);[\s\S]*?target\.select\(\);[\s\S]*?\}, \[initialFocus\]\);/);
});

test("new-project focus is mount-only and Escape remains subscribed to onClose", () => {
  assert.match(newProjectDialog, /nameRef\.current\?\.focus\(\);\s*\}, \[\]\);/);
  assert.match(
    newProjectDialog,
    /window\.addEventListener\("keydown", onKeyDown\)[\s\S]*?\}, \[onClose\]\);/,
  );
});
