import assert from "node:assert/strict";
import test from "node:test";
import { harness, project, textOf, submitTraining } from "./helpers/page-harness.mjs";
const roles = ["owner", "editor", null];

test("an editor can create a project from the direct new-project route", async t => {
  const input = { name: "팀 프로젝트", label_type: "bbox" };
  const view = await harness(t, "ProjectsPage", "editor", { initialDialogOpen: true }, {
    getProjects: { items: [] },
    createProject: { ...project, ...input, datasets: [] },
  });
  const dialog = () => view.find(node => node.type === "NewProjectDialog");
  await dialog().props.onCreate(input);
  await view.flush();
  assert.deepEqual(view.context.calls.filter(([name]) => name === "createProject"), [["createProject", input]]);
  assert.equal(dialog(), undefined);
  assert.match(view.text(), /팀 프로젝트/);
  assert.ok(view.find(node => node.props?.href === "/upload?project_id=31"));
  assert.equal(view.find(node => node.props?.["aria-label"] === "팀 프로젝트 메뉴"), undefined);
});

for (const role of roles) {
  const manage = role === "owner";
  const member = manage || role === "editor";
  test(`ProjectsPage ${role} controls project creation, row actions, upload and training`, async (t) => {
    const view = await harness(t, "ProjectsPage", role);
    assert.match(view.text(), /도로 프로젝트/);
    assert.equal(Boolean(view.button("새 프로젝트")), member);
    const menu = view.find((node) => node.props?.["aria-label"] === "도로 프로젝트 메뉴");
    assert.equal(Boolean(menu), manage);
    view.find((node) => node.props?.["aria-label"] === "도로 프로젝트 펼치기").props.onClick();
    await view.flush();
    assert.equal(Boolean(view.find((node) => node.type === "a" && node.props.href === "/upload?project_id=31")), member);
    assert.equal(view.find((node) => node.props?.className === "selection-bar"), undefined);
    view.find((node) => node.props?.["aria-label"] === "합친 데이터 선택").props.onClick();
    assert.equal(Boolean(view.find((node) => node.props?.className === "selection-bar")), member);
    for (const action of ["AI 학습", "오토 라벨링"]) {
      assert.equal(Boolean(view.find((node) => node.type === "a" && textOf(node).trim() === action)), member);
    }
    assert.equal(Boolean(view.button("완료")), member);
    view.find(node => node.type === "DatasetProgressCell").props.onOpen();
    const panel = view.find(node => node.type === "DatasetProgressPanel");
    assert.equal(panel.props.canManage, manage);
    panel.props.onClose();
    assert.equal(Boolean(view.button("삭제")), manage);
    assert.equal(view.find(node => node.type === "a" && node.props.className === "dataset-name").props.href, "/datasets/91/viewer");
    assert.equal(view.find(node => node.type === "a" && /^(라벨링|보기)$/.test(textOf(node).trim())), undefined);
    for (const label of ["병합", "분리"]) assert.equal(view.button(label), undefined);
    if (manage) {
      menu.props.onClick();
      assert.equal(view.button("팀으로 이동")?.props.role, "menuitem");
      for (const label of ["이름 변경", "클래스 수정", "삭제"]) {
        assert.equal(view.button(label)?.props.role, "menuitem");
      }
    } else {
      assert.equal(view.find((node) => node.props?.role === "menuitem"), undefined);
    }
    view.button("새 프로젝트")?.props.onClick();
    assert.equal(Boolean(view.find((node) => node.type === "NewProjectDialog")), member);
    assert.equal(view.context.calls.some(([name]) => /^(create|delete|rename|merge|transfer|start)/.test(name)), false);
  });

  test(`ProjectsPage gives ${role} actionable guidance when the team has no projects`, async (t) => {
    const view = await harness(t, "ProjectsPage", role, {}, { getProjects: { items: [] } });
    const emptyState = view.find((node) => node.props?.className === "card project-empty-state");
    assert.equal(textOf(emptyState), "프로젝트가 없습니다." + (
      member ? "새 프로젝트를 만들어 시작하세요." : "워크스페이스 권한을 확인해 주세요."
    ));
  });

  test(`TrainPage direct access by ${role} requires membership before a training mutation`, async (t) => {
    const view = await harness(t, "TrainPage", role, { datasetId: 91 });
    const form = view.find((node) => node.type === "form");
    assert.equal(Boolean(form), member);
    assert.equal(view.button("클래스 맞추기"), undefined);
    assert.equal(Boolean(view.button("학습 시작")), member);
    if (member) {
      assert.equal(view.button("학습 시작").props.disabled, false);
      await submitTraining(view);
      const requests = view.context.calls.filter(([name]) => name === "startTraining");
      assert.equal(requests.length, 1);
      assert.equal(requests[0][1], 91);
      assert.equal(requests[0][2].weights, "yolo26s.pt");
      assert.deepEqual(view.context.navigated, ["/runs/501"]);
    } else {
      assert.match(view.text(), /학습 권한을 확인해 주세요/);
      assert.equal(view.context.calls.filter(([name]) => name === "startTraining").length, 0);
      assert.deepEqual(view.context.navigated, []);
    }
  });

  test(`UploadPage direct access by ${role} offers upload without any merge target choice`, async (t) => {
    const view = await harness(t, "UploadPage", role);
    assert.equal(Boolean(view.find((node) => node.type === "input" && node.props.type === "file")), member);
    // v3: 고르기는 놓는 칸 안의 두 단추 — 권한이 없으면 둘 다 없다
    assert.equal(Boolean(view.button("파일 · ZIP 선택")), member);
    assert.equal(Boolean(view.button("폴더 선택")), member);
    assert.equal(Boolean(view.find((node) => node.type === "input" && node.props.type === "radio")), false);
    assert.doesNotMatch(view.text(), /기존 병합 데이터셋에 포함/);
    if (member) {
      assert.ok(view.find((node) => node.type === "input" && node.props.readOnly && node.props.value === "도로 프로젝트"));
      // 펼침 목록 없이 곧바로 파일 · 폴더 창을 연다
      assert.equal(Boolean(view.find((node) => node.props?.role === "menu")), false);
      assert.equal(view.button("파일 · ZIP 선택").props.disabled, false);
      assert.equal(view.button("폴더 선택").props.disabled, false);
    } else {
      assert.match(view.text(), /업로드 권한을 확인해 주세요/);
    }
    assert.equal(view.context.calls.some(([name]) => /^(create|begin|prepare|transfer|complete|merge|extend)/.test(name)), false);
  });

  if (!member) continue;
  const run = { id: 77, state: "running", weights: "yolo26n.pt", epoch: 2, epochs: 5, dataset_name: "도로" };
  test(`${role} can inspect training history, only owners can delete`, async t => {
    const list = await harness(t, "RunsPage", role, {}, {
      getRuns: { items: [run], total: 1, other_total: 0 },
    });
    assert.match(list.text(), /도로/);
    assert.equal(Boolean(list.button("선택한 run 삭제")), manage);
    assert.equal(Boolean(list.find(node => node.props?.["aria-label"] === "run 77 선택")), manage);
  });

  test(`${role} can inspect training details, only owners can cancel`, async t => {
    const detail = await harness(t, "RunDetailPage", role, { runId: 77 }, {
      getRunStatus: run, getRunMetrics: [], getRunLog: () => new Promise(() => {}),
    });
    assert.match(detail.text(), /도로/);
    assert.equal(Boolean(detail.button("취소")), manage);
  });
}
