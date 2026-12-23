import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

async function load(file, dependencies = {}, extra = "") {
  const source = await readFile(new URL("../src/" + file, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  new Function("require", "exports", outputText)(name => dependencies[name], exports);
  return exports;
}

test("review matches sparse class IDs to names and colors, including zero and legacy boxes", async () => {
  const { ReviewImage } = await load("pages/AutoLabelReview.tsx", {
    "react/jsx-runtime": jsx, react: { ...React, useLayoutEffect: React.useEffect },
    "../utils/classColors": await load("utils/classColors.ts"),
  }, "\nexport { ReviewImage };");
  const job = {
    frames: [{ filename: "a.jpg", width: 800, height: 600 }], cursor: 0, model_class_id: 8,
    model_classes: [{ class_id: 8, name: "boat" }, { class_id: 0, name: "person" }],
  };
  const box = { cx: .5, cy: .5, w: .2, h: .2, confidence: .9 };
  const render = (job, boxes) => renderToStaticMarkup(React.createElement(ReviewImage, { job, src: "a.jpg", boxes, zoom: 1 }));
  const html = render(job, [{ ...box, class_id: 0 }, { ...box, class_id: 8 }]);
  assert.match(html, /border-color:#f59e0b[^>]*><span[^>]*background-color:#f59e0b[^>]*>person 0\.90/);
  assert.match(html, /border-color:#ef4444[^>]*><span[^>]*background-color:#ef4444[^>]*>boat 0\.90/);
  assert.match(render({ ...job, model_classes: job.model_classes.slice(0, 1) }, [box]), />boat 0\.90</);
});
