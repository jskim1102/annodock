import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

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
const teamBadge = row => within(row, node => node.type === "a" && node.props.className?.includes("project-transfer-team"));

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
  const view = await harness(t, "ProjectsPage", "owner", {}, {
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

const ownerTeam = { id: 72, kind: "team", role: "owner", name: "소유 팀" };
const otherTeam = { id: 73, kind: "team", role: "owner", name: "다른 팀" };

async function transferView(t, targets, transferProject, sourceKind = "team", returnable = false) {
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: { items: returnable ? items.map(row => ({ ...row, can_return_to_personal: row.id === 2 })) : items },
    imageResourceUrl, transferProject,
  });
  const { workspace } = view.context;
  workspace.active = { ...workspace.active, kind: sourceKind, name: "현재 공간" };
  workspace.items = [
    workspace.active,
    ...(sourceKind === "team" ? [{ id: 74, kind: "personal", role: "owner", name: "개인 공간" }] : []),
    { id: 75, kind: "team", role: "editor", name: "편집 팀" },
    { id: 76, kind: "team", role: "editor", name: "다른 편집 팀" },
    ...targets,
  ];
  await view.flush();
  byLabel(view, "프로젝트2 메뉴").props.onClick();
  if (!returnable) {
    assert.equal(view.button("개인으로 이동"), undefined);
    view.button("팀으로 이동").props.onClick();
  }
  const dialog = () => view.find(node => node.props.role === "dialog");
  const chooser = () => within(dialog(), node => node.type === "SelectMenu");
  const submit = () => within(dialog(), node => node.type === "form").props.onSubmit({ preventDefault() {} });
  const calls = action => view.context.calls.filter(([name]) => name === action);
  return { view, dialog, chooser, submit, calls };
}

test("owners can open the transfer dialog without an eligible destination and cancel safely", async t => {
  const { view, dialog, calls } = await transferView(t, []);
  assert.match(textOf(dialog()), /이동할 수 있는 팀이 없습니다/);
  assert.ok(view.button("이동").props.disabled);
  view.button("취소").props.onClick();
  assert.equal(dialog(), undefined);
  assert.ok(card(view, 2));
  assert.deepEqual(calls("transferProject"), []);
});

test("even a single eligible team must be selected before moving a personal project", async t => {
  let conflict = true;
  const { view, dialog, chooser, submit, calls } = await transferView(t, [otherTeam], () => {
    if (conflict) throw new ApiError(409, "이름 충돌", { code: "transfer_name_conflict", names: ["중복이름"] });
    return { project_id: 2, workspace_id: otherTeam.id, moved_bytes: 100 };
  }, "personal");
  assert.equal(chooser().props.value, "");
  assert.deepEqual(chooser().props.options.map(o => o.label), ["팀 선택", otherTeam.name]);
  assert.ok(view.button("이동").props.disabled);
  submit();
  assert.deepEqual(calls("transferProject"), []);
  chooser().props.onChange(String(otherTeam.id));
  assert.equal(view.button("이동").props.disabled, false);
  submit();
  await view.flush();
  assert.deepEqual(calls("transferProject"), [["transferProject", 2, otherTeam.id, 71]]);
  assert.match(textOf(dialog()), /중복이름/);
  assert.equal(chooser().props.value, String(otherTeam.id));
  assert.ok(card(view, 2));
  assert.deepEqual(calls("invalidateStorageQuotaCache"), []);
  conflict = false;
  submit();
  await view.flush();
  assert.equal(calls("transferProject").length, 2);
  assert.equal(dialog(), undefined);
  assert.equal(textOf(teamBadge(card(view, 2))), otherTeam.name);
  assert.equal(byLabel(view, "프로젝트2 메뉴"), undefined);
  assert.equal(calls("getProjects").at(-1)[2], true);
});

test("personal links can train with local datasets but only open the team for editing", async t => {
  const linked = {
    ...items[1], transferred_team: { id: otherTeam.id, name: otherTeam.name },
    datasets: [{ ...items[1].datasets[0], is_merged: true, source_datasets: [{ ...ready, id: 20, name: "원본" }] }],
  };
  let access = true;
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: (_, linkedRequested) => ({ items: linkedRequested && access ? [items[0], linked] : [items[0]] }), imageResourceUrl,
  });
  view.context.workspace.active.kind = "personal";
  view.context.workspace.items.push(otherTeam);
  await view.flush();
  const click = label => byLabel(view, label).props.onClick();
  const bar = () => view.find(node => node.props.className === "selection-bar");
  const trainingLink = () => within(bar(), node => node.type === "a" && textOf(node).trim() === "AI 학습");
  click("프로젝트2 펼치기");
  click("프로젝트2 데이터셋 전체 선택");
  click("프로젝트1 펼치기");
  click("데이터1 선택");
  await view.flush();
  assert.equal(trainingLink().props.href, "/datasets/12/train?with=11");
  assert.doesNotMatch(textOf(bar()), /삭제|오토 라벨링/);
  const row = card(view, 2);
  assert.equal(textOf(teamBadge(row)), otherTeam.name);
  assert.equal(teamBadge(row).props.href, "/projects?ws=73");
  assert.doesNotMatch(textOf(row), /데이터셋 추가|완료/);
  assert.equal(byLabel(view, "데이터2 메뉴"), undefined);
  assert.equal(within(row, node => node.props.className === "dataset-name").props.href, "/datasets/12/viewer?ws=73");
  assert.equal(within(row, node => node.props.className === "dataset-thumb").props.href, "/datasets/12/viewer?ws=73");
  assert.equal(within(row, node => node.type === "AuthenticatedImage").props.workspaceId, 73);
  assert.equal(view.context.calls.find(([name, id]) => name === "getProjectClassImageCounts" && id === 2)[4], 73);
  within(row, node => node.type === "DatasetProgressCell").props.onOpen();
  const panel = view.find(node => node.type === "DatasetProgressPanel");
  assert.equal(panel.props.workspaceId, 73);
  assert.equal(panel.props.canManage, false);
  panel.props.onClose();
  click("데이터2 선택");
  assert.match(textOf(bar()), /오토 라벨링.*삭제/);
  click("데이터2 원본 데이터셋 펼치기");
  click("원본 선택");
  assert.equal(trainingLink().props.href, "/datasets/11/train?with=20");
  assert.equal(view.find(node => node.props.className === "merged-source-name").props.href, "/datasets/20/viewer?ws=73");
  assert.doesNotMatch(textOf(bar()), /삭제|오토 라벨링/);
  const originalItems = view.context.workspace.items;
  view.context.workspace.items = [view.context.workspace.active, { ...otherTeam, role: "editor" }];
  assert.equal(card(view, 2), undefined);
  assert.equal(trainingLink().props.href, "/datasets/11/train");
  view.context.workspace.items = originalItems;
  assert.equal(textOf(teamBadge(card(view, 2))), otherTeam.name);
  view.unmount();
  assert.equal(textOf(teamBadge(card(view, 2))), otherTeam.name);
  await view.flush();
  assert.equal(textOf(teamBadge(card(view, 2))), otherTeam.name);
  access = false;
  view.context.workspace.items = [view.context.workspace.active, { ...otherTeam, role: "editor" }];
  view.unmount();
  assert.equal(card(view, 2), undefined);
  assert.ok(card(view, 1));
  await view.flush();
  assert.equal(card(view, 2), undefined);
});

test("only eligible teams can be selected and a successful move leaves other projects in place", async t => {
  let finish;
  const { view, dialog, chooser, submit, calls } = await transferView(t, [ownerTeam, otherTeam],
    () => new Promise(resolve => { finish = resolve; }));
  const cache = view.context.workspace.viewCache;
  cache.runs = { items: [], running: 0, ended: 1 };
  cache.recentRuns = [{ id: 5, dataset_id: 12 }];
  assert.match(textOf(dialog()), /프로젝트2/);
  assert.equal(chooser().props.value, "");
  assert.deepEqual(chooser().props.options.map(o => o.value).sort(), ["", "72", "73"]);
  assert.ok(view.button("이동").props.disabled);
  submit();
  assert.deepEqual(calls("transferProject"), []);
  chooser().props.onChange(String(ownerTeam.id));
  assert.equal(view.button("이동").props.disabled, false);
  submit();
  assert.ok(view.button("이동 중…").props.disabled);
  assert.ok(chooser().props.disabled);
  submit();
  assert.ok(card(view, 2));
  finish({ project_id: 2, workspace_id: ownerTeam.id, moved_bytes: 100 });
  await view.flush();
  assert.deepEqual(calls("transferProject"), [["transferProject", 2, ownerTeam.id, 71]]);
  assert.equal(dialog(), undefined);
  assert.ok(card(view, 1));
  assert.equal(card(view, 2), undefined);
  assert.ok(card(view, 3));
  assert.deepEqual(cache.projects.map(p => p.id), [1, 3]);
  assert.equal(cache.runs, undefined);
  assert.equal(cache.recentRuns, undefined);
  assert.equal(calls("invalidateStorageQuotaCache").length, 1);
  assert.deepEqual(calls("getStorageQuota"), []);
  assert.deepEqual(calls("switchWorkspace"), []);
  view.button("팀 보기").props.onClick();
  assert.deepEqual(calls("switchWorkspace"), [["switchWorkspace", ownerTeam.id]]);
});

test("teams with identical names remain distinct and quota errors leave the project in its source", async t => {
  const targets = [ownerTeam, otherTeam].map(team => ({ ...team, name: "같은 이름" }));
  const { view, chooser, submit, dialog, calls } = await transferView(t, targets, () => {
    throw new ApiError(409, "용량 부족", {
      code: "transfer_quota_exceeded", required_bytes: 2048, remaining_bytes: 1024,
    });
  });
  const choices = chooser().props.options.filter(option => option.value);
  assert.equal(choices.length, 2);
  for (const { label, value } of choices) assert.equal(label, `같은 이름 (#${value})`);
  chooser().props.onChange(String(otherTeam.id));
  submit();
  await view.flush();
  assert.deepEqual(calls("transferProject"), [["transferProject", 2, otherTeam.id, 71]]);
  assert.match(textOf(dialog()), /2\.0 KB.*1\.0 KB/);
  assert.deepEqual(calls("getStorageQuota"), []);
  assert.deepEqual(calls("invalidateStorageQuotaCache"), []);
  assert.ok(card(view, 2));
  assert.equal(view.button("팀 보기"), undefined);
});

test("an eligible owner's project returns to personal after confirmation without a team picker", async t => {
  const { view, chooser, submit, dialog, calls } = await transferView(t, [], () =>
    ({ project_id: 2, workspace_id: 74, moved_bytes: 100 }), "team", true);
  assert.equal(view.button("팀으로 이동"), undefined);
  view.button("개인으로 이동").props.onClick();
  assert.match(textOf(dialog()), /내 개인 공간.*팀 멤버가 이 프로젝트에 접근할 수 없습니다/);
  assert.equal(chooser(), undefined);
  assert.deepEqual(calls("transferProject"), []);
  view.button("취소").props.onClick();
  assert.ok(card(view, 2));
  assert.deepEqual(calls("transferProject"), []);
  byLabel(view, "프로젝트2 메뉴").props.onClick();
  view.button("개인으로 이동").props.onClick();
  submit();
  await view.flush();
  assert.deepEqual(calls("transferProject"), [["transferProject", 2, 74, 71]]);
  assert.equal(card(view, 2), undefined);
  assert.deepEqual(view.context.workspace.viewCache.projects.map(item => item.id), [1, 3]);
  assert.equal(calls("invalidateStorageQuotaCache").length, 1);
  assert.equal(view.button("팀 보기"), undefined);
  view.button("개인 보기").props.onClick();
  assert.deepEqual(calls("switchWorkspace"), [["switchWorkspace", 74]]);
});

test("a returnable project can also move to another eligible team; personal quota errors are local", async t => {
  const { view, chooser, submit, dialog, calls } = await transferView(t, [otherTeam], () => {
    throw new ApiError(413, "용량 부족", { code: "transfer_quota_exceeded", required_bytes: 2048 });
  }, "team", true);
  assert.ok(view.button("개인으로 이동"));
  view.button("팀으로 이동").props.onClick();
  assert.deepEqual(chooser().props.options.map(option => option.value), ["", String(otherTeam.id)]);
  view.button("취소").props.onClick();
  byLabel(view, "프로젝트2 메뉴").props.onClick();
  view.button("개인으로 이동").props.onClick();
  assert.equal(chooser(), undefined);
  submit();
  await view.flush();
  assert.deepEqual(calls("transferProject"), [["transferProject", 2, 74, 71]]);
  assert.match(textOf(dialog()), /개인 저장공간이 부족합니다.*필요한 용량 2\.0 KB/);
  assert.doesNotMatch(textOf(dialog()), /대상 팀|소유자|남은 용량|NaN|undefined/);
  assert.equal(view.button("개인 보기"), undefined);
  assert.ok(card(view, 2));
});

test("a team cap blocks transfer even within the same owner account", async t => {
  const { view, chooser, submit, dialog } = await transferView(t, [otherTeam], () => {
    throw new ApiError(413, "용량 부족", { code: "transfer_team_limit_exceeded", required_bytes: 2048 });
  }, "personal");
  chooser().props.onChange(String(otherTeam.id));
  submit();
  await view.flush();
  assert.match(textOf(dialog()), /대상 팀의 저장 용량 한도를 초과합니다.*2\.0 KB/);
  assert.doesNotMatch(textOf(dialog()), /소유자|NaN|undefined/);
  assert.ok(card(view, 2));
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

test("team members can confirm and undo completion without rename or delete permissions", async t => {
  const finished = { total: 10, unlabeled: 0, in_progress: 0, labeled: 10 };
  const items = [{ ...project, datasets: [
    { ...ready, id: 61, name: "확정한 것", progress: finished, labeling_confirmed_at: "2026-12-23T00:00:00Z" },
    { ...ready, id: 62, name: "확정 전", progress: finished },
  ] }];
  const state = view => textOf(view.find(node => node.props?.className?.startsWith?.("project-state")));
  const view = await harness(t, "ProjectsPage", "editor", {}, {
    getProjects: { items },
    setDatasetLabelingConfirmed: (id, confirmed) => ({ id, labeling_confirmed_at: confirmed ? "2026-12-23T01:00:00Z" : null }),
  });
  byLabel(view, "도로 프로젝트 펼치기").props.onClick();
  // 이미지는 전부 완료지만 하나가 확정 전이라 아직 완료가 아니다
  assert.equal(state(view), "진행 중");
  assert.equal(byLabel(view, "확정 전 메뉴"), undefined);
  byLabel(view, "확정 전 완료").props.onClick();
  await view.flush();
  assert.equal(state(view), "완료");
  byLabel(view, "확정한 것 메뉴").props.onClick();
  assert.equal(view.button("이름 변경"), undefined);
  assert.equal(view.button("삭제"), undefined);
  assert.ok(view.button("완료 취소").props.ref);
  view.button("완료 취소").props.onClick();
  await view.flush();
  assert.equal(state(view), "진행 중");
  assert.ok(byLabel(view, "확정한 것 완료"));
});
