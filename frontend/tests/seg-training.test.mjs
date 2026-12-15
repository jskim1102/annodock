import assert from "node:assert/strict";
import test from "node:test";
import { harness, project } from "./helpers/page-harness.mjs";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

for (const labelType of ["bbox", "polygon"]) {
  test(`${labelType} training kind stays hidden until project type arrives`, async t => {
    const pending = deferred();
    const h = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
      getTrainingInputs: () => pending.promise,
    });
    assert.doesNotMatch(h.text(), /박스 · 객체 탐지 학습|다각형 · 세그멘테이션 학습/);
    pending.resolve({ ...project, project_id: project.id, label_type: labelType });
    await h.flush();
    assert.ok(h.text().includes(labelType === "polygon" ? "다각형 · 세그멘테이션 학습" : "박스 · 객체 탐지 학습"));
  });

  test(`dataset change clears the old ${labelType} training kind while loading the next project`, async t => {
    const props = { datasetId: 91 };
    const next = deferred();
    let requests = 0;
    const h = await harness(t, "TrainPage", "owner", props, {
      getTrainingInputs: () => ++requests === 1 ? { ...project, project_id: project.id, label_type: labelType } : next.promise,
    });
    assert.match(h.text(), /박스 · 객체 탐지 학습|다각형 · 세그멘테이션 학습/);
    props.datasetId = 92;
    await h.flush();
    assert.doesNotMatch(h.text(), /박스 · 객체 탐지 학습|다각형 · 세그멘테이션 학습/);
    next.resolve({ project_id: project.id, datasets: [{ ...project.datasets[0], id: 92 }], label_type: labelType === "bbox" ? "polygon" : "bbox" });
    await h.flush();
    assert.ok(h.text().includes(labelType === "bbox" ? "다각형 · 세그멘테이션 학습" : "박스 · 객체 탐지 학습"));
  });
}

for (const afterDatasetChange of [false, true]) {
  test(`failed project lookup hides training kind ${afterDatasetChange ? "after dataset change" : "on first load"}`, async t => {
    const props = { datasetId: 91 };
    const failed = deferred();
    let requests = 0;
    const h = await harness(t, "TrainPage", "owner", props, {
      getTrainingInputs: () => afterDatasetChange && ++requests === 1
        ? { ...project, project_id: project.id, label_type: "polygon" } : failed.promise,
    });
    if (afterDatasetChange) {
      props.datasetId = 92;
      await h.flush();
    }
    failed.reject(new Error("프로젝트 유형 조회 실패"));
    await h.flush();
    assert.match(h.text(), /프로젝트 유형 조회 실패/);
    assert.doesNotMatch(h.text(), /박스 · 객체 탐지 학습|다각형 · 세그멘테이션 학습/);
  });
}

test("batch hint explains AutoBatch only when the current value is -1", async t => {
  const h = await harness(t, "TrainPage", "owner", { datasetId: 91 });
  const autoHint = "-1 = 학습 시작 때 GPU 메모리를 재서 자동으로 정함";
  const fixedHint = "모델·최대 해상도 기준 RTX 3090 권장값";
  assert.ok(h.text().includes(fixedHint));
  assert.ok(!h.text().includes(autoHint));
  h.find(node => node.type === "input" && node.props.id === "batch").props.onChange({ target: { value: "-1" } });
  await h.flush();
  assert.ok(h.text().includes(autoHint));
  assert.ok(!h.text().includes(fixedHint));
  h.find(node => node.type === "input" && node.props.id === "batch").props.onChange({ target: { value: "8" } });
  await h.flush();
  assert.ok(h.text().includes(fixedHint));
  assert.ok(!h.text().includes(autoHint));
});

for (const labelType of ["bbox", "polygon"]) {
  test(`${labelType} training page requests only its matching models and submits that type`, async t => {
    const suffix = labelType === "polygon" ? "-seg" : "";
    const models = [..."nsmlx"].map(size => ({ name: `yolo26${size}${suffix}.pt`, type: "preset", size_mb: null }));
    const h = await harness(t, "TrainPage", "owner", { datasetId: 91 }, {
      getTrainingInputs: { ...project, project_id: project.id, label_type: labelType }, getModels: models,
    });
    assert.match(h.text(), labelType === "polygon" ? /세그멘테이션/ : /객체 탐지/);
    assert.deepEqual(h.context.calls.find(([name]) => name === "getModels").slice(0, 2), ["getModels", labelType]);
    const select = h.find(node => node.type === "SelectMenu" && node.props.value === `yolo26s${suffix}.pt`);
    assert.ok(select);
    assert.deepEqual(select.props.options.map(option => option.value), models.map(model => model.name));
    await h.find(node => node.type === "form").props.onSubmit({ preventDefault() {}, currentTarget: { isConnected: true } });
    await h.flush();
    const submit = h.context.calls.find(([name]) => name === "startTraining");
    assert.equal(submit[2].weights, `yolo26s${suffix}.pt`);
  });
}

for (const segment of [false, true]) {
  test(`run chart displays ${segment ? "box and mask" : "box-only"} metrics and latest values`, async t => {
    const metric = { epoch: 1, box_loss: 0.6, cls_loss: 0.4, dfl_loss: 0.2, map50: 0.8, map5095: 0.5,
      seg_loss: segment ? 0.7 : null, mask_map50: segment ? 0.75 : null, mask_map5095: segment ? 0.45 : null, lr: {} };
    const h = await harness(t, "RunDetailPage", "owner", { runId: 77 }, {
      getRunStatus: { id: 77, state: "done", artifacts_deleted_at: null, weights: `yolo26n${segment ? "-seg" : ""}.pt`, dataset_name: "shapes",
        epoch: 1, epochs: 1, split_mode: "2way", ratios: {train: 0.8, valid: 0.2}, training_args: {}, image_counts: {train: 8, valid: 2, test: 0} },
      getRunMetrics: [metric], getRunLog: "done", getRunInferenceImages: {items: [], total: 0, next_cursor: null},
    });
    assert.match(h.text(), /mAP50/);
    assert.ok(h.text().includes(`valid 분할 이미지를 선택하면 실제 ${segment ? "세그멘테이션" : "bbox"} 추론 결과를 표시합니다`));
    if (segment) {
      assert.match(h.text(), /mask mAP50/); assert.match(h.text(), /mask mAP50-95/);
      for (const value of ["0.7000", "0.7500", "0.4500"]) assert.ok(h.text().includes(value));
    } else assert.doesNotMatch(h.text(), /mask mAP/);
  });
}
