import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import ts from "typescript";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
const { readThemeChoice, themeChoiceAfterToggle } = await import(`data:text/javascript;base64,${Buffer.from(
  ts.transpileModule(await read("../src/utils/themeChoice.ts"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText,
).toString("base64")}`);

// 2026-12-21 사용자: 시스템(브라우저)이 다크면 앱의 다크 테마가 떠야 한다 — 고른 값이 없으면 시스템을 따른다.
test("without a choice the theme follows the system; an old auto-written light is not a choice", () => {
  assert.equal(readThemeChoice(null, null), null);
  assert.equal(readThemeChoice(null, "light"), null);
  assert.equal(readThemeChoice(null, "dark"), "dark");
  assert.equal(readThemeChoice("light", "dark"), "light");
  assert.equal(readThemeChoice("dark", null), "dark");
  // 단추로 시스템과 같게 돌려놓은 뒤에는 예전 값도 보지 않는다
  assert.equal(readThemeChoice("system", "dark"), null);
});

test("toggling to the system's theme clears the choice; toggling away from it keeps one", () => {
  assert.equal(themeChoiceAfterToggle("dark", "dark"), "light");
  assert.equal(themeChoiceAfterToggle("light", "dark"), null);
  assert.equal(themeChoiceAfterToggle("light", "light"), "dark");
  assert.equal(themeChoiceAfterToggle("dark", "light"), null);
});

test("the first paint matches the app theme before stylesheets and modules load", async () => {
  const html = await read("../index.html");
  const head = html.slice(0, html.indexOf('<link rel="stylesheet"'));
  const script = head.match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const system of ["dark", "light"]) {
    for (const [choice, legacy] of [[null, null], [null, "light"], [null, "dark"], ["system", "dark"], ["light", "dark"], ["dark", null]]) {
      const dataset = {};
      const values = { "annodock:theme-choice": choice, "deeplabel:theme": legacy };
      runInNewContext(script, {
        document: { documentElement: { dataset } },
        window: { matchMedia: () => ({ matches: system === "dark" }) },
        localStorage: { getItem: key => values[key] ?? null },
      });
      assert.equal(dataset.theme ?? "light", readThemeChoice(choice, legacy) ?? system);
    }
  }
});

test("the provider follows prefers-color-scheme live and each theme declares its own color scheme", async () => {
  const theme = await read("../src/theme.tsx");
  const tokens = await read("../src/styles/tokens.css");
  assert.match(theme, /const theme = choice \?\? system;/);
  assert.match(theme, /matchMedia\(DARK_QUERY\)[\s\S]*addEventListener\("change", follow\)/);
  // 그리기 전에 한 번 적용한다
  assert.match(theme, /\napplyTheme\(storedChoice\(\) \?\? systemTheme\(\)\);\n/);
  assert.match(tokens, /:root \{[^}]*color-scheme: only light;/);
  assert.match(tokens, /\[data-theme="dark"\] \{\s*color-scheme: dark;/);
  assert.match(await read("../index.html"), /<meta name="color-scheme" content="light dark" \/>/);
});
