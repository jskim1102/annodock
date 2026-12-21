import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

async function loadClassResolutionPreferences() {
  const source = await readFile(
    new URL("../src/utils/classResolutionPreferences.ts", import.meta.url),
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

const uploadPage = await readFile(
  new URL("../src/pages/UploadPage.tsx", import.meta.url),
  "utf8",
);
const uploadApi = await readFile(
  new URL("../src/api/upload.ts", import.meta.url),
  "utf8",
);
const client = await readFile(
  new URL("../src/api/client.ts", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

async function readResolutionPanel() {
  return readFile(
    new URL("../src/components/ClassConflictResolutionPanel.tsx", import.meta.url),
    "utf8",
  );
}

test("class conflicts pause the same upload job before dataset writes", () => {
  assert.match(client, /export type JobState =[\s\S]*"awaiting_class_resolution"/);
  assert.match(client, /export interface ClassResolutionPlan/);
  assert.match(client, /export function resolveJobClassConflicts/);
  assert.match(client, /`\/api\/jobs\/\$\{jobId\}\/class-resolution`/);
  assert.match(uploadApi, /job\.state === "awaiting_class_resolution"/);
  assert.match(uploadPage, /setPendingClassResolution\(terminal\.class_resolution\)/);
  assert.match(uploadPage, /terminal\.state === "awaiting_class_resolution"/);
  assert.match(uploadPage, /<ClassConflictResolutionPanel/);
  assert.match(uploadPage, /await resolveJobClassConflicts/);
  assert.match(uploadPage, /void startUpload\(\)/);

  const pauseIndex = uploadPage.indexOf(
    'while (terminal.state === "awaiting_class_resolution")',
  );
  const completionIndex = uploadPage.indexOf("datasetResultsByUnit[unit.key] = terminal.datasets;");
  assert.ok(pauseIndex >= 0 && pauseIndex < completionIndex);
  assert.match(uploadPage.slice(pauseIndex, completionIndex), /return;/);
  assert.doesNotMatch(uploadPage.slice(pauseIndex, completionIndex), /setDone\(true\)/);
});

const userCasePlan = {
  version: 2,
  revision: "classes",
  conflicts: [
    { key: "class:0", class_id: 0, source_path: "data.yaml", project_name: "person", uploaded_name: "0" },
    { key: "class:1", class_id: 1, source_path: "data.yaml", project_name: "full_body", uploaded_name: "1" },
  ],
  project_classes: [
    { class_id: 0, name: "person" },
    { class_id: 1, name: "full_body" },
    { class_id: 2, name: "upper_body" },
  ],
  mappings: [0, 1].map(id => ({
    key: `upload:${id}`, uploaded_class_id: id, uploaded_name: String(id), source_path: "data.yaml",
    default: { action: "map", project_class_id: id },
  })),
};
const selections = [
  { key: "upload:0", action: "drop" },
  { key: "upload:1", action: "map", project_class_id: 0 },
];

test("automatic choices require both full catalogs to match, independent of filename", async () => {
  const { rememberClassResolutions, resolutionsFromPreferences } = await loadClassResolutionPreferences();
  const preferences = rememberClassResolutions({}, userCasePlan, selections);
  const repeated = {
    ...userCasePlan, revision: "next",
    mappings: userCasePlan.mappings.map(row => ({ ...row, source_path: "next/data.yaml" })),
  };
  assert.deepEqual(resolutionsFromPreferences(repeated, preferences), selections);
  for (const change of [
    { mappings: repeated.mappings.slice(1) },
    { mappings: [repeated.mappings[0], { ...repeated.mappings[1], uploaded_name: "worker" }] },
    { mappings: [repeated.mappings[0], { ...repeated.mappings[1], uploaded_class_id: 4 }] },
    { project_classes: repeated.project_classes.slice(0, 2) },
    { project_classes: [...repeated.project_classes.slice(0, 2), { class_id: 2, name: "car" }] },
    { project_classes: [...repeated.project_classes.slice(0, 2), { class_id: 4, name: "upper_body" }] },
  ]) {
    assert.equal(resolutionsFromPreferences({ ...repeated, ...change }, preferences), null);
  }
});

test("legacy plans request a fresh plan without applying previous answers", async () => {
  const { rememberClassResolutions, resolutionsFromPreferences } = await loadClassResolutionPreferences();
  const preferences = rememberClassResolutions({}, userCasePlan, selections);
  const legacy = { revision: "old", conflicts: userCasePlan.conflicts };
  assert.deepEqual(resolutionsFromPreferences(legacy, preferences), []);
  const html = await renderResolutionPanel({ plan: legacy });
  assert.match(html, /클래스 목록 다시 불러오기/);
  assert.doesNotMatch(html, /use_upload|use_project/);
});

test("the upload loop automatically submits fully remembered conflicts", () => {
  assert.match(uploadPage, /const classResolutionPreferencesRef = useRef/);
  assert.match(uploadPage, /resolutionsFromPreferences\([\s\S]*terminal\.class_resolution/);
  assert.match(uploadPage, /while \(terminal\.state === "awaiting_class_resolution"\)/);
  assert.match(uploadPage, /await resolveJobClassConflicts\(activeJobId/);
  assert.match(uploadPage, /자동 적용/);
});

test("the inline resolver stays accessible and has no project renaming option", async () => {
  const panel = await readResolutionPanel();
  assert.doesNotMatch(panel, /use_upload|use_project|affectedDatasetCount|프로젝트 클래스명이 바뀌고/);
  assert.match(panel, /선택대로 업로드 계속/);
  assert.match(panel, /aria-live="polite"/);
  assert.match(panel, /role="alert"/);
  assert.match(panel, /\.focus\(\)/);
  assert.doesNotMatch(panel, /role="dialog"|aria-modal/);
});

test("class resolution UI follows the existing upload option-card tokens", () => {
  assert.match(appCss, /\.class-resolution-panel\s*\{/);
  assert.match(appCss, /\.class-resolution-option\s*\{/);
  assert.match(appCss, /\.class-resolution-option:has\(input:checked\)/);
  assert.match(appCss, /var\(--color-accent-weak\)/);
});

// ── 박스 프로젝트에 올라온 다각형을 박스로 바꿀지 묻기 (2026-12-07 사용자) ──

async function loadCommonJs(relativePath, requireModule) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  new Function("require", "exports", outputText)(requireModule, exports);
  return exports;
}

async function renderResolutionPanel(props) {
  const { createRequire } = await import("node:module");
  const nodeRequire = createRequire(import.meta.url);
  const React = nodeRequire("react");
  const preferences = await loadCommonJs(
    "../src/utils/classResolutionPreferences.ts",
    nodeRequire,
  );
  const boundaries = {
    "../api/client": {
      jobPolygonSamplePath: (jobId, revision) => `/api/jobs/${jobId}/polygon-sample?revision=${revision}`,
    },
    "../utils/classResolutionPreferences": preferences,
    "./AuthenticatedImage": {
      AuthenticatedImage: ({ resourcePath }) => React.createElement("img", { "data-resource": resourcePath }),
    },
    "./Icon": { Icon: ({ name }) => React.createElement("i", { "data-icon": name }) },
  };
  boundaries["./SelectMenu"] = await loadCommonJs(
    "../src/components/SelectMenu.tsx", (name) => boundaries[name] ?? nodeRequire(name),
  );
  const panel = await loadCommonJs(
    "../src/components/ClassConflictResolutionPanel.tsx",
    (name) => boundaries[name] ?? nodeRequire(name),
  );
  return nodeRequire("react-dom/server").renderToStaticMarkup(
    React.createElement(panel.ClassConflictResolutionPanel, {
      jobId: 7,
      initialChoices: {},
      initialPolygonChoice: null,
      busy: false,
      error: null,
      onSubmit() {},
      ...props,
    }),
  );
}

const polygonQuestion = {
  key: "polygon_conversion",
  objects: 6,
  files: 3,
  sample: {
    image_path: "frame.jpg",
    // 객체 둘 — 둘째는 조각이 둘이다
    objects: [
      [[0.25, 0.25, 0.75, 0.5, 0.5, 0.75]],
      [[0, 0, 0.125, 0, 0.125, 0.125], [0.5, 0.5, 1, 0.5, 1, 1]],
    ],
    has_image: true,
  },
};

test("the polygon question shows the same sample as polygons and as enclosing boxes", async () => {
  const html = await renderResolutionPanel({
    plan: { version: 2, revision: "r1", conflicts: [], polygon_conversion: polygonQuestion },
  });

  assert.match(html, /다각형 라벨 변환 확인이 필요합니다/);
  assert.match(html, /다각형 라벨을 박스로 변환할까요\?/);
  assert.match(html, /다각형 라벨 6개\s*\(라벨 파일 3개\)/);
  assert.match(html, /올린 라벨 \(다각형\)/);
  assert.match(html, /변환 후 \(박스\)/);
  // 같은 미리보기 그림 두 장 — 왼쪽은 올린 다각형, 오른쪽은 객체마다 조각 전부를 감싸는 박스
  assert.equal(html.match(/data-resource="\/api\/jobs\/7\/polygon-sample\?revision=r1"/g)?.length, 2);
  assert.equal(html.match(/<polygon /g)?.length, 3);
  assert.match(html, /<polygon points="0\.25,0\.25 0\.75,0\.5 0\.5,0\.75"/);
  assert.equal(html.match(/<rect /g)?.length, 2);
  assert.match(html, /<rect x="0\.25" y="0\.25" width="0\.5" height="0\.5"/);
  assert.match(html, /<rect x="0" y="0" width="1" height="1"/);
  // 기본값이 없다 — 고르기 전에는 계속할 수 없다
  assert.match(html, /value="convert"/);
  assert.match(html, /value="skip"/);
  assert.doesNotMatch(html, /checked=""/);
  assert.match(html, /<button class="btn btn-primary" type="submit" disabled="">선택대로 업로드 계속/);
  assert.doesNotMatch(html, /클래스 ID/);
});

test("the polygon question joins class questions and a remembered answer is preselected", async () => {
  const html = await renderResolutionPanel({
    plan: { ...userCasePlan, revision: "r2", polygon_conversion: polygonQuestion },
    initialPolygonChoice: "skip",
  });

  assert.match(html, /클래스 연결과 다각형 라벨 변환 확인이 필요합니다/);
  assert.match(html, /업로드 클래스 0 0 연결 대상/);
  assert.match(html, /name="polygon-conversion" checked="" value="skip"/);
  assert.doesNotMatch(html, /name="polygon-conversion" checked="" value="convert"/);
  assert.match(html, /<button class="btn btn-primary" type="submit">선택대로 업로드 계속/);
});

test("an answered polygon question and a missing preview are not asked or drawn again", async () => {
  const decided = await renderResolutionPanel({
    plan: {
      ...userCasePlan, revision: "r3",
      polygon_conversion: { ...polygonQuestion, decided: "skip" },
    },
  });
  assert.match(decided, /<h3[^>]*>클래스 연결 확인이 필요합니다/);
  assert.doesNotMatch(decided, /다각형 라벨을 박스로 변환할까요/);
  assert.match(decided, /<button class="btn btn-primary" type="submit">선택대로 업로드 계속/);

  const withoutImage = await renderResolutionPanel({
    plan: {
      version: 2, revision: "r4",
      conflicts: [],
      polygon_conversion: {
        ...polygonQuestion,
        sample: { ...polygonQuestion.sample, has_image: false },
      },
    },
  });
  assert.doesNotMatch(withoutImage, /data-resource/);
  assert.equal(withoutImage.match(/polygon-sample-blank/g)?.length, 2);
  assert.equal(withoutImage.match(/<polygon /g)?.length, 3);

  const withoutSample = await renderResolutionPanel({
    plan: {
      version: 2, revision: "r5",
      conflicts: [],
      polygon_conversion: { key: "polygon_conversion", objects: 1, files: 1 },
    },
  });
  assert.match(withoutSample, /다각형 라벨을 박스로 변환할까요\?/);
  assert.doesNotMatch(withoutSample, /polygon-conversion-samples/);
});

test("the polygon answer is remembered for the rest of the upload", async () => {
  const {
    rememberClassResolutions,
    rememberedPolygonConversion,
    resolutionsFromPreferences,
  } = await loadClassResolutionPreferences();
  const plan = { ...userCasePlan, polygon_conversion: polygonQuestion };
  const polygonChoice = { key: "polygon_conversion", action: "skip" };
  assert.equal(resolutionsFromPreferences(plan, {}), null);
  const preferences = rememberClassResolutions({}, plan, [...selections, polygonChoice]);
  assert.equal(rememberedPolygonConversion(preferences), "skip");
  assert.deepEqual(resolutionsFromPreferences(plan, preferences), [...selections, polygonChoice]);
  assert.deepEqual(resolutionsFromPreferences({
    version: 2, mappings: [], conflicts: [], polygon_conversion: polygonQuestion,
  }, preferences), [polygonChoice]);
  assert.deepEqual(resolutionsFromPreferences({
    ...plan, polygon_conversion: { ...polygonQuestion, decided: "convert" },
  }, preferences), selections);
  const classOnly = rememberClassResolutions({}, userCasePlan, selections);
  assert.equal(rememberedPolygonConversion(classOnly), null);
  assert.equal(resolutionsFromPreferences(plan, classOnly), null);
});

test("the table shows only uploaded rows, literal names and server defaults", async () => {
  const html = await renderResolutionPanel({ plan: userCasePlan });
  const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"));
  assert.match(html, /role="region"[^>]*tabindex="0"/);
  assert.match(table, /<caption[^>]*>/);
  assert.match(table, /<th scope="col">이번 업로드 클래스<\/th>/);
  assert.match(table, /<th scope="col">프로젝트의 어느 클래스로<\/th>/);
  assert.equal(table.match(/<tr/g)?.length, 3);
  assert.equal(table.match(/aria-haspopup="listbox"/g)?.length, 2);
  assert.match(table, /<q>0<\/q>.*>0 person<.*<q>1<\/q>.*>1 full_body</);
  assert.doesNotMatch(html, /type="radio"|use_upload|기존 데이터셋|upper_body/);
  const busy = await renderResolutionPanel({ plan: userCasePlan, busy: true });
  assert.equal(busy.match(/<button[^>]*disabled=""[^>]*aria-haspopup="listbox"/g)?.length, 2);
});

test("non-conflicting rows can be changed and 80 rows remain in one table", async () => {
  const mappings = Array.from({ length: 80 }, (_, id) => ({
    key: `upload:${id}`, uploaded_class_id: id, uploaded_name: id === 79 ? "a<&b" : String(id),
    default: { action: "add" },
  }));
  const html = await renderResolutionPanel({
    plan: { ...userCasePlan, mappings },
    initialChoices: { "upload:0": { action: "drop" }, "upload:1": { action: "map", project_class_id: 0 } },
  });
  assert.equal(html.match(/aria-haspopup="listbox"/g)?.length, 80);
  assert.match(html, /가져오지 않음.*0 person.*새 클래스로 추가/);
  assert.match(html, /<q>a&lt;&amp;b<\/q>/);
});

test("the class lists scroll inside a bounded box in both themes", () => {
  const scrollRule = appCss.match(/\.class-comparison-scroll\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(scrollRule, /max-height:/);
  assert.match(scrollRule, /overflow(-y)?: auto/);
  // v3: 두 테마 바탕은 층 토큰이 맡는다 (다크 규칙을 따로 두지 않는다)
  assert.match(scrollRule, /background:\s*var\(--color-card\)/);
  assert.match(appCss, /\.class-comparison-table th\s*\{[^}]*position: sticky/);
});

test("the upload page wires the polygon question into the paused upload", () => {
  assert.match(client, /export type PolygonConversionAction = "convert" \| "skip"/);
  assert.match(client, /polygon_conversion\?: PolygonConversion \| null/);
  assert.match(client, /`\/api\/jobs\/\$\{jobId\}\/polygon-sample\?revision=/);
  assert.match(uploadPage, /jobId=\{pendingClassResolutionJobId\}/);
  assert.match(uploadPage, /initialPolygonChoice=\{rememberedPolygonConversion\(/);
  assert.match(uploadPage, /"라벨 변환 확인 필요"/);
  assert.match(appCss, /\.polygon-conversion-samples\s*\{/);
  assert.match(appCss, /\.polygon-sample-frame svg\s*\{/);
  assert.match(appCss, /vector-effect: non-scaling-stroke/);
});
