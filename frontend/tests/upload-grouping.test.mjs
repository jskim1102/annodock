import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { loadUploadGrouping } from "./helpers/upload-api.mjs";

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
  const { createUploadPlan, groupUploadSources } = await loadUploadGrouping();
  const sources = [
    { key: "folder:1", name: "train", kind: "folder", files: [item("train/a.jpg")] },
  ];

  const groups = groupUploadSources(sources);
  const plan = createUploadPlan(groups, "release", []);
  const renamed = createUploadPlan(groups, "release2", []);
  assert.equal(renamed[0].batches, plan[0].batches);
  assert.equal(renamed[0].name, "release2");

  assert.equal(plan.length, 1);
  assert.equal(plan[0].key, "folder:1");
  assert.equal(plan[0].name, "release");
  assert.deepEqual(
    plan[0].batches.map((batch) => batch.map((file) => file.relPath)),
    [["train/a.jpg"]],
  );
});

test("multiple upload sources create uniquely named source datasets for automatic merge", async () => {
  const { createUploadPlan, groupUploadSources } = await loadUploadGrouping();
  const sources = [
    { key: "folder:1", name: "train", kind: "folder", files: [item("train/a.jpg")] },
    { key: "folder:2", name: "train", kind: "folder", files: [item("train/b.jpg")] },
    { key: "zip:3", name: "labels", kind: "zip", files: [item("labels.zip", "zip")] },
    { key: "folder:4", name: "notes", kind: "folder", files: [item("notes/readme.md", "other")] },
  ];

  const plan = createUploadPlan(groupUploadSources(sources), "train", []);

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
  const { coalesceDroppedSources, createUploadPlan, groupUploadSources } = await loadUploadGrouping();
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
    groupUploadSources([{ ...sources[0], key: "folder:1" }]),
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
  const { coalesceDroppedSources, createUploadPlan, groupUploadSources, suggestedDatasetName } = await loadUploadGrouping();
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
  assert.equal(createUploadPlan(groupUploadSources(coco), "fire", []).length, 1);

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
  const { coalesceDroppedSources, createUploadPlan, groupUploadSources } = await loadUploadGrouping();
  const sources = coalesceDroppedSources([
    { name: "train2017", kind: "folder", files: [item("train2017/a.jpg")] },
    { name: "val2017", kind: "folder", files: [item("val2017/b.jpg")] },
    { name: "annotations", kind: "folder", files: [item("annotations/instances.json", "label")] },
  ]).map((source, index) => ({ ...source, key: `source:${index}` }));

  // 어느 이미지 묶음의 라벨인지 알 수 없다 — 이미지 0장짜리 데이터셋을 만들어 업로드를 멈추게 하지는 않는다
  assert.deepEqual(createUploadPlan(groupUploadSources(sources), "coco", []).map((unit) => unit.baseName), ["train2017", "val2017"]);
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

// v3 (2026-12-21 lead): 고르기는 놓는 칸 안의 두 단추 — 고르면 지금처럼 바로 올린다. 고른 것이 있으면 같은 자리에 시작 단추.
test("two pick buttons choose files or a folder when nothing is selected; otherwise one button starts, validating on click", () => {
  // 4차: 놓는 칸은 상수(dropZone)로 빠졌고 숨은 파일 입력은 칸 밖 — 단추 줄은 칸 바로 뒤 오류 글 상수 앞까지
  const actionsStart = uploadPage.indexOf('className="drop-actions"');
  const actionsEnd = uploadPage.indexOf("const errorLine = ", actionsStart);
  assert.notEqual(actionsEnd, -1);
  const actions = uploadPage.slice(actionsStart, actionsEnd);
  const pickStart = actions.indexOf(") : !startsOnClick ? (");
  const startButtonEnd = actions.indexOf("</button>", actions.indexOf("onClick={() => void startUpload()}"));
  const buttonStart = actions.lastIndexOf("<button", startButtonEnd);
  const buttonEnd = startButtonEnd;
  assert.notEqual(actionsStart, -1);
  assert.notEqual(pickStart, -1);
  assert.notEqual(buttonStart, -1);
  assert.notEqual(buttonEnd, -1);
  // 전송 도중 정지와 취소가 가능하다. 끝난 뒤에는 "업로드 완료" 와, 이미지만 올린 관리자에게 그 왼쪽의 "클래스 설정"
  assert.match(actions.slice(0, pickStart + 4), /\{done \? \(\s*<>[\s\S]*?\{canManage && stats\.annotations === 0 \? \(\s*<button className="btn btn-secondary"[^\n]*>클래스 설정<\/button>\s*\) : null\}\s*[\s\S]*?<button className="btn btn-primary".*?>업로드 완료<\/button>\s*<\/>\s*\) : /);
  // 일시 정지 · 업로드 취소(멈춘 뒤) · 업로드 취소(끝난 뒤, 같은 줄 왼쪽) · 클래스 설정 · 업로드 완료 · 파일 · ZIP 선택 · 폴더 선택 · 시작
  assert.equal(actions.match(/className="btn /g).length, 8);
  assert.match(actions, /일시 정지[\s\S]*업로드 취소/);
  assert.match(actions, /\{done \? \(\s*<>[\s\S]*?<button type="button" className="btn btn-secondary drop-action-start" onClick=\{\(\) => void cancelUpload\(\)\}>업로드 취소<\/button>[\s\S]*?클래스 설정[\s\S]*?업로드 완료/);

  // 두 고르기 단추는 지금 펼침 목록의 두 항목과 같은 일을 한다 (파일 창 · 폴더 창)
  const picks = actions.slice(pickStart, actions.indexOf(") : pendingClassResolution ? null : (", pickStart));
  assert.match(picks, /onClick=\{\(\) => fileRef\.current\?\.click\(\)\}>\s*<Icon name="upload" size=\{18\} \/>파일 · ZIP 선택/);
  assert.match(picks, /onClick=\{\(\) => folderRef\.current\?\.click\(\)\}>\s*<Icon name="folder-up" size=\{18\} \/>폴더 선택/);
  assert.equal(picks.match(/disabled=\{project === null \|\| busy \|\| collecting\}/g).length, 2);
  assert.doesNotMatch(uploadPage, /role="menu" aria-label="올릴 것 고르기"|setPickOpen/);
  // 5차: 숨은 파일 · 폴더 입력은 Tab 에서 빠진다 — 두 단추가 연다
  assert.equal(uploadPage.match(/className="sr-only" type="file" multiple tabIndex=\{-1\}/g)?.length, 2);

  const uploadStartButton = actions.slice(buttonStart, buttonEnd);
  assert.match(uploadStartButton, /onClick=\{\(\) => void startUpload\(\)\}/);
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
  const { createUploadPlan, groupUploadSources, datasetNameWithSuffix } = await loadUploadGrouping();
  const longName = "가".repeat(255);
  const plan = createUploadPlan(
    groupUploadSources([
      { key: "folder:1", name: longName, kind: "folder", files: [item("a.jpg")] },
      { key: "folder:2", name: longName, kind: "folder", files: [item("b.jpg")] },
    ]),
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
    groupUploadSources([{ key: "folder:1", name: "source", kind: "folder", files: [item("a.jpg")] }]),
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
  assert.match(uploadPage, /"데이터셋 이름을 입력해야 업로드를 시작할 수 있습니다\."/);
  assert.match(uploadPage, /개 항목을 데이터셋 하나로 올립니다\./);
  assert.match(uploadPage, /placeholder="데이터셋 이름 입력"/);
  assert.match(uploadPage, /한 번에 올릴 수 있는 항목은 최대 200개입니다\./);
  assert.equal(uploadPage.match(/한 번에 올릴 수 있는 폴더·ZIP은 최대 200개입니다\./g).length, 2);
  assert.doesNotMatch(uploadPage, /병합|각각 데이터셋으로 업로드/);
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
  assert.match(uploadPage, /uploadDatasetResults\[unit\.key\] \? 1 : 0/);
  assert.match(uploadPage, /\{completedUploadItemCount\}\/\{uploadPlan\.length\}개 완료/);
  assert.match(uploadPage, /selectionLockedRef\.current = true/);
  assert.match(uploadPage, /if \(selectionLockedRef\.current\) return/);
  assert.match(uploadPage, /if \(busy \|\| collecting \|\| hasUploadTargets\) return/);
  assert.match(
    uploadPage,
    /collectDroppedSources\(event\.dataTransfer, setCollectionProgress\)/,
  );
  assert.match(uploadPage, /disabled=\{busy \|\| collecting \|\| hasUploadTargets/);
  assert.match(uploadPage, /개 항목은 완료되었습니다\./);
  assert.match(uploadPage, /개 전송 배치는 서버에 보존되었습니다\. 재시도하면 이어서 진행합니다\./);
  assert.match(uploadPage, /summaryScope: String\(targetId\)/);
  assert.match(uploadPage, /detail\.status !== "ready"/);
  assert.match(uploadPage, /uploadPlan\.length > 200/);
  // 묶음이 둘 이상이면 이름을 실어 한 번만 공개를 부르고, 서버의 합치기 작업을 기다린다
  assert.match(uploadPage, /const name = uploadPlan\.length > 1 \? datasetName\.trim\(\) : undefined;/);
  assert.match(uploadPage, /mergeJobRef\.current \?\? await commitUploadDatasets\(Object\.values\(targetsRef\.current\), workspaceId, name\)/);
  assert.match(uploadPage, /await waitForUploadMerge\(reserved, workspaceId, signal\);/);
  assert.match(uploadPage, /await waitForUploadMerge[\s\S]*?committedRef\.current = reserved\.datasets;[\s\S]*?navigateWithinApp\(appHref\("\/projects"\)\)/);
  assert.doesNotMatch(uploadPage, /mergeDatasets|extendMergedDataset|forMerge|for_merge/);
  assert.match(apiClient, /const body = name === undefined \? \{ dataset_ids: ids \} : \{ dataset_ids: ids, name \};/);
  assert.doesNotMatch(apiClient, /for_merge/);
  assert.doesNotMatch(appCss, /\.upload-mode-options/);
  assert.doesNotMatch(appCss, /\.upload-mode-option:has\(input:checked\)/);
});

test("the upload page offers no existing merged dataset to append to", () => {
  assert.doesNotMatch(uploadPage, /upload-merge-target|mergeIntoDatasetId|mergedUploadTargets|selectedMergedDataset/);
  assert.doesNotMatch(uploadPage, /type="radio"/);
  assert.doesNotMatch(appCss, /upload-merge-target/);
});

test("upload-created datasets request a hidden draft", () => {
  assert.match(
    uploadApi,
    /body: JSON\.stringify\(\{ name, project_id: projectId, upload_draft: true, await_commit: true \}\)/,
  );
});
