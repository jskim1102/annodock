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

// 2026-12-23 사용자: 검색 칸 · "준비된 것만" · "모두 펼치기" 는 없앤다 — 툴바에는 구분 칸과 정렬만 남는다.
test("the list toolbar keeps only the state filter and the sort; an empty state filter says so", async t => {
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items }, imageResourceUrl });
  const shown = () => items.filter(({ id }) => card(view, id)).length;
  const toolbar = view.find(node => node.props?.className === "project-toolbar");
  assert.equal(within(toolbar, node => node.type === "input"), undefined);
  assert.equal(within(toolbar, node => node.props?.role === "switch"), undefined);
  assert.equal(within(toolbar, node => node.type === "button" && /모두 (펼치기|접기)/.test(textOf(node))), undefined);
  assert.doesNotMatch(textOf(toolbar), /준비된 것만|검색/);
  assert.ok(within(toolbar, node => node.props?.role === "radiogroup"));
  assert.ok(within(toolbar, node => node.type === "SelectMenu" && node.props.ariaLabel === "정렬"));

  assert.equal(shown(), 3);
  const radio = label => view.find(node => node.props?.role === "radio" && textOf(node).startsWith(label));
  radio("완료").props.onClick();
  assert.equal(shown(), 0);
  assert.equal(textOf(view.find(node => node.props?.className === "project-search-empty")), "해당하는 프로젝트가 없습니다.");
  // 프로젝트는 줄마다 따로 펼친다
  radio("전체").props.onClick();
  byLabel(view, "프로젝트1 펼치기").props.onClick();
  assert.ok(byLabel(view, "프로젝트1 접기"));
  assert.ok(byLabel(view, "프로젝트2 펼치기"));
});

test("returning to projects paints the last list while refreshing, including an empty response", async t => {
  let reply = { items };
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: () => reply, imageResourceUrl });
  view.unmount();
  let finish;
  reply = new Promise(resolve => { finish = resolve; });
  assert.ok(card(view, 1));
  assert.doesNotMatch(view.text(), /프로젝트를 불러오는 중/);
  finish({ items: [] });
  await view.flush();
  assert.equal(card(view, 1), undefined);
  view.unmount();
  assert.match(view.text(), /프로젝트가 없습니다/);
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

test("a ready dataset opens from its name and thumbnail with one keyboard stop", async t => {
  const shared = { ...ready, id: 41, name: "같은 용량", storage_bytes: 100, physical_storage_bytes: 100 };
  const deduped = { ...ready, id: 42, name: "나눠 쓰는 용량", storage_bytes: 100, physical_storage_bytes: 40 };
  const pending = { ...ready, id: 43, name: "처리 중", status: "processing" };
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: { items: [{ ...project, datasets: [shared, deduped, pending] }] },
  });
  byLabel(view, "도로 프로젝트 펼치기").props.onClick();
  const name = view.find(node => node.type === "a" && node.props.className === "dataset-name");
  assert.equal(name.props.href, "/datasets/41/viewer");
  assert.equal(view.find(node => node.props.href === "/datasets/43/viewer"), undefined);
  assert.equal(byLabel(view, "처리 중 완료"), undefined);
  const thumb = view.find(node => node.type === "a" && node.props.className === "dataset-thumb");
  assert.equal(thumb.props.href, name.props.href);
  assert.equal(thumb.props.tabIndex, -1);
  assert.equal(thumb.props["aria-hidden"], "true");
  // 용량은 한 줄 — 참조와 실제 점유가 다를 때만 둘째 줄이 붙는다
  const usage = view.find(node => node.props.className === "dataset-storage-usage" && /실제 점유 100/.test(node.props.title));
  assert.equal(usage.props.children.filter(Boolean).length, 1);
  const split = view.find(node => node.props.className === "dataset-storage-usage" && /실제 점유 40/.test(node.props.title));
  assert.match(textOf(split), /실제 점유/);
  assert.equal(byLabel(view, "처리 중 선택").props.disabled, true);
  byLabel(view, "처리 중 메뉴").props.onClick();
  view.button("삭제").props.onClick();
  assert.match(textOf(byLabel(view, "삭제 대상 데이터셋")), /처리 중 \(#43\)/);
});

test("a ready dataset menu focuses rename and leaves deletion to the selection bar", async t => {
  const view = await harness(t, "ProjectsPage", "owner");
  byLabel(view, "도로 프로젝트 펼치기").props.onClick();
  byLabel(view, "합친 데이터 메뉴").props.onClick();
  const first = view.find(node => node.props.role === "menuitem");
  assert.equal(textOf(first), "이름 변경");
  assert.ok(first.props.ref, "the first item takes the opening focus");
  assert.equal(view.button("삭제"), undefined);
});

test("selection deletion confirms all checked rows, keeps them on cancel or conflict and clears on success", async t => {
  let blocked = true;
  let projects = items;
  const view = await harness(t, "ProjectsPage", "admin", {}, {
    getProjects: () => ({ items: projects }), imageResourceUrl,
    deleteDatasets: ids => {
      if (blocked) throw new Error("학습 중인 데이터셋입니다.");
      projects = items.map(item => ({ ...item, datasets: item.datasets.filter(row => !ids.includes(row.id)) }));
    },
  });
  const mutations = () => view.context.calls.filter(([name]) => name === "deleteDatasets");
  for (const label of ["프로젝트1 펼치기", "데이터1 선택", "프로젝트1 접기", "프로젝트2 펼치기", "데이터2 선택"]) {
    byLabel(view, label).props.onClick();
  }
  view.button("삭제").props.onClick();
  const targets = textOf(byLabel(view, "삭제 대상 데이터셋"));
  assert.match(targets, /2개.*데이터1 \(#11\).*데이터2 \(#12\)/);
  assert.doesNotMatch(targets, /데이터3/);
  view.button("취소").props.onClick();
  assert.deepEqual(mutations(), []);
  view.button("삭제").props.onClick();
  view.button("데이터셋 삭제").props.onClick();
  await view.flush();
  assert.match(view.text(), /학습 중인 데이터셋입니다/);
  assert.equal(byLabel(view, "데이터2 선택").props["aria-checked"], true);
  assert.deepEqual(mutations(), [["deleteDatasets", [11, 12]]]);
  assert.equal(view.context.calls.some(([name]) => name === "invalidateStorageQuotaCache"), false);
  blocked = false;
  view.button("데이터셋 삭제").props.onClick();
  await view.flush();
  assert.equal(view.button("삭제"), undefined);
  assert.equal(byLabel(view, "데이터2 선택"), undefined);
  assert.equal(view.context.calls.filter(([name]) => name === "invalidateStorageQuotaCache").length, 1);
  byLabel(view, "프로젝트3 펼치기").props.onClick();
  assert.ok(byLabel(view, "데이터3 선택"));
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


test("an owner confirms datasets at any progress and can undo from the menu", async t => {
  const finished = { total: 10, unlabeled: 0, in_progress: 0, labeled: 10 };
  const full = { ...ready, id: 51, name: "다 한 것", progress: finished };
  const partial = { ...ready, id: 52, name: "남은 것" };
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: { items: [{ ...project, datasets: [full, partial] }] },
    setDatasetLabelingConfirmed: (id, confirmed) => ({ id, labeling_confirmed_at: confirmed ? "2026-12-23T01:00:00Z" : null }),
  });
  byLabel(view, "도로 프로젝트 펼치기").props.onClick();
  const calls = () => view.context.calls.filter(([name]) => name === "setDatasetLabelingConfirmed").map(call => call.slice(1));
  const badge = () => view.find(node => node.props?.className === "dataset-confirmed");
  const state = () => textOf(view.find(node => node.props?.className?.startsWith?.("project-state")));

  assert.equal(textOf(byLabel(view, "다 한 것 완료")), "완료");
  assert.equal(textOf(byLabel(view, "남은 것 완료")), "완료");
  assert.equal(badge(), undefined);
  assert.equal(state(), "진행 중");

  byLabel(view, "다 한 것 완료").props.onClick();
  await view.flush();
  assert.deepEqual(calls(), [[51, true]]);
  assert.equal(textOf(badge()), "완료됨");
  assert.equal(byLabel(view, "다 한 것 완료"), undefined);

  // 해제는 줄의 메뉴에서 — 확정된 데이터셋에만 항목이 있다
  byLabel(view, "남은 것 메뉴").props.onClick();
  assert.equal(view.button("완료 취소"), undefined);
  byLabel(view, "남은 것 메뉴").props.onClick();
  assert.equal(state(), "진행 중");
  byLabel(view, "남은 것 완료").props.onClick();
  await view.flush();
  assert.equal(state(), "완료");
  byLabel(view, "다 한 것 메뉴").props.onClick();
  view.button("완료 취소").props.onClick();
  await view.flush();
  assert.deepEqual(calls(), [[51, true], [52, true], [51, false]]);
  assert.equal(state(), "진행 중");
  assert.ok(byLabel(view, "다 한 것 완료"));
});

test("confirming every dataset makes the project done; a labeller sees the result but cannot confirm", async t => {
  const finished = { total: 10, unlabeled: 0, in_progress: 0, labeled: 10 };
  const items = [{ ...project, datasets: [
    { ...ready, id: 61, name: "확정한 것", progress: finished, labeling_confirmed_at: "2026-12-23T00:00:00Z" },
    { ...ready, id: 62, name: "확정 전", progress: finished },
  ] }];
  const state = view => textOf(view.find(node => node.props?.className?.startsWith?.("project-state")));
  const admin = await harness(t, "ProjectsPage", "admin", {}, {
    getProjects: { items },
    setDatasetLabelingConfirmed: (id) => ({ id, labeling_confirmed_at: "2026-12-23T01:00:00Z" }),
  });
  byLabel(admin, "도로 프로젝트 펼치기").props.onClick();
  // 이미지는 전부 완료지만 하나가 확정 전이라 아직 완료가 아니다
  assert.equal(state(admin), "진행 중");
  byLabel(admin, "확정 전 완료").props.onClick();
  await admin.flush();
  assert.equal(state(admin), "완료");

  const editor = await harness(t, "ProjectsPage", "editor", {}, { getProjects: { items } });
  byLabel(editor, "도로 프로젝트 펼치기").props.onClick();
  assert.equal(textOf(editor.find(node => node.props?.className === "dataset-confirmed")), "완료됨");
  assert.equal(byLabel(editor, "확정 전 완료"), undefined);
});
