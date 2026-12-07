import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import ts from "typescript";

async function loadUploadGrouping() {
  const source = await readFile(
    new URL("../src/utils/uploadGrouping.ts", import.meta.url),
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
const uploadGrouping = await readFile(
  new URL("../src/utils/uploadGrouping.ts", import.meta.url),
  "utf8",
);
const dropCollection = await readFile(
  new URL("../src/utils/dropCollection.ts", import.meta.url),
  "utf8",
);
const uploadApi = await readFile(
  new URL("../src/api/upload.ts", import.meta.url),
  "utf8",
);
const apiClient = await readFile(
  new URL("../src/api/client.ts", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

function item(name, kind = "image") {
  return {
    relPath: name,
    kind,
    file: { name, size: 1, lastModified: 1 },
  };
}

test("one upload source creates one dataset with the entered name", async () => {
  const { createUploadPlan } = await loadUploadGrouping();
  const sources = [
    { key: "folder:1", name: "train", kind: "folder", files: [item("train/a.jpg")] },
  ];

  const plan = createUploadPlan(sources, "release", []);

  assert.equal(plan.length, 1);
  assert.equal(plan[0].key, "folder:1");
  assert.equal(plan[0].name, "release");
  assert.deepEqual(
    plan[0].batches.map((batch) => batch.map((file) => file.relPath)),
    [["train/a.jpg"]],
  );
});

test("multiple upload sources create uniquely named source datasets for automatic merge", async () => {
  const { createUploadPlan } = await loadUploadGrouping();
  const sources = [
    { key: "folder:1", name: "train", kind: "folder", files: [item("train/a.jpg")] },
    { key: "folder:2", name: "train", kind: "folder", files: [item("train/b.jpg")] },
    { key: "zip:3", name: "labels", kind: "zip", files: [item("labels.zip", "zip")] },
    { key: "folder:4", name: "notes", kind: "folder", files: [item("notes/readme.md", "other")] },
  ];

  const plan = createUploadPlan(sources, "train", []);

  assert.deepEqual(plan.map((unit) => unit.key), ["folder:1", "folder:2", "zip:3"]);
  assert.deepEqual(plan.map((unit) => unit.name), ["train (2)", "train (3)", "labels"]);
  assert.deepEqual(
    plan.map((unit) => unit.batches.map((batch) => batch.map((file) => file.relPath))),
    [[["train/a.jpg"]], [["train/b.jpg"]], [["labels.zip"]]],
  );
});

test("folder roots and zip files remain separate upload sources", async () => {
  const { groupInputFiles } = await loadUploadGrouping();
  const folderSources = groupInputFiles([
    item("train/images/a.jpg"),
    item("train/labels/a.txt", "label"),
    item("valid/images/b.jpg"),
  ], "folder");
  const fileSources = groupInputFiles([
    item("release-one.zip", "zip"),
    item("release-two.zip", "zip"),
    item("notes.md", "other"),
    item("loose.jpg"),
    item("loose.txt", "label"),
  ], "files");

  assert.deepEqual(folderSources.map((source) => source.name), ["train", "valid"]);
  assert.deepEqual(folderSources.map((source) => source.kind), ["folder", "folder"]);
  assert.deepEqual(fileSources.map((source) => source.name), ["release-one", "release-two", "loose"]);
  assert.deepEqual(fileSources.map((source) => source.kind), ["zip", "zip", "files"]);
  assert.deepEqual(
    fileSources.at(-1).files.map((file) => file.relPath),
    ["notes.md", "loose.jpg", "loose.txt"],
  );
});

test("sibling images and labels folders become one YOLO upload source", async () => {
  const { coalesceDroppedSources, createUploadPlan } = await loadUploadGrouping();
  const sources = coalesceDroppedSources([
    {
      name: "images",
      kind: "folder",
      files: [
        item("images/train/a.jpg"),
        item("images/val/b.jpg"),
      ],
    },
    {
      name: "labels",
      kind: "folder",
      files: [
        item("labels/train/a.txt", "label"),
        item("labels/val/b.txt", "label"),
      ],
    },
  ]);

  assert.equal(sources.length, 1);
  assert.equal(sources[0].name, "dataset");
  assert.equal(sources[0].kind, "folder");
  assert.deepEqual(
    sources[0].files.map((file) => file.relPath),
    [
      "images/train/a.jpg",
      "images/val/b.jpg",
      "labels/train/a.txt",
      "labels/val/b.txt",
    ],
  );

  const plan = createUploadPlan(
    [{ ...sources[0], key: "folder:1" }],
    "release",
    [],
  );
  assert.equal(plan.length, 1);
  assert.deepEqual(
    plan[0].batches[0].map((file) => file.relPath),
    sources[0].files.map((file) => file.relPath),
  );
});

test("oversized YOLO sources split into pair-safe batches with metadata in each batch", async () => {
  const { batchUploadFiles } = await loadUploadGrouping();
  const files = [
    item("images/train/a.jpg"),
    item("images/train/b.jpg"),
    item("images/val/c.jpg"),
    item("labels/train/a.txt", "label"),
    item("labels/train/b.txt", "label"),
    item("labels/val/c.txt", "label"),
    item("data.yaml", "classfile"),
  ];

  const batches = batchUploadFiles(files, 5);

  assert.deepEqual(
    batches.map((batch) => batch.map((file) => file.relPath)),
    [
      [
        "data.yaml",
        "images/train/a.jpg",
        "labels/train/a.txt",
        "images/train/b.jpg",
        "labels/train/b.txt",
      ],
      ["data.yaml", "images/val/c.jpg", "labels/val/c.txt"],
    ],
  );
  assert.ok(batches.every((batch) => batch.length <= 5));
});

test("the browser entry name identifies a selected folder inside a virtual root", async () => {
  const { droppedDirectoryName } = await loadUploadGrouping();

  assert.equal(droppedDirectoryName("images", "/selected/images"), "images");
  assert.equal(droppedDirectoryName("labels", "/selected/labels"), "labels");
  assert.equal(droppedDirectoryName(undefined, "/selected/images"), "images");
  assert.match(
    dropCollection,
    /sourceName: droppedDirectoryName\(entry\.name, entry\.fullPath\)/,
  );
});

test("all folder acquisition paths coalesce at the addSources boundary", () => {
  const addSourcesStart = uploadPage.indexOf("const addSources =");
  const collectInputStart = uploadPage.indexOf("const collectInput =", addSourcesStart);
  assert.notEqual(addSourcesStart, -1);
  assert.notEqual(collectInputStart, -1);

  const addSources = uploadPage.slice(addSourcesStart, collectInputStart);
  assert.match(
    addSources,
    /coalesceDroppedSources\(drafts\)\.filter/,
  );
});

test("YOLO metadata joins the complementary folder pair without absorbing other sources", async () => {
  const { coalesceDroppedSources } = await loadUploadGrouping();
  const sources = coalesceDroppedSources([
    {
      name: "Images",
      kind: "folder",
      files: [item("Images/train/a.jpg")],
    },
    {
      name: "Labels",
      kind: "folder",
      files: [item("Labels/train/a.txt", "label")],
    },
    {
      name: "data",
      kind: "files",
      files: [
        item("data.yaml", "classfile"),
        item("README.md", "other"),
      ],
    },
    {
      name: "release",
      kind: "zip",
      files: [item("release.zip", "zip")],
    },
  ]);

  assert.deepEqual(sources.map((source) => source.name), ["dataset", "release"]);
  assert.deepEqual(
    sources[0].files.map((file) => file.relPath),
    ["Images/train/a.jpg", "Labels/train/a.txt", "data.yaml", "README.md"],
  );
});

test("ambiguous or unrelated folder selections remain separate upload sources", async () => {
  const { coalesceDroppedSources } = await loadUploadGrouping();
  const ambiguous = [
    { name: "images", kind: "folder", files: [item("images/a.jpg")] },
    { name: "images", kind: "folder", files: [item("images/b.jpg")] },
    { name: "labels", kind: "folder", files: [item("labels/a.txt", "label")] },
  ];
  const unrelated = [
    { name: "train", kind: "folder", files: [item("train/a.jpg")] },
    { name: "valid", kind: "folder", files: [item("valid/b.jpg")] },
  ];

  assert.deepEqual(coalesceDroppedSources(ambiguous), ambiguous);
  assert.deepEqual(coalesceDroppedSources(unrelated), unrelated);
});

test("label-only sources belong to the one image source instead of failing as their own dataset", async () => {
  const { coalesceDroppedSources, createUploadPlan, suggestedDatasetName } = await loadUploadGrouping();
  const keyed = (sources) => sources.map((source, index) => ({ ...source, key: `source:${index}` }));
  const paths = (source) => source.files.map((file) => file.relPath);

  // COCO: images/ + annotations/, VOC: JPEGImages/ + Annotations/, 낱개 annotations.json 도 같다
  const coco = keyed(coalesceDroppedSources([
    { name: "images", kind: "folder", files: [item("images/a.jpg")] },
    { name: "annotations", kind: "folder", files: [item("annotations/instances.json", "label")] },
    { name: "annotations", kind: "files", files: [item("annotations.xml", "label")] },
  ]));
  assert.deepEqual(coco.map((source) => source.name), ["images"]);
  assert.deepEqual(paths(coco[0]), ["images/a.jpg", "annotations/instances.json", "annotations.xml"]);
  assert.equal(suggestedDatasetName(coco), "images");
  assert.equal(createUploadPlan(coco, "fire", []).length, 1);

  // Label Studio 의 YOLO 내보내기: 낱개 notes.json 이 섞여도 classes.txt 는 데이터셋에 남는다
  const labelStudio = coalesceDroppedSources([
    { name: "images", kind: "folder", files: [item("images/a.jpg")] },
    { name: "labels", kind: "folder", files: [item("labels/a.txt", "label")] },
    { name: "classes", kind: "files", files: [item("classes.txt", "classfile"), item("notes.json", "label")] },
  ]);
  assert.deepEqual(labelStudio.map((source) => source.name), ["dataset"]);
  assert.deepEqual(paths(labelStudio[0]), ["images/a.jpg", "labels/a.txt", "classes.txt", "notes.json"]);
});

test("a label-only source next to several image sources is never an upload unit of its own", async () => {
  const { coalesceDroppedSources, createUploadPlan } = await loadUploadGrouping();
  const sources = coalesceDroppedSources([
    { name: "train2017", kind: "folder", files: [item("train2017/a.jpg")] },
    { name: "val2017", kind: "folder", files: [item("val2017/b.jpg")] },
    { name: "annotations", kind: "folder", files: [item("annotations/instances.json", "label")] },
  ]).map((source, index) => ({ ...source, key: `source:${index}` }));

  // 어느 이미지 묶음의 라벨인지 알 수 없다 — 이미지 0장짜리 데이터셋을 만들어 업로드를 멈추게 하지는 않는다
  assert.deepEqual(createUploadPlan(sources, "coco", []).map((unit) => unit.baseName), ["train2017", "val2017"]);
});

test("dataset name is suggested only when exactly one upload source is selected", async () => {
  const { suggestedDatasetName } = await loadUploadGrouping();
  const folder = {
    key: "folder:1",
    name: "train",
    kind: "folder",
    files: [item("train/a.jpg")],
  };
  const zip = {
    key: "zip:2",
    name: "release",
    kind: "zip",
    files: [item("release.zip", "zip")],
  };
  const ignored = {
    key: "folder:3",
    name: "notes",
    kind: "folder",
    files: [item("notes/readme.md", "other")],
  };

  assert.equal(suggestedDatasetName([folder]), "train");
  assert.equal(suggestedDatasetName([zip]), "release");
  assert.equal(suggestedDatasetName([folder, zip]), "");
  assert.equal(suggestedDatasetName([folder, ignored]), "train");
  assert.equal(suggestedDatasetName([ignored]), "");
});

test("source changes preserve a dataset name entered by the user", async () => {
  const { datasetNameAfterSourceChange } = await loadUploadGrouping();
  const folder = {
    key: "folder:1",
    name: "train",
    kind: "folder",
    files: [item("train/a.jpg")],
  };
  const zip = {
    key: "zip:2",
    name: "release",
    kind: "zip",
    files: [item("release.zip", "zip")],
  };
  const thirteenSources = Array.from({ length: 13 }, (_, index) => ({
    key: `folder:${index + 1}`,
    name: `set-${index + 1}`,
    kind: "folder",
    files: [item(`set-${index + 1}/image.jpg`)],
  }));

  assert.equal(
    datasetNameAfterSourceChange("job_776 병합본", thirteenSources, true),
    "job_776 병합본",
  );
  assert.equal(datasetNameAfterSourceChange("", [folder], false), "train");
  assert.equal(datasetNameAfterSourceChange("train", [folder, zip], false), "");
  assert.equal(datasetNameAfterSourceChange("", [folder], true), "");
});

test("the one upload button picks when nothing is selected and otherwise starts, validating on click", () => {
  const actionsStart = uploadPage.indexOf('className="drop-actions"');
  const actionsEnd = uploadPage.indexOf("<input ref={fileRef}", actionsStart);
  const buttonStart = uploadPage.indexOf("<button", uploadPage.indexOf(") : (", actionsStart));
  const buttonEnd = uploadPage.indexOf("</button>", buttonStart);
  assert.notEqual(actionsStart, -1);
  assert.notEqual(buttonStart, -1);
  assert.notEqual(buttonEnd, -1);
  // 끝나기 전에는 버튼 하나. 끝난 뒤에는 "업로드 완료" 와, 이미지만 올린 관리자에게 그 왼쪽의 "클래스 설정"
  assert.match(uploadPage.slice(actionsStart, buttonStart), /\{done \? \(\s*<>[\s\S]*?\{canManage && stats\.annotations === 0 \? \(\s*<button className="btn btn-secondary"[^\n]*>클래스 설정<\/button>\s*\) : null\}\s*[\s\S]*?<button className="btn btn-primary".*?>\{mergeLimitReached \? "병합 없이 업로드 완료" : "업로드 완료"\}<\/button>\s*<\/>\s*\) : \(/);
  assert.equal(uploadPage.slice(actionsStart, actionsEnd).match(/className="btn /g).length, 3);

  const uploadStartButton = uploadPage.slice(buttonStart, buttonEnd);
  assert.match(uploadStartButton, /if \(startsOnClick\) void startUpload\(\);\s*else setPickOpen\(/);
  assert.match(uploadStartButton, /project === null[\s\S]*?\|\| busy[\s\S]*?\|\| collecting[\s\S]*?\|\| pendingClassResolution !== null/);
  assert.doesNotMatch(uploadStartButton, /!datasetName\.trim\(\)|uploadPlan\.length === 0/);

  const missingFilesGuard = uploadPage.indexOf("if (uploadPlan.length === 0)");
  const missingNameGuard = uploadPage.indexOf("if (!datasetName.trim())");
  assert.ok(missingFilesGuard >= 0 && missingFilesGuard < missingNameGuard);
  assert.match(uploadPage, /업로드할 파일이나 폴더를 먼저 선택하세요\./);
});

test("empty upload plans distinguish no selection from unsupported selections", () => {
  assert.match(
    uploadPage,
    /if \(uploadPlan\.length === 0\) \{[\s\S]*?sources\.length > 0[\s\S]*?업로드할 수 있는 파일이 없습니다\.[\s\S]*?업로드할 파일이나 폴더를 먼저 선택하세요\./,
  );
});

test("generated dataset names stay within the backend limit when suffixes are added", async () => {
  const { createUploadPlan, datasetNameWithSuffix } = await loadUploadGrouping();
  const longName = "가".repeat(255);
  const plan = createUploadPlan(
    [
      { key: "folder:1", name: longName, kind: "folder", files: [item("a.jpg")] },
      { key: "folder:2", name: longName, kind: "folder", files: [item("b.jpg")] },
    ],
    longName,
    [longName],
  );

  assert.equal(plan[0].name.length, 255);
  assert.equal(plan[1].name.length, 255);
  assert.match(plan[0].name, / \(2\)$/);
  assert.match(plan[1].name, / \(3\)$/);
  assert.equal(datasetNameWithSuffix(longName, 12).length, 255);
  assert.match(datasetNameWithSuffix(longName, 12), / \(12\)$/);

  const single = createUploadPlan(
    [{ key: "folder:1", name: "source", kind: "folder", files: [item("a.jpg")] }],
    `${longName}overflow`,
    [],
  );
  assert.equal(single[0].name.length, 255);
});

test("the upload page chooses grouping automatically and uploads each source sequentially", () => {
  assert.doesNotMatch(uploadGrouping, /export type UploadMode/);
  assert.doesNotMatch(uploadPage, /role="radiogroup" aria-label="다중 항목 업로드 방식"/);
  assert.doesNotMatch(uploadPage, /하나의 데이터셋으로 업로드/);
  assert.doesNotMatch(uploadPage, /각각 다른 데이터셋으로 업로드/);
  assert.doesNotMatch(uploadPage, /uploadMode/);
  assert.match(uploadPage, /const datasetNameEditedRef = useRef\(false\)/);
  assert.match(uploadPage, /datasetNameAfterSourceChange\([\s\S]*?current,[\s\S]*?sources,[\s\S]*?datasetNameEditedRef\.current/);
  assert.match(uploadPage, /datasetNameEditedRef\.current = true;[\s\S]*?setDatasetName\(event\.target\.value\)/);
  assert.match(uploadPage, /value=\{datasetName\}/);
  assert.match(uploadPage, /maxLength=\{255\}/);
  assert.match(uploadPage, /const datasetNameMissing = uploadableSourceCount > 0 && !datasetName\.trim\(\)/);
  assert.match(uploadPage, /className=\{`input\$\{datasetNameMissing \? " is-error" : ""\}`\}/);
  assert.match(uploadPage, /aria-invalid=\{datasetNameMissing\}/);
  assert.match(uploadPage, /aria-describedby="dataset-name-hint"/);
  assert.match(uploadPage, /datasetNameMissing \? "error-text" : "hint"/);
  assert.match(uploadPage, /병합 데이터셋 이름을 입력해야 업로드를 시작할 수 있습니다\./);
  assert.match(uploadPage, /개 항목을 각각 업로드한 뒤 이 이름으로 자동 병합합니다/);
  assert.match(uploadPage, /for \(const unit of uploadPlan\)/);
  assert.match(uploadPage, /createDatasetForUpload\(candidateName, project\.id, workspaceId\)/);
  assert.match(uploadPage, /reason instanceof ApiError && reason\.status === 409/);
  assert.match(uploadPage, /prepareUploadBatch\(targetId, batchFiles, transferState\.operation, \(\{/);
  assert.match(uploadPage, /const targetIds = targetsRef\.current/);
  assert.match(uploadPage, /let targetId = targetIds\[unit\.key\]/);
  assert.match(uploadPage, /setUploadTargets\(\{ \.\.\.targetIds \}\)/);
  assert.match(uploadPage, /const \[completedBatchCounts, setCompletedBatchCounts\]/);
  assert.match(uploadPage, /const batchStartIndex = batchCounts\[unit\.key\] \?\? 0/);
  assert.match(uploadPage, /unit\.batches\.slice\(batchStartIndex\)/);
  assert.match(uploadPage, /setCompletedBatchCounts/);
  assert.match(uploadPage, /const completedUploadItemCount = uploadPlan\.reduce/);
  assert.match(uploadPage, /\(completedBatchCounts\[unit\.key\] \?\? 0\) >= unit\.batches\.length/);
  assert.match(uploadPage, /\{completedUploadItemCount\}\/\{uploadPlan\.length\}개 완료/);
  assert.match(uploadPage, /clearUploadBatchResume\(transferState\.operation\)/);
  assert.match(uploadApi, /export function clearUploadBatchResume/);
  assert.match(uploadApi, /removeStoredValue\(batch\.resumeKey\)/);
  assert.match(uploadPage, /selectionLockedRef\.current = true/);
  assert.match(uploadPage, /if \(selectionLockedRef\.current\) return/);
  assert.match(uploadPage, /if \(busy \|\| collecting \|\| hasUploadTargets\) return/);
  assert.match(
    uploadPage,
    /collectDroppedSources\(event\.dataTransfer, setCollectionProgress\)/,
  );
  assert.match(uploadPage, /disabled=\{busy \|\| collecting \|\| hasUploadTargets/);
  assert.match(uploadPage, /개 데이터셋은 완료되었습니다\./);
  assert.match(uploadPage, /개 전송 배치는 서버에 보존되었습니다\. 재시도하면 이어서 진행합니다\./);
  assert.match(uploadPage, /summaryScope: String\(targetId\)/);
  assert.match(uploadPage, /detail\.status !== "ready"/);
  assert.match(uploadPage, /uploadPlan\.length > 200/);
  assert.match(uploadPage, /const merged = await mergeDatasets\(\{/);
  assert.match(uploadPage, /dataset_ids: completed\.map\(\(dataset\) => dataset\.id\)/);
  assert.match(
    uploadPage,
    /const merged = await mergeDatasets\(\{[\s\S]*?purpose:\s*"merge"/,
  );
  assert.match(uploadPage, /setStats\(\{[\s\S]*images: merged\.image_count,[\s\S]*annotations: merged\.annotation_count,[\s\S]*classes: merged\.class_count/);
  assert.doesNotMatch(appCss, /\.upload-mode-options/);
  assert.doesNotMatch(appCss, /\.upload-mode-option:has\(input:checked\)/);
});

test("uploads can append to one of the project's ready merged datasets", () => {
  assert.match(apiClient, /export function extendMergedDataset/);
  assert.match(uploadPage, /project\?\.datasets\.filter\([\s\S]*?dataset\.is_merged[\s\S]*?dataset\.status === "ready"/);
  assert.match(uploadPage, /const \[mergeIntoDatasetId, setMergeIntoDatasetId\] = useState<number \| null>\(null\)/);
  assert.match(uploadPage, /<fieldset[\s\S]*?className="upload-merge-target-fieldset"/);
  assert.match(uploadPage, /name="upload-merge-target"/);
  assert.match(uploadPage, /새 데이터셋으로 추가/);
  assert.match(uploadPage, /mergedUploadTargets\.map\(\(dataset\) =>/);
  assert.match(uploadPage, /checked=\{mergeIntoDatasetId === dataset\.id\}/);
  assert.match(uploadPage, /disabled=\{busy \|\| hasUploadTargets \|\| pendingClassResolution !== null\}/);
  assert.match(uploadPage, /const selectedMergedDataset = mergedUploadTargets\.find/);
  assert.match(uploadPage, /const merged = await extendMergedDataset\(selectedMergedDataset\.id, \{/);
  assert.match(uploadPage, /dataset_ids: completed\.map\(\(dataset\) => dataset\.id\)/);
  assert.match(
    uploadPage,
    /const merged = await extendMergedDataset\(selectedMergedDataset\.id, \{[\s\S]*?purpose:\s*"merge"/,
  );
  assert.match(uploadPage, /기존 병합 데이터셋에 포함 완료/);
  assert.match(uploadPage, /\$\{selectedMergedDataset\.name\}에 포함합니다\./);
  assert.match(appCss, /\.upload-merge-target-fieldset\s*\{/);
  assert.match(appCss, /\.upload-merge-target-option:has\(input:checked\)/);
});

test("upload-created datasets request a hidden draft", () => {
  assert.match(
    uploadApi,
    /body: JSON\.stringify\(\{ name, project_id: projectId, upload_draft: true, await_commit: true \}\)/,
  );
});
