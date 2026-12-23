import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

import ts from "typescript";

const selectMenu = await readFile(
  new URL("../src/components/SelectMenu.tsx", import.meta.url),
  "utf8",
).catch(() => "");
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);
const componentSources = await Promise.all([
  "../src/pages/TrainPage.tsx",
  "../src/pages/ProjectsPage.tsx",
  "../src/pages/RunDetailPage.tsx",
  "../src/components/NewProjectDialog.tsx",
].map((path) => readFile(new URL(path, import.meta.url), "utf8")));

test("all dropdown selections use the shared custom menu instead of native select popovers", () => {
  assert.ok(selectMenu, "SelectMenu.tsx must exist");
  for (const source of componentSources) {
    assert.doesNotMatch(source, /<select\b/);
  }
  assert.equal(
    componentSources.reduce((count, source) => count + (source.match(/<SelectMenu\b/g)?.length ?? 0), 0),
    6,  // 학습 설정 4개, 프로젝트 정렬, 이동할 팀
  );
});

test("the shared selection trigger and options expose an accessible listbox contract", () => {
  assert.match(selectMenu, /aria-haspopup="listbox"/);
  assert.match(selectMenu, /aria-expanded=\{open\}/);
  assert.match(selectMenu, /aria-controls=\{listboxId\}/);
  assert.match(selectMenu, /role="listbox"/);
  assert.match(selectMenu, /role="option"/);
  assert.match(selectMenu, /aria-selected=\{option\.value === selectedValue\}/);
  assert.match(selectMenu, /event\.key === "Escape"/);
  assert.match(selectMenu, /event\.key === "ArrowDown"/);
  assert.match(selectMenu, /event\.key === "ArrowUp"/);
  assert.match(selectMenu, /pointerdown/);
});

test("the custom popover follows the existing row-menu visual language", () => {
  const popoverRule = appCss.match(/\.select-menu-popover\s*\{([^}]*)\}/)?.[1] ?? "";
  const optionRule = appCss.match(/\.select-menu-option\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(popoverRule, /background:\s*var\(--color-bg\)/);
  assert.match(popoverRule, /border:\s*1px solid var\(--color-divider\)/);
  assert.match(popoverRule, /border-radius:\s*var\(--radius-md\)/);
  assert.match(popoverRule, /box-shadow:\s*var\(--shadow-md\)/);
  assert.match(optionRule, /background:\s*transparent/);
  assert.match(optionRule, /text-align:\s*left/);
});

test("the class mapping table and team picker float their menus over the scroll box", async () => {
  const panel = await readFile(
    new URL("../src/components/ClassConflictResolutionPanel.tsx", import.meta.url),
    "utf8",
  );
  assert.match(panel, /^\s+floating$/m);
  const projects = componentSources[1];
  assert.match(projects, /<SelectMenu\s+id="transfer-team"[^>]*\bfloating\b/);
  for (const source of componentSources) {
    if (source === projects) {
      assert.equal(source.match(/\bfloating\b/g)?.length, 1);
      continue;
    }
    assert.doesNotMatch(source, /\bfloating\b/);
  }
  assert.match(
    selectMenu,
    /if \(floating\) \{\s*window\.addEventListener\("scroll", closeFloating, true\);\s*window\.addEventListener\("resize", closeFloating\);/,
  );
});

test("a floating menu opens below its trigger and flips up when the space below is short", () => {
  const { outputText } = ts.transpileModule(selectMenu, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const nodeRequire = createRequire(import.meta.url);
  const exports = {};
  new Function("require", "exports", outputText)(
    (name) => (name === "./Icon" ? {} : nodeRequire(name)),
    exports,
  );
  const trigger = (top) => ({ top, bottom: top + 32, left: 40, width: 300 });
  const base = { position: "fixed", left: 40, width: 300, overscrollBehavior: "contain" };

  assert.deepEqual(exports.floatingPlace(trigger(100), 800), { ...base, maxHeight: 320, top: 136 });
  assert.deepEqual(
    exports.floatingPlace(trigger(700), 800),
    { ...base, maxHeight: 320, top: "auto", bottom: 104 },
  );
  // 위아래 모두 짧으면 넓은 쪽으로, 그 자리만큼만 — 화면 밖으로 나가지 않는다
  assert.deepEqual(
    exports.floatingPlace(trigger(200), 380),
    { ...base, maxHeight: 192, top: "auto", bottom: 184 },
  );
});
