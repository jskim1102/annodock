import assert from "node:assert/strict";
import test from "node:test";
import { harness, project } from "./helpers/page-harness.mjs";

for (const labelType of ["bbox", "polygon"]) {
  test(`upload explains ${labelType} formats only after project arrives`, async t => {
    let resolve;
    const pending = new Promise(yes => { resolve = yes; });
    const h = await harness(t, "UploadPage", "owner", {}, { getProject: () => pending });
    assert.doesNotMatch(h.text(), /자동 감지|YOLO|COCO|VOC|LabelMe/);
    assert.match(h.text(), /0개 항목 · 0개 파일 선택됨/);
    resolve({ ...project, label_type: labelType });
    await h.flush();
    assert.ok(h.text().includes(labelType === "polygon"
      ? "YOLO / COCO / LabelMe 자동 감지" : "YOLO / COCO / VOC / LabelMe 자동 감지"));
    if (labelType === "polygon") assert.doesNotMatch(h.text(), /VOC/);
  });
}

test("failed project lookup leaves only counts without a format list", async t => {
  const h = await harness(t, "UploadPage", "owner", {}, { getProject: () => Promise.reject(new Error("조회 실패")) });
  assert.doesNotMatch(h.text(), /자동 감지|YOLO|COCO|VOC|LabelMe/);
  assert.match(h.text(), /0개 항목 · 0개 파일 선택됨/);
  assert.match(h.text(), /조회 실패/);
});
