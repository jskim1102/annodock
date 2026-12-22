import assert from "node:assert/strict";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

// 2026-12-21 프로젝트 화면 검토 반영: 툴바 · 프로젝트 줄 · 데이터셋 줄 · 통합 창의 동작.
const ready = { ...dataset, is_merged: false };
const items = [1, 2, 3].map(id => ({
  ...project, id, name: `프로젝트${id}`, label_type: "bbox", updated_at: `2026-12-0${id}T00:00:00Z`,
  classes: [{ class_id: 0, name: id === 3 ? "차량" : "사람", color: "#abcdef" }],
  datasets: [{ ...ready, id: 10 + id, project_id: id, name: `데이터${id}`, thumbnail_image_id: 500 + id }],
}));
// 썸네일이 있는 본보기는 이미지 주소를 만든다
const imageResourceUrl = (id, size) => `/images/${id}/${size}`;
const byLabel = (view, label) => view.find(node => node.props["aria-label"] === label);
const within = (root, predicate) => {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) stack.push(...node);
    else if (node && typeof node === "object") {
      if (predicate(node)) return node;
      stack.push(node.props?.children);
    }
  }
};
const card = (view, id) => view.find(node => node.type === "article" && node.props["aria-labelledby"] === `project-title-${id}`);

test("search can be cleared with its button or Escape, and the ready filter is a switch", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items }, imageResourceUrl });
  const input = () => view.find(node => node.type === "input" && node.props.placeholder === "프로젝트 또는 데이터셋 검색");
  const shown = () => items.filter(({ id }) => card(view, id)).length;
  assert.equal(byLabel(view, "검색어 지우기"), undefined);
  input().props.onChange({ target: { value: "데이터2" } });
  assert.equal(shown(), 1);
  byLabel(view, "검색어 지우기").props.onClick();
  assert.equal(input().props.value, "");
  assert.equal(shown(), 3);
  input().props.onChange({ target: { value: "없는 이름" } });
  assert.match(view.text(), /검색 결과가 없습니다\./);
  input().props.onKeyDown({ key: "Escape" });
  assert.equal(shown(), 3);

  const ready = () => view.find(node => node.props.role === "switch");
  assert.equal(textOf(ready()), "준비된 것만");
  assert.equal(ready().props["aria-checked"], false);
  ready().props.onClick();
  assert.equal(ready().props["aria-checked"], true);
});

test("one button expands or collapses every listed project", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items }, imageResourceUrl });
  const expanded = () => items.filter(({ name }) => byLabel(view, `${name} 접기`)).length;
  view.button("모두 펼치기").props.onClick();
  assert.equal(expanded(), 3);
  view.button("모두 접기").props.onClick();
  assert.equal(expanded(), 0);
  byLabel(view, "프로젝트1 펼치기").props.onClick();
  // 하나라도 접혀 있으면 다시 '모두 펼치기'
  assert.ok(view.button("모두 펼치기"));
});

test("a project row shows up to three dataset thumbnails, or the folder mark without any", async t => {
  const thumbs = [1, 2, 3, 4].map(i => ({ ...ready, id: 20 + i, thumbnail_image_id: 600 + i }));
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items: [
    { ...project, id: 1, name: "그림 넷", datasets: thumbs },
    { ...project, id: 2, name: "그림 없음", datasets: [{ ...ready, id: 30, thumbnail_image_id: null }] },
  ] }, imageResourceUrl });
  const mosaic = within(card(view, 1), node => node.props?.className === "project-mosaic");
  assert.equal(mosaic.props["aria-hidden"], "true");
  assert.equal(mosaic.props.children.length, 3);
  assert.equal(within(card(view, 1), node => node.props?.className === "project-folder-tile"), undefined);
  assert.equal(within(card(view, 2), node => node.props?.className === "project-mosaic"), undefined);
  assert.ok(within(card(view, 2), node => node.props?.className === "project-folder-tile"));
});

test("a dataset row opens the viewer from its name and its labelling button; the thumbnail stays out of the Tab order", async t => {
  const shared = { ...ready, id: 41, name: "같은 용량", storage_bytes: 100, physical_storage_bytes: 100 };
  const deduped = { ...ready, id: 42, name: "나눠 쓰는 용량", storage_bytes: 100, physical_storage_bytes: 40 };
  const pending = { ...ready, id: 43, name: "처리 중", status: "processing" };
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: { items: [{ ...project, datasets: [shared, deduped, pending] }] },
  });
  byLabel(view, "도로 프로젝트 펼치기").props.onClick();
  assert.equal(byLabel(view, "같은 용량 라벨링").props.href, "/datasets/41/viewer");
  assert.equal(byLabel(view, "처리 중 라벨링"), undefined);
  const thumb = view.find(node => node.type === "a" && node.props.className === "dataset-thumb");
  assert.equal(thumb.props.tabIndex, -1);
  assert.equal(thumb.props["aria-hidden"], "true");
  // 용량은 한 줄 — 참조와 실제 점유가 다를 때만 둘째 줄이 붙는다
  const usage = view.find(node => node.props.className === "dataset-storage-usage" && /실제 점유 100/.test(node.props.title));
  assert.equal(usage.props.children.filter(Boolean).length, 1);
  const split = view.find(node => node.props.className === "dataset-storage-usage" && /실제 점유 40/.test(node.props.title));
  assert.match(textOf(split), /실제 점유/);
});

test("the dataset menu focuses its first item, not delete", async t => {
  const view = await harness(t, "ProjectsPage", "owner");
  byLabel(view, "도로 프로젝트 펼치기").props.onClick();
  byLabel(view, "합친 데이터 메뉴").props.onClick();
  const first = view.find(node => node.props.role === "menuitem");
  assert.equal(textOf(first), "이름 변경");
  assert.ok(first.props.ref, "the first item takes the opening focus");
  assert.equal(view.button("삭제").props.ref, undefined);
});

test("consolidation starts from one project's menu and the others are picked inside the dialog", async t => {
  const merged = { ...items[0], id: 9, name: "프로젝트1 통합" };
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items }, mergeProjects: merged, imageResourceUrl });
  assert.equal(byLabel(view, "프로젝트1 프로젝트 선택"), undefined, "project rows have no checkbox");
  byLabel(view, "프로젝트2 메뉴").props.onClick();
  view.button("다른 프로젝트와 통합").props.onClick();

  const pick = name => byLabel(view, `${name} 프로젝트 선택`);
  const submit = () => view.find(node => node.type === "button" && node.props.type === "submit");
  // 메뉴를 연 프로젝트는 이미 골라져 있고 뺄 수 없다
  assert.equal(pick("프로젝트2").props["aria-checked"], true);
  assert.equal(pick("프로젝트2").props.disabled, true);
  assert.equal(pick("프로젝트1").props["aria-checked"], false);
  assert.equal(submit().props.disabled, true);
  assert.match(view.text(), /함께 통합할 프로젝트를 하나 이상 고르세요\./);
  assert.match(view.text(), /결과 클래스 1개/);

  pick("프로젝트3").props.onClick();
  assert.equal(pick("프로젝트3").props["aria-checked"], true);
  assert.equal(textOf(submit()), "2개 프로젝트 통합");
  // 고른 프로젝트가 바뀌면 결과 클래스를 다시 만든다 (사람 + 차량)
  assert.match(view.text(), /결과 클래스 2개/);
  pick("프로젝트1").props.onClick();
  assert.match(view.text(), /결과 클래스 2개 · 겹치는 클래스 1개 통합/);
  pick("프로젝트1").props.onClick();

  view.find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  await view.flush();
  const [, input] = view.context.calls.find(([name]) => name === "mergeProjects");
  assert.deepEqual(input.projects, [
    { project_id: 2, expected_updated_at: "2026-12-02T00:00:00Z" },
    { project_id: 3, expected_updated_at: "2026-12-03T00:00:00Z" },
  ]);
  assert.deepEqual(input.classes.map(row => row.name), ["사람", "차량"]);
  // 통합된 둘은 목록에서 빠지고 결과 프로젝트가 펼쳐진다
  assert.ok(byLabel(view, "프로젝트1 통합 접기"));
  assert.ok(card(view, 1));
  assert.equal(card(view, 2), undefined);
  assert.equal(card(view, 3), undefined);
});
