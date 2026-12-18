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

test("one choice is reused only for the same class-name mismatch", async () => {
  const {
    rememberClassResolutions,
    resolutionsFromPreferences,
  } = await loadClassResolutionPreferences();
  const firstPlan = {
    revision: "first",
    conflicts: [{
      key: "class:1",
      class_id: 1,
      source_path: "first/data.yaml",
      project_name: "forklift",
      uploaded_name: "orklift",
    }],
  };
  const repeatedPlan = {
    revision: "second",
    conflicts: [{
      ...firstPlan.conflicts[0],
      source_path: "second/data.yaml",
    }],
  };
  const differentPlan = {
    revision: "third",
    conflicts: [{
      ...firstPlan.conflicts[0],
      source_path: "third/data.yaml",
      uploaded_name: "lift",
    }],
  };
  const preferences = rememberClassResolutions({}, firstPlan, [
    { key: "class:1", action: "use_project" },
  ]);

  for (let index = 0; index < 12; index += 1) {
    assert.deepEqual(resolutionsFromPreferences(repeatedPlan, preferences), [
      { key: "class:1", action: "use_project" },
    ]);
  }
  assert.equal(resolutionsFromPreferences(differentPlan, preferences), null);
});

test("a plan waits for confirmation when even one conflict has no remembered choice", async () => {
  const {
    rememberClassResolutions,
    resolutionsFromPreferences,
  } = await loadClassResolutionPreferences();
  const firstPlan = {
    revision: "first",
    conflicts: [{
      key: "class:1",
      class_id: 1,
      source_path: "data.yaml",
      project_name: "forklift",
      uploaded_name: "orklift",
    }],
  };
  const mixedPlan = {
    revision: "mixed",
    conflicts: [
      firstPlan.conflicts[0],
      {
        key: "class:2",
        class_id: 2,
        source_path: "data.yaml",
        project_name: "person",
        uploaded_name: "worker",
      },
    ],
  };
  const preferences = rememberClassResolutions({}, firstPlan, [
    { key: "class:1", action: "use_upload" },
  ]);

  assert.equal(resolutionsFromPreferences(mixedPlan, preferences), null);
});

test("the upload loop automatically submits fully remembered conflicts", () => {
  assert.match(uploadPage, /const classResolutionPreferencesRef = useRef/);
  assert.match(uploadPage, /resolutionsFromPreferences\([\s\S]*terminal\.class_resolution/);
  assert.match(uploadPage, /while \(terminal\.state === "awaiting_class_resolution"\)/);
  assert.match(uploadPage, /await resolveJobClassConflicts\(activeJobId/);
  assert.match(uploadPage, /자동 적용/);
});

test("the inline resolver offers the two canonical naming choices", async () => {
  const panel = await readResolutionPanel();

  assert.match(panel, /클래스 명칭 확인이 필요합니다/);
  assert.match(panel, /<fieldset/);
  assert.match(panel, /<legend/);
  assert.match(panel, /type="radio"/);
  assert.match(panel, /value="use_project"/);
  assert.match(panel, /initialChoices/);
  assert.match(panel, /쓸 이름/);
  assert.match(panel, /role="radiogroup"/);
  assert.match(panel, /value="use_upload"/);
  assert.match(panel, /업로드 이름을 고르면 프로젝트 클래스명이 바뀌고/);
  assert.match(panel, /기존 데이터셋.*에도 적용/);
  assert.match(panel, /선택한 이름으로 업로드 계속/);
  assert.match(panel, /같은 클래스명 차이에는 선택이 자동으로 적용/);
  assert.match(panel, /aria-live="polite"/);
  assert.match(panel, /role="alert"/);
  assert.match(panel, /\.focus\(\)/);
  assert.doesNotMatch(panel, /role="dialog"|aria-modal/);
});

test("class resolution UI follows the existing upload option-card tokens", () => {
  assert.match(appCss, /\.class-resolution-panel\s*\{/);
  assert.match(appCss, /\.class-resolution-option\s*\{/);
  assert.match(appCss, /\.class-resolution-option:has\(input:checked\)/);
  assert.match(appCss, /\.class-comparison-choice\s*\{/);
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
  const panel = await loadCommonJs(
    "../src/components/ClassConflictResolutionPanel.tsx",
    (name) => boundaries[name] ?? nodeRequire(name),
  );
  return nodeRequire("react-dom/server").renderToStaticMarkup(
    React.createElement(panel.ClassConflictResolutionPanel, {
      jobId: 7,
      initialChoices: {},
      initialPolygonChoice: null,
      affectedDatasetCount: 2,
      busy: false,
      error: null,
      onSubmit() {},
      ...props,
    }),
  );
}

const classConflict = {
  key: "class:0",
  class_id: 0,
  source_path: "frame.txt",
  project_name: "fire",
  uploaded_name: "0",
};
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
    plan: { revision: "r1", conflicts: [], polygon_conversion: polygonQuestion },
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
    plan: { revision: "r2", conflicts: [classConflict], polygon_conversion: polygonQuestion },
    initialPolygonChoice: "skip",
  });

  assert.match(html, /클래스 명칭과 다각형 라벨 변환 확인이 필요합니다/);
  assert.match(html, /클래스 ID 0 에 쓸 이름/);
  assert.match(html, /name="polygon-conversion" checked="" value="skip"/);
  assert.doesNotMatch(html, /name="polygon-conversion" checked="" value="convert"/);
  assert.match(html, /<button class="btn btn-primary" type="submit">선택대로 업로드 계속/);
});

test("an answered polygon question and a missing preview are not asked or drawn again", async () => {
  const decided = await renderResolutionPanel({
    plan: {
      revision: "r3",
      conflicts: [classConflict],
      polygon_conversion: { ...polygonQuestion, decided: "skip" },
    },
  });
  assert.match(decided, /<h3[^>]*>클래스 명칭 확인이 필요합니다/);
  assert.doesNotMatch(decided, /다각형 라벨을 박스로 변환할까요/);
  assert.match(decided, /<button class="btn btn-primary" type="submit">선택한 이름으로 업로드 계속/);

  const withoutImage = await renderResolutionPanel({
    plan: {
      revision: "r4",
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
      revision: "r5",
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
  const plan = { revision: "first", conflicts: [classConflict], polygon_conversion: polygonQuestion };

  assert.equal(resolutionsFromPreferences(plan, {}), null);
  const preferences = rememberClassResolutions({}, plan, [
    { key: "class:0", action: "use_project" },
    { key: "polygon_conversion", action: "skip" },
  ]);
  assert.equal(rememberedPolygonConversion(preferences), "skip");
  assert.deepEqual(resolutionsFromPreferences(plan, preferences), [
    { key: "class:0", action: "use_project" },
    { key: "polygon_conversion", action: "skip" },
  ]);
  // 다각형만 묻는 다음 묶음에도 그대로 답한다
  assert.deepEqual(
    resolutionsFromPreferences(
      { revision: "next", conflicts: [], polygon_conversion: polygonQuestion },
      preferences,
    ),
    [{ key: "polygon_conversion", action: "skip" }],
  );
  // 이미 정한 계획에는 다각형 답을 싣지 않는다
  assert.deepEqual(
    resolutionsFromPreferences(
      {
        revision: "decided",
        conflicts: [classConflict],
        polygon_conversion: { ...polygonQuestion, decided: "convert" },
      },
      preferences,
    ),
    [{ key: "class:0", action: "use_project" }],
  );
  // 클래스 선택만 기억했으면 다각형 질문은 사용자에게 묻는다
  const classOnly = rememberClassResolutions({}, { revision: "c", conflicts: [classConflict] }, [
    { key: "class:0", action: "use_project" },
  ]);
  assert.equal(rememberedPolygonConversion(classOnly), null);
  assert.equal(resolutionsFromPreferences(plan, classOnly), null);
});

// ── 창 맨 위에 프로젝트 · 이번 업로드 클래스 전체를 같은 번호끼리 나란히 (annodock-8 사용자) ──

const userCasePlan = {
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
  uploaded_classes: [
    { class_id: 0, name: "0" },
    { class_id: 1, name: "1" },
  ],
};

test("both class lists line up by class id and only the conflicting rows carry a choice", async () => {
  const { classComparisonRows } = await loadClassResolutionPreferences();

  assert.deepEqual(classComparisonRows(userCasePlan), [
    { class_id: 0, project_name: "person", uploaded_name: "0", conflict_key: "class:0" },
    { class_id: 1, project_name: "full_body", uploaded_name: "1", conflict_key: "class:1" },
    { class_id: 2, project_name: "upper_body", uploaded_name: null, conflict_key: null },
  ]);
  // 번호 합집합 오름차순 — 업로드에만 있는 번호, 이름이 같은 번호는 ≠ 아님
  assert.deepEqual(classComparisonRows({
    revision: "union",
    conflicts: [
      { key: "class:0", class_id: 0, source_path: "data.yaml", project_name: "person", uploaded_name: "worker" },
    ],
    project_classes: [{ class_id: 0, name: "person" }, { class_id: 5, name: "car" }],
    uploaded_classes: [
      { class_id: 0, name: "worker" },
      { class_id: 3, name: "truck" },
      { class_id: 5, name: "car" },
    ],
  }), [
    { class_id: 0, project_name: "person", uploaded_name: "worker", conflict_key: "class:0" },
    { class_id: 3, project_name: null, uploaded_name: "truck", conflict_key: null },
    { class_id: 5, project_name: "car", uploaded_name: "car", conflict_key: null },
  ]);
});

test("old plans without class lists list only the conflicting ids; polygon-only plans show no table", async () => {
  const { classComparisonRows } = await loadClassResolutionPreferences();
  const { project_classes, uploaded_classes, ...oldPlan } = userCasePlan;
  const polygonOnly = { ...userCasePlan, conflicts: [], polygon_conversion: polygonQuestion };
  const conflictRows = [
    { class_id: 0, project_name: "person", uploaded_name: "0", conflict_key: "class:0" },
    { class_id: 1, project_name: "full_body", uploaded_name: "1", conflict_key: "class:1" },
  ];

  assert.deepEqual(classComparisonRows(oldPlan), conflictRows);
  assert.deepEqual(
    classComparisonRows({ ...oldPlan, project_classes: null, uploaded_classes: null }),
    conflictRows,
  );
  assert.equal(classComparisonRows(polygonOnly), null);

  // 이미 멈춰 있던 업로드(두 목록 없음)도 같은 표에서 고른다
  const oldHtml = await renderResolutionPanel({ plan: oldPlan });
  assert.equal(oldHtml.match(/<tr/g)?.length, 3);
  assert.equal(oldHtml.match(/<input[^>]*type="radio"/g)?.length, 4);
  assert.doesNotMatch(oldHtml, /upper_body/);
  assert.doesNotMatch(await renderResolutionPanel({ plan: polygonOnly }), /<table/);
});

test("the two names are chosen in the conflicting rows of the table, not in separate cards", async () => {
  const html = await renderResolutionPanel({
    plan: userCasePlan,
    initialChoices: { "class:1": "use_upload" },
  });
  const radios = html.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
  const radio = (name, value) => radios.filter(
    (input) => input.includes(`name="${name}"`) && input.includes(`value="${value}"`),
  );

  // 이름이 다른 두 줄에만 고르는 칸 — 같은 번호 묶음, 기본은 프로젝트 이름
  assert.equal(radios.length, 4);
  assert.match(html, /<th scope="col">쓸 이름<\/th>/);
  assert.match(html, /role="radiogroup" aria-label="클래스 ID 0 에 쓸 이름"/);
  assert.match(radio("class-conflict-0", "use_project")[0], /checked=""/);
  assert.doesNotMatch(radio("class-conflict-0", "use_upload")[0], /checked=""/);
  assert.match(radio("class-conflict-1", "use_upload")[0], /checked=""/);
  assert.equal(radio("class-conflict-2", "use_project").length, 0);
  // 고르는 이름은 그 줄의 두 이름 그대로
  assert.match(html, /value="use_project"[^>]*\/><span>person<\/span>/);
  assert.match(html, /value="use_upload"[^>]*\/><span>0<\/span>/);
  // 번호마다 있던 카드 · 반복 경고는 없다 — 경고는 표 아래 한 번
  assert.doesNotMatch(html, /명칭 선택|class-conflict-item|업로드 파일/);
  assert.equal(html.match(/기존 데이터셋 2개에도 적용됩니다/g)?.length, 1);
  assert.equal(html.match(/aria-describedby="class-resolution-project-warning"/g)?.length, 2);
  assert.match(html, /<button class="btn btn-primary" type="submit">선택한 이름으로 업로드 계속/);

  const busy = await renderResolutionPanel({ plan: userCasePlan, busy: true });
  assert.equal(busy.match(/<input[^>]*type="radio"[^>]*disabled=""/g)?.length, 4);
});

test("the class lists are one keyboard-scrollable table", async () => {
  const html = await renderResolutionPanel({ plan: userCasePlan });
  const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"));

  assert.ok(html.indexOf("<table") >= 0);
  assert.match(html, /role="region"[^>]*tabindex="0"|tabindex="0"[^>]*role="region"/);
  assert.match(table, /<caption[^>]*>/);
  assert.match(table, /<th scope="col">프로젝트 클래스 \(기존\)<\/th>/);
  assert.match(table, /<th scope="col">이번 업로드 클래스<\/th>/);
  assert.equal(table.match(/<tr/g)?.length, 4);
  // ≠ 는 화면낭독기에 "이름 다름" 으로 읽힌다
  assert.equal(table.match(/<span aria-hidden="true">≠<\/span>/g)?.length, 2);
  assert.equal(table.match(/이름 다름/g)?.length, 2);
  assert.equal(table.match(/\(없음\)/g)?.length, 1);
  // 업로드 이름은 받은 글자 그대로 (따옴표는 <q> 가 붙인다)
  assert.match(table, /<q>0<\/q>/);
  assert.match(table, /<q>1<\/q>/);
  for (const name of ["person", "full_body", "upper_body"]) assert.match(table, new RegExp(`>${name}<`));
});

test("the class lists scroll inside a bounded box in both themes", () => {
  const scrollRule = appCss.match(/\.class-comparison-scroll\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(scrollRule, /max-height:/);
  assert.match(scrollRule, /overflow(-y)?: auto/);
  assert.match(appCss, /\[data-theme="dark"\] \.class-comparison-scroll\s*\{/);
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
