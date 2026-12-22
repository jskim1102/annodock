import assert from "node:assert/strict";
import test from "node:test";
import { harness, textOf, dataset, project, settle, submitTraining } from "./helpers/page-harness.mjs";
const roles = ["owner", "admin", "editor", "viewer"];

for (const role of roles) {
  const manage = role === "owner" || role === "admin";
  const upload = role !== "viewer";
  test(`ProjectsPage ${role} controls project creation, row actions, upload and training`, async (t) => {
    const view = await harness(t, "ProjectsPage", role);
    assert.match(view.text(), /도로 프로젝트/);
    assert.equal(Boolean(view.button("새 프로젝트")), manage);
    const menu = view.find((node) => node.props?.["aria-label"] === "도로 프로젝트 메뉴");
    assert.equal(Boolean(menu), manage);
    view.find((node) => node.props?.["aria-label"] === "도로 프로젝트 펼치기").props.onClick();
    await view.flush();
    assert.equal(Boolean(view.find((node) => node.type === "a" && node.props.href === "/upload?project_id=31")), upload);
    // 데이터셋은 누구나 고를 수 있지만(클래스별 장수 보기), 학습을 여는 선택 바는 관리자에게만 나온다
    assert.equal(view.find((node) => node.props?.className === "selection-bar"), undefined);
    view.find((node) => node.props?.["aria-label"] === "합친 데이터 선택").props.onClick();
    assert.equal(Boolean(view.find((node) => node.props?.className === "selection-bar")), manage);
    assert.equal(Boolean(view.find((node) => node.type === "a" && textOf(node).trim() === "AI 학습")), manage);
    assert.equal(Boolean(view.button("삭제")), manage);
    assert.equal(view.find(node => node.type === "a" && node.props.className === "dataset-name").props.href, "/datasets/91/viewer");
    assert.equal(view.find(node => node.type === "a" && /^(라벨링|보기)$/.test(textOf(node).trim())), undefined);
    for (const label of ["병합", "분리"]) assert.equal(view.button(label), undefined);
    if (manage) {
      menu.props.onClick();
      // 프로젝트가 하나뿐이면 통합 항목은 없다
      assert.equal(view.button("다른 프로젝트와 통합"), undefined);
      for (const label of ["이름 변경", "클래스 수정", "삭제"]) {
        assert.equal(view.button(label)?.props.role, "menuitem");
      }
      view.button("새 프로젝트").props.onClick();
      assert.ok(view.find((node) => node.type === "NewProjectDialog"));
    } else {
      assert.equal(view.find((node) => node.props?.role === "menuitem"), undefined);
      assert.equal(view.find((node) => node.type === "NewProjectDialog"), undefined);
    }
    assert.equal(view.context.calls.some(([name]) => /^(create|delete|rename|merge|start)/.test(name)), false);
  });

  test(`ProjectsPage gives ${role} actionable guidance when the team has no projects`, async (t) => {
    const view = await harness(t, "ProjectsPage", role, {}, { getProjects: { items: [] } });
    const emptyState = view.find((node) => node.props?.className === "card project-empty-state");
    assert.equal(textOf(emptyState), "프로젝트가 없습니다." + (
      manage ? "새 프로젝트를 만들어 시작하세요." : "팀 관리자가 프로젝트를 만들면 여기에 보여요."
    ));
  });

  test(`TrainPage direct access by ${role} requires admin before a training mutation`, async (t) => {
    const view = await harness(t, "TrainPage", role, { datasetId: 91 });
    const form = view.find((node) => node.type === "form");
    assert.equal(Boolean(form), manage);
    assert.equal(view.button("클래스 맞추기"), undefined);
    assert.equal(Boolean(view.button("학습 시작")), manage);
    if (manage) {
      assert.equal(view.button("학습 시작").props.disabled, false);
      await submitTraining(view);
      const requests = view.context.calls.filter(([name]) => name === "startTraining");
      assert.equal(requests.length, 1);
      assert.equal(requests[0][1], 91);
      assert.equal(requests[0][2].weights, "yolo26s.pt");
      assert.deepEqual(view.context.navigated, ["/runs/501"]);
    } else {
      assert.match(view.text(), /관리자 이상만 학습을 시작할 수 있어요/);
      assert.equal(view.context.calls.filter(([name]) => name === "startTraining").length, 0);
      assert.deepEqual(view.context.navigated, []);
    }
  });

  test(`UploadPage direct access by ${role} offers upload without any merge target choice`, async (t) => {
    const view = await harness(t, "UploadPage", role);
    assert.equal(Boolean(view.find((node) => node.type === "input" && node.props.type === "file")), upload);
    // v3: 고르기는 놓는 칸 안의 두 단추 — 권한이 없으면 둘 다 없다
    assert.equal(Boolean(view.button("파일 · ZIP 선택")), upload);
    assert.equal(Boolean(view.button("폴더 선택")), upload);
    assert.equal(Boolean(view.find((node) => node.type === "input" && node.props.type === "radio")), false);
    assert.doesNotMatch(view.text(), /기존 병합 데이터셋에 포함/);
    if (upload) {
      assert.ok(view.find((node) => node.type === "input" && node.props.readOnly && node.props.value === "도로 프로젝트"));
      // 펼침 목록 없이 곧바로 파일 · 폴더 창을 연다
      assert.equal(Boolean(view.find((node) => node.props?.role === "menu")), false);
      assert.equal(view.button("파일 · ZIP 선택").props.disabled, false);
      assert.equal(view.button("폴더 선택").props.disabled, false);
    } else {
      assert.match(view.text(), /라벨러 이상만 업로드할 수 있어요/);
    }
    assert.equal(view.context.calls.some(([name]) => /^(create|begin|prepare|transfer|complete|merge|extend)/.test(name)), false);
  });
}
