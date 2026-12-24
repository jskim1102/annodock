import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { ApiError, harness, textOf } from "./helpers/page-harness.mjs";

const HOUR = 3_600_000;
const task = (id, extra = {}) => ({
  task_id: id, listing_id: 3, listing_title: "사무실 사람", label_type: "bbox",
  image: { width: 200, height: 100 },
  classes: [{ class_id: 0, name: "person" }, { class_id: 4, name: "helmet" }],
  boxes: [{ id: 77, class_id: 0, cx: .5, cy: .5, w: .2, h: .4 }],
  version: 1, changed: false, expires_at: new Date(Date.now() + 5 * HOUR + 30_000).toISOString(),
  reject_reason: null, prices: { object: 10, empty: 2 }, ...extra,
});

function within(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => within(child, predicate));
  if (!node || typeof node !== "object") return [];
  return [...(predicate(node) ? [node] : []), ...within(node.props?.children, predicate)];
}
const open = (t, api, props = { listingId: 3 }) => harness(t, "LabelingWorkPage", "viewer", props,
  { requestJson: {}, getLabelingTaskImage: () => new Blob(["png"], { type: "image/png" }), ...api });
const canvas = view => view.find(node => node.type === "BboxCanvas");
const calls = (view, name) => view.context.calls.filter(([called]) => called === name).map(([, ...args]) => args);
const dialog = view => view.find(node => node.type === "WorkspaceDialog");
const dialogButton = (view, name) => within(dialog(view), node => node.type === "button" && textOf(node).trim() === name)[0];

test("a started picture opens in the existing editor with only its classes, prices, time left and the reason it came back", async t => {
  const view = await open(t, { startLabelingTask: task(9, { reject_reason: "사람 두 명이 빠졌어요" }) });
  assert.equal(calls(view, "startLabelingTask")[0][0], 3);
  assert.equal(calls(view, "getLabelingTaskImage")[0][0], 9);
  const { props } = canvas(view);
  assert.equal(props.canManageClasses, false);
  assert.equal(props.onRenameClass, undefined);
  assert.equal(props.onNavigate, undefined);
  assert.equal(props.labelType, "bbox");
  assert.equal(props.readOnly, false);
  assert.match(props.imageSrc, /^blob:/);
  assert.deepEqual([props.imageWidth, props.imageHeight], [200, 100]);
  assert.deepEqual(props.classes.map(row => [row.id, row.name]), [[0, "person"], [4, "helmet"]]);
  // 편집기 번호는 서버 id(77)가 아니라 1부터 (이 하네스의 toEditorBox 는 모양을 그대로 넘긴다)
  assert.deepEqual(props.boxes.map(box => [box.id, box.class_id]), [[1, 0]]);
  const text = view.text();
  assert.match(text, /내 작업›사무실 사람/);
  assert.match(text, /5시간 0분 남음/);
  assert.match(text, /객체 1개 10크레딧/);
  assert.match(text, /더 그릴 것 없음 2크레딧/);
  assert.match(text, /반려됨고칠 점사람 두 명이 빠졌어요/);
});

test("?task= reopens that picture instead of asking for a new one", async t => {
  const view = await open(t, { getLabelingTask: id => task(id) }, { listingId: 3, taskId: 12 });
  assert.deepEqual(calls(view, "getLabelingTask").map(([id]) => id), [12]);
  assert.deepEqual(calls(view, "startLabelingTask"), []);
  assert.ok(canvas(view));
});

test("drawing saves the draft with its version, and submit sends the saved version and opens the next picture", async t => {
  const view = await open(t, {
    startLabelingTask: task(9),
    saveLabelingDraft: (_id, _boxes, version) => ({ version: version + 1, changed: true }),
    submitLabelingTask: () => ({ submission_id: 50, next: task(10, { boxes: [] }) }),
  });
  const { boxes, onChange } = canvas(view).props;
  onChange([...boxes, { id: 2, classId: 4, x: 10, y: 10, width: 20, height: 20 }]);
  await view.flush();
  assert.deepEqual(calls(view, "saveLabelingDraft").map(([id, saved, version]) => [id, saved.length, version]), [[9, 2, 1]]);
  view.button("제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[9, 2, false]]);
  assert.equal(dialog(view), undefined);
  assert.match(view.text(), /제출했어요\. 다음 그림을 열었어요\./);
  assert.deepEqual(calls(view, "getLabelingTaskImage").map(([id]) => id), [9, 10]);
  assert.deepEqual(canvas(view).props.boxes, []);
});

test("an unchanged picture asks once, then goes in as one with nothing more to draw", async t => {
  const view = await open(t, { startLabelingTask: task(9), submitLabelingTask: () => ({ submission_id: 1, next: null }) });
  view.button("제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), []);
  assert.equal(dialog(view).props.title, "바꾼 라벨이 없어요");
  assert.match(textOf(dialog(view)), /더 그릴 것이 없는 그림으로 낼까요\? 승인되면 2크레딧이 쌓여요\./);
  dialogButton(view, "더 그릴 것 없음으로 제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[9, 1, true]]);
  assert.equal(canvas(view), undefined);
  assert.match(view.text(), /제출했어요이 항목에서 지금 더 줄 그림이 없어요/);
});

test("the server's confirm_empty answer opens the same question", async t => {
  const view = await open(t, {
    startLabelingTask: task(9, { changed: true }),
    submitLabelingTask: () => { throw new ApiError(409, "요청 실패 (409)", { code: "confirm_empty" }); },
  });
  view.button("제출").props.onClick();
  await view.flush();
  assert.equal(calls(view, "submitLabelingTask").length, 1);
  assert.equal(dialog(view).props.title, "바꾼 라벨이 없어요");
  assert.doesNotMatch(view.text(), /요청 실패/);
  dialogButton(view, "돌아가서 그리기").props.onClick();
  await view.flush();
  assert.equal(dialog(view), undefined);
});

test("a save after 24 hours locks the editor, says why and starts over with a new picture", async t => {
  let starts = 0;
  const view = await open(t, {
    startLabelingTask: () => task(++starts === 1 ? 9 : 11),
    saveLabelingDraft: () => { throw new ApiError(410, "요청 실패 (410)", { code: "expired" }); },
  });
  canvas(view).props.onChange([]);
  await view.flush();
  assert.match(view.text(), /받은 지 24시간이 지나 이 그림은 다른 사람에게 넘어갔어요/);
  assert.doesNotMatch(view.text(), /요청 실패/);
  assert.equal(canvas(view).props.readOnly, true);
  assert.equal(view.button("제출").props.disabled, true);
  assert.equal(view.button("건너뛰기").props.disabled, true);
  view.button("새 그림 받기").props.onClick();
  await view.flush();
  assert.equal(starts, 2);
  assert.doesNotMatch(view.text(), /24시간이 지나/);
  assert.equal(canvas(view).props.readOnly, false);
  assert.deepEqual(calls(view, "getLabelingTaskImage").map(([id]) => id), [9, 11]);
});

test("submitting after the deadline shows the same expiry", async t => {
  const view = await open(t, {
    startLabelingTask: task(9, { changed: true, expires_at: new Date(Date.now() - 1000).toISOString() }),
    submitLabelingTask: () => { throw new ApiError(410, "요청 실패 (410)", { code: "expired" }); },
  });
  assert.match(view.text(), /제출 시간이 지났어요/);
  view.button("제출").props.onClick();
  await view.flush();
  assert.match(view.text(), /24시간이 지나/);
});

for (const [error, title] of [
  [new ApiError(409, "요청 실패 (409)", { code: "none_left" }), "지금 줄 그림이 없어요"],
  [new ApiError(404, "찾을 수 없습니다."), "이 그림은 지금 열 수 없어요"],
  [new Error("연결이 끊겼어요"), "그림을 받지 못했어요"],
]) {
  test(`with nothing to open the screen says so and leads back to my work: ${title}`, async t => {
    const view = await open(t, { startLabelingTask: () => { throw error; } });
    assert.equal(canvas(view), undefined);
    assert.equal(view.find(node => node.type === "h1").props.children, title);
    assert.equal(view.find(node => node.type === "a" && textOf(node) === "내 작업으로").props.href, "/labeling-work");
    assert.equal(view.button("제출"), undefined);
    if (error instanceof Error && !(error instanceof ApiError)) assert.match(view.text(), /연결이 끊겼어요/);
  });
}

test("skip releases the picture at once, but asks first when drawing would be lost", async t => {
  let next = 10;
  const view = await open(t, {
    startLabelingTask: task(9),
    skipLabelingTask: () => ({ next: next > 10 ? null : task(next++) }),
    saveLabelingDraft: (_id, _boxes, version) => ({ version: version + 1, changed: true }),
  });
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "skipLabelingTask"), [[9, 1]]);
  assert.match(view.text(), /건너뛰었어요\. 다음 그림을 열었어요\./);
  canvas(view).props.onChange([]);
  await view.flush();
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "이 그림을 건너뛸까요?");
  assert.equal(calls(view, "skipLabelingTask").length, 1);
  dialogButton(view, "건너뛰기").props.onClick();
  await view.flush();
  // 건너뛰기는 그 그림의 마지막 저장 버전을 보낸다 (api.md skip {version})
  assert.deepEqual(calls(view, "skipLabelingTask"), [[9, 1], [10, 2]]);
  assert.equal(view.find(node => node.type === "h1").props.children, "지금 줄 그림이 없어요");
});

// 2026-12-23 developer 실측: 막 받은 그림에 "24시간 1분 남음" — 남은 시간은 내림, 24시간을 넘겨 보이지 않는다
for (const [offset, shown] of [
  [24 * HOUR + 30_000, "24시간 0분 남음"],
  [24 * HOUR + 5 * 60_000, "24시간 0분 남음"],
  [24 * HOUR - 30_000, "23시간 59분 남음"],
  [45_000, "0분 남음"],
  [-1_000, "제출 시간이 지났어요"],
]) {
  test(`time left rounds down and never passes 24 hours: ${offset}ms → ${shown}`, async t => {
    const view = await open(t, { startLabelingTask: task(9, { expires_at: new Date(Date.now() + offset).toISOString() }) });
    const tag = view.find(node => node.type === "span" && node.props.title?.endsWith("까지 제출"));
    assert.equal(textOf(tag), shown);
    assert.doesNotMatch(view.text(), /24시간 [1-9]/);
  });
}

// 하누스 검토(2026-12-24) 재현 — 4차
const box = (class_id, cx = .5) => ({ class_id, cx, cy: .5, w: .2, h: .4 });
const conflict = current => new ApiError(409, "요청 실패 (409)", { code: "version_conflict", current });
const gone = () => new ApiError(404, "작업을 찾을 수 없습니다.");
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

// 3번: 제출이 다른 창의 저장과 부딪히면 같은 버전으로 되풀이하며 "요청 실패 (409)" 만 보였다 — {"calls":[[1,2,false],[1,2,false]],"dialog":null}
test("a submit that collides with a save from another window offers the saved labels, then submits with their version", async t => {
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2, changed: true }),
    submitLabelingTask: (_id, version) => {
      if (version === 2) throw conflict({ version: 3, boxes: [box(0), box(4, .2)], changed: true });
      return { submission_id: 5, next: task(2) };
    },
    // 6차: 불러오기는 클래스 목록도 새로 받는다
    getLabelingTask: id => task(id),
  });
  view.button("제출").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "다른 창에서 먼저 저장했어요");
  assert.doesNotMatch(view.text(), /요청 실패/);
  assert.equal(canvas(view).props.readOnly, true);
  dialogButton(view, "저장한 라벨 불러오기").props.onClick();
  await view.flush();
  assert.equal(dialog(view), undefined);
  assert.deepEqual(canvas(view).props.boxes.map(row => [row.id, row.class_id]), [[1, 0], [2, 4]]);
  assert.equal(canvas(view).props.readOnly, false);
  view.button("제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[1, 2, false], [1, 3, false]]);
  assert.match(view.text(), /제출했어요\. 다음 그림을 열었어요\./);
});

test("the same collision while sending a picture with nothing more to draw loads the saved labels and asks again", async t => {
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    submitLabelingTask: (_id, version) => {
      if (version === 2) throw conflict({ version: 3, boxes: [box(0)], changed: false });
      return { submission_id: 5, next: null };
    },
    getLabelingTask: id => task(id),
  });
  view.button("제출").props.onClick();
  await view.flush();
  dialogButton(view, "더 그릴 것 없음으로 제출").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "다른 창에서 먼저 저장했어요");
  dialogButton(view, "저장한 라벨 불러오기").props.onClick();
  await view.flush();
  view.button("제출").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "바꾼 라벨이 없어요");
  dialogButton(view, "더 그릴 것 없음으로 제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[1, 2, true], [1, 3, true]]);
  assert.match(view.text(), /제출했어요이 항목에서 지금 더 줄 그림이 없어요/);
});

// 4번: 다른 창에서 저장한 라벨을 불러온 뒤 건너뛰기가 묻지 않고 바로 풀었다 — {"calls":[[1]],"dialog":null,"canvas":false}
test("after loading labels saved in another window, skip asks first and sends their version", async t => {
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    saveLabelingDraft: () => { throw conflict({ version: 3, boxes: [box(0), box(4, .2)], changed: true }); },
    skipLabelingTask: () => ({ next: null }),
    getLabelingTask: id => task(id),
  });
  canvas(view).props.onChange([]);
  await view.flush();
  assert.equal(dialog(view).props.title, "다른 창에서 먼저 저장했어요");
  dialogButton(view, "저장한 라벨 불러오기").props.onClick();
  await view.flush();
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "이 그림을 건너뛸까요?");
  assert.deepEqual(calls(view, "skipLabelingTask"), []);
  dialogButton(view, "건너뛰기").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "skipLabelingTask"), [[1, 3]]);
  assert.equal(canvas(view), undefined);
});

test("skip waits for a save still on its way and sends the version that save returns", async t => {
  const save = deferred();
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    saveLabelingDraft: () => save.promise,
    skipLabelingTask: () => ({ next: null }),
  });
  canvas(view).props.onChange([]);
  await view.flush();
  view.button("건너뛰기").props.onClick();
  await view.flush();
  dialogButton(view, "건너뛰기").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "skipLabelingTask"), []);
  save.resolve({ version: 3, changed: true });
  await view.flush();
  assert.deepEqual(calls(view, "skipLabelingTask"), [[1, 3]]);
});

test("a skip that collides with a save from another window offers the saved labels and asks before skipping", async t => {
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    skipLabelingTask: (_id, version) => {
      if (version === 2) throw conflict({ version: 4, boxes: [box(4, .2)], changed: true });
      return { next: null };
    },
    getLabelingTask: id => task(id),
  });
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "다른 창에서 먼저 저장했어요");
  assert.doesNotMatch(view.text(), /요청 실패/);
  dialogButton(view, "저장한 라벨 불러오기").props.onClick();
  await view.flush();
  assert.deepEqual(canvas(view).props.boxes.map(row => [row.id, row.class_id]), [[1, 4]]);
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "이 그림을 건너뛸까요?");
  dialogButton(view, "건너뛰기").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "skipLabelingTask"), [[1, 2], [1, 4]]);
});

test("skip still asks when this picture has edits that are not saved yet", async t => {
  const save = deferred();
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    saveLabelingDraft: () => save.promise,
    skipLabelingTask: () => ({ next: null }),
  });
  const { boxes, onChange, onUndo } = canvas(view).props;
  onChange([...boxes, { id: 2, classId: 4, x: 1, y: 1, width: 5, height: 5 }]);
  await view.flush();
  onUndo();
  await view.flush();
  // 되돌려서 실행 취소할 것은 없지만, 저장이 아직 끝나지 않았다
  assert.equal(canvas(view).props.undoDepth, 0);
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "이 그림을 건너뛸까요?");
  assert.deepEqual(calls(view, "skipLabelingTask"), []);
});

// 5번: 24시간이 지난 뒤 건너뛰기는 "요청 실패 (410)" 만 보이고 편집 · 제출 · 건너뛰기가 열려 있었다
test("skipping after 24 hours shows the same expiry and locks the picture", async t => {
  let starts = 0;
  const view = await open(t, {
    startLabelingTask: () => task(++starts === 1 ? 1 : 2),
    skipLabelingTask: () => { throw new ApiError(410, "요청 실패 (410)", { code: "expired" }); },
  });
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.match(view.text(), /받은 지 24시간이 지나 이 그림은 다른 사람에게 넘어갔어요/);
  assert.doesNotMatch(view.text(), /요청 실패/);
  assert.equal(canvas(view).props.readOnly, true);
  assert.equal(view.button("건너뛰기").props.disabled, true);
  assert.equal(view.button("제출").props.disabled, true);
  view.button("새 그림 받기").props.onClick();
  await view.flush();
  assert.equal(starts, 2);
  assert.equal(canvas(view).props.readOnly, false);
  assert.doesNotMatch(view.text(), /24시간이 지나/);
});

// 2번(화면 쪽): 이미 냈거나 건너뛴 그림의 저장이 404 로 거부돼도 계속 그리게 두었다 — {"localBoxes":3,"state":"rejected","canLeave":true}
for (const trigger of ["save", "submit", "skip"]) {
  test(`a picture already sent or skipped in another window stops this window: ${trigger}`, async t => {
    let starts = 0;
    const view = await open(t, {
      startLabelingTask: () => task(++starts === 1 ? 1 : 7, { changed: trigger === "submit" }),
      saveLabelingDraft: () => { throw gone(); },
      submitLabelingTask: () => { throw gone(); },
      skipLabelingTask: () => { throw gone(); },
    });
    if (trigger === "save") canvas(view).props.onChange([]);
    else view.button(trigger === "submit" ? "제출" : "건너뛰기").props.onClick();
    await view.flush();
    assert.match(view.text(), /다른 창에서 이미 냈거나 건너뛴 그림이에요\. 여기서 더 그린 것은 저장되지 않아요\./);
    assert.doesNotMatch(view.text(), /작업을 찾을 수 없습니다/);
    assert.equal(canvas(view).props.readOnly, true);
    assert.equal(view.button("제출").props.disabled, true);
    assert.equal(view.button("건너뛰기").props.disabled, true);
    // 더 그려도 저장하러 가지 않는다
    const saves = calls(view, "saveLabelingDraft").length;
    canvas(view).props.onChange([]);
    await view.flush();
    assert.equal(calls(view, "saveLabelingDraft").length, saves);
    view.button("이어서 할 그림 열기").props.onClick();
    await view.flush();
    assert.equal(starts, 2);
    assert.equal(canvas(view).props.readOnly, false);
    assert.doesNotMatch(view.text(), /다른 창에서 이미 냈거나/);
    assert.deepEqual(calls(view, "getLabelingTaskImage").map(([id]) => id), [1, 7]);
  });
}

// 1번(화면 쪽): 상한을 넘은 저장은 서버의 안내를 그대로 보이고, 지우거나 되돌리면 다시 저장된다
test("a save over the label limit shows the server's message and saves again once some are undone", async t => {
  const message = "새로 그리거나 고친 도형은 500개까지 저장할 수 있어요.";
  let saves = 0;
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    saveLabelingDraft: (_id, _boxes, version) => {
      if (++saves === 1) throw new ApiError(422, message, { code: "too_many_labels", message });
      return { version: version + 1, changed: false };
    },
  });
  const { boxes, onChange } = canvas(view).props;
  onChange([...boxes, { id: 2, classId: 4, x: 1, y: 1, width: 5, height: 5 }]);
  await view.flush();
  assert.match(view.text(), /새로 그리거나 고친 도형은 500개까지 저장할 수 있어요\./);
  assert.equal(canvas(view).props.readOnly, false);
  canvas(view).props.onUndo();
  await view.flush();
  assert.deepEqual(calls(view, "saveLabelingDraft").map(([id, saved, version]) => [id, saved.length, version]), [[1, 2, 2], [1, 1, 2]]);
  assert.doesNotMatch(view.text(), /500개까지/);
  assert.equal(canvas(view).props.saveState, "saved");
});

// 검토(2026-12-24) 재현 — 5차
const drawn = (count, from = 2) => Array.from({ length: count }, (_, index) =>
  ({ id: from + index, class_id: 4, cx: .1 + .05 * index, cy: .2, w: .04, h: .04 }));
// 서버처럼 버전을 확인하고, 처음 한 번은 저장한 뒤 응답을 잃는다
const lossyServer = (recompute = boxes => boxes) => {
  const server = { version: 2, boxes: [], lost: true };
  server.save = (_id, boxes, version) => {
    if (version !== server.version) throw conflict({ version: server.version, boxes: server.boxes, changed: true });
    Object.assign(server, { version: version + 1, boxes: recompute(boxes) });
    if (server.lost) {
      server.lost = false;
      throw new ApiError(504, "요청 실패 (504)");
    }
    return { version: server.version, changed: true };
  };
  return server;
};

// 1번: 창이 하나뿐인데 응답을 잃은 저장 뒤의 저장이 "다른 창" 충돌로 보이고, 불러오면 그 뒤 그린 것이 모두 사라졌다 (6개 → 2개, 실행 취소 0)
test("a save whose answer was lost counts as this window's own, and the newer drawing is saved on top without asking", async t => {
  const server = lossyServer();
  const view = await open(t, { startLabelingTask: task(1, { version: 2 }), saveLabelingDraft: server.save });
  const first = [...canvas(view).props.boxes, ...drawn(1)];
  canvas(view).props.onChange(first);
  await view.flush();
  const later = [...first, ...drawn(4, 3)];
  canvas(view).props.onChange(later);
  await view.flush();
  assert.equal(dialog(view), undefined);
  assert.equal(canvas(view).props.boxes.length, 6);
  assert.equal(canvas(view).props.undoDepth, 2);
  assert.equal(canvas(view).props.saveState, "saved");
  assert.deepEqual(calls(view, "saveLabelingDraft").map(([, boxes, version]) => [boxes.length, version]), [[2, 2], [6, 2], [6, 3]]);
  assert.deepEqual(server.boxes, later);
  assert.doesNotMatch(view.text(), /요청 실패/);
});

test("a polygon is matched by its points, since the server recomputes its box", async t => {
  const server = lossyServer(boxes => boxes.map(shape => ({ ...shape, cx: shape.cx + 1e-6, w: shape.w - 1e-6 })));
  const view = await open(t, { startLabelingTask: task(1, { version: 2, label_type: "polygon", boxes: [] }), saveLabelingDraft: server.save });
  const polygon = { id: 1, class_id: 4, cx: .3, cy: .3, w: .1, h: .1, points: [.25, .25, .35, .25, .3, .35] };
  canvas(view).props.onChange([polygon]);
  await view.flush();
  canvas(view).props.onChange([polygon, { ...polygon, id: 2, points: [.5, .5, .6, .5, .55, .6] }]);
  await view.flush();
  assert.equal(dialog(view), undefined);
  assert.deepEqual(calls(view, "saveLabelingDraft").map(([, boxes, version]) => [boxes.length, version]), [[1, 2], [2, 2], [2, 3]]);
});

test("a save from another window still asks, and says labels this window could not save will be lost", async t => {
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    saveLabelingDraft: () => { throw conflict({ version: 3, boxes: [box(4, .2)], changed: true }); },
  });
  canvas(view).props.onChange([]);
  await view.flush();
  assert.equal(dialog(view).props.title, "다른 창에서 먼저 저장했어요");
  assert.match(textOf(dialog(view)), /이 창에서 저장하지 못한 라벨은 사라져요/);
});

// 2번: "제출했어요. 다음 그림을 열었어요." 가 사라지지 않고 오른쪽 아래 저장 상태 · 실행취소를 가렸다 (e2e-04-a-next.png)
test("the next-picture notice goes away after a few seconds or at the first edit", async t => {
  const view = await open(t, {
    startLabelingTask: task(9, { changed: true }),
    submitLabelingTask: () => ({ submission_id: 50, next: task(10) }),
    skipLabelingTask: () => ({ next: task(11) }),
    saveLabelingDraft: (_id, _boxes, version) => ({ version: version + 1, changed: true }),
  });
  view.button("제출").props.onClick();
  await view.flush();
  assert.match(view.text(), /제출했어요\. 다음 그림을 열었어요\./);
  const timer = [...view.context.timers.values()].find(entry => entry.delay === 3000);
  assert.ok(timer, "몇 초 뒤에 닫는 타이머");
  timer.fire();
  await view.flush();
  assert.doesNotMatch(view.text(), /다음 그림을 열었어요/);
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.match(view.text(), /건너뛰었어요\. 다음 그림을 열었어요\./);
  canvas(view).props.onChange([]);
  await view.flush();
  assert.doesNotMatch(view.text(), /다음 그림을 열었어요/);
});

test("the notice sits left of the inspector and, on a phone, above it — never over save state or undo", async () => {
  const css = await readFile(new URL("../src/styles/labelingWork.css", import.meta.url), "utf8");
  // 넓은 화면: 오른쪽 300px 검사 칸(저장 상태 · 실행취소가 아래에 있다) 왼쪽
  assert.match(css, /\.labeling-work \.workspace-toast \{[^}]*right: calc\(300px \+ /);
  // 760px 이하: 검사 칸이 아래 36% 줄이라 그 위에
  const phone = css.slice(css.indexOf("@media (max-width: 760px)"));
  assert.match(phone, /\.labeling-work \.workspace-toast \{[^}]*bottom: calc\(36dvh \+ /);
});

// 3번: 건너뛰기 확인이 열린 사이 저장이 409 · 410 · 404 로 돌아오면 확인이 남아 안내를 가리고, 빨간 단추는 헛돌았다
for (const [label, answer] of [
  ["conflict", () => conflict({ version: 3, boxes: [box(4, .2)], changed: true })],
  ["expired", () => new ApiError(410, "요청 실패 (410)", { code: "expired" })],
  ["gone", gone],
]) {
  test(`an open skip question closes when a save comes back ${label}`, async t => {
    const save = deferred();
    const view = await open(t, { startLabelingTask: task(1, { version: 2 }), saveLabelingDraft: () => save.promise });
    canvas(view).props.onChange([]);
    await view.flush();
    view.button("건너뛰기").props.onClick();
    await view.flush();
    assert.equal(dialog(view).props.title, "이 그림을 건너뛸까요?");
    save.reject(answer());
    await view.flush();
    const dialogs = within(view.render(), node => node.type === "WorkspaceDialog").map(node => node.props.title);
    assert.deepEqual(dialogs, label === "conflict" ? ["다른 창에서 먼저 저장했어요"] : []);
  });
}

// 4번: "바꾼 라벨이 없어요" 가 열린 동안 Delete · 숫자 키 · Ctrl+Z 가 뒤의 라벨을 바꾸고, 그대로 "더 그릴 것 없음" 으로 제출됐다
test("labels cannot change behind a question", async t => {
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    // 그렸다가 원래대로 되돌려 놓은 그림 — 서버는 바뀐 것이 없다고 본다
    saveLabelingDraft: (_id, _boxes, version) => ({ version: version + 1, changed: false }),
    submitLabelingTask: () => ({ submission_id: 1, next: null }),
  });
  canvas(view).props.onChange([...canvas(view).props.boxes, ...drawn(1)]);
  await view.flush();
  view.button("제출").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "바꾼 라벨이 없어요");
  assert.equal(canvas(view).props.readOnly, true);
  canvas(view).props.onChange([]);
  canvas(view).props.onUndo();
  await view.flush();
  assert.equal(canvas(view).props.boxes.length, 2);
  assert.equal(calls(view, "saveLabelingDraft").length, 1);
  dialogButton(view, "더 그릴 것 없음으로 제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[1, 3, true]]);
});

test("the skip question also keeps the labels still", async t => {
  const view = await open(t, { startLabelingTask: task(1, { changed: true }) });
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "이 그림을 건너뛸까요?");
  assert.equal(canvas(view).props.readOnly, true);
  canvas(view).props.onChange([]);
  await view.flush();
  assert.equal(canvas(view).props.boxes.length, 1);
});

// 5번: 내 작업에서 고른 그림(?task=)을 못 받았을 때 「다시 시도」 가 다른 그림을 열었다
test("retrying a picture chosen from my work asks for that same picture again", async t => {
  let fail = true;
  const view = await open(t, {
    getLabelingTask: id => {
      if (fail) {
        fail = false;
        throw new Error("연결이 끊겼어요");
      }
      return task(id);
    },
    startLabelingTask: task(99),
  }, { listingId: 3, taskId: 12 });
  view.button("다시 시도").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "getLabelingTask").map(([id]) => id), [12, 12]);
  assert.deepEqual(calls(view, "startLabelingTask"), []);
  assert.ok(canvas(view));
});

// 6번: ?task=5 로 연 뒤 제출해 다음 그림으로 넘어가도 주소가 ?task=5 로 남아, 새로고침하면 "열 수 없어요" 가 떴다
for (const next of ["next picture", "nothing left"]) {
  test(`moving on from a picture opened with ?task= drops task from the address without a history entry: ${next}`, async t => {
    const replaced = [];
    const view = await open(t, {
      getLabelingTask: id => {
        // 실제 주소 (하네스의 window 에는 history 가 없다)
        Object.assign(window.location, { pathname: "/labeling-work/3", search: "?task=5&ws=1", hash: "" });
        window.history = { state: { annodockPosition: 2 }, replaceState: (...args) => replaced.push(args) };
        return task(id, { changed: true });
      },
      submitLabelingTask: () => ({ submission_id: 1, next: next === "next picture" ? task(6) : null }),
    }, { listingId: 3, taskId: 5 });
    assert.deepEqual(replaced, []);
    view.button("제출").props.onClick();
    await view.flush();
    assert.deepEqual(replaced, [[{ annodockPosition: 2 }, "", "/labeling-work/3?ws=1"]]);
    assert.deepEqual(view.context.navigated, []);
  });
}

// 7번: 다음 그림이 아직 뜨기 전에 두 번째 건너뛰기가 그 그림까지 건너뛰었다
test("skip waits until the next picture is on screen, but works when that picture fails to load", async t => {
  const image = deferred();
  let images = 0;
  const view = await open(t, {
    startLabelingTask: task(1),
    getLabelingTaskImage: () => ++images === 1 ? new Blob(["png"], { type: "image/png" }) : image.promise,
    skipLabelingTask: () => ({ next: task(2) }),
  });
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(view.button("건너뛰기").props.disabled, true);
  image.reject(new Error("그림을 불러오지 못했어요."));
  await view.flush();
  assert.match(view.text(), /그림을 불러오지 못했어요\./);
  assert.equal(view.button("건너뛰기").props.disabled, false);
});

// 8번: 410 으로 멈춘 뒤에도 위의 시계가 "24시간 0분 남음" 이었다
for (const [stop, answer] of [["expired", () => new ApiError(410, "요청 실패 (410)", { code: "expired" })], ["gone", gone]]) {
  test(`the clock follows a stop: ${stop}`, async t => {
    const view = await open(t, {
      startLabelingTask: task(1, { expires_at: new Date(Date.now() + 24 * HOUR).toISOString() }),
      skipLabelingTask: () => { throw answer(); },
    });
    view.button("건너뛰기").props.onClick();
    await view.flush();
    const clock = view.find(node => node.type === "span" && node.props.title?.endsWith("까지 제출"));
    if (stop === "expired") assert.equal(textOf(clock), "제출 시간이 지났어요");
    else assert.equal(clock, undefined);
  });
}

// 9번: 앞서 낸 그림을 서버가 아직 비교하는 중이면 그 안내를 그대로 보인다
test("a submit while an earlier one is still being compared shows the server's message", async t => {
  const message = "앞서 낸 그림을 비교하고 있어요. 잠시 뒤에 다시 내 주세요.";
  const view = await open(t, {
    startLabelingTask: task(1, { changed: true }),
    submitLabelingTask: () => { throw new ApiError(409, message, { code: "comparing", message }); },
  });
  view.button("제출").props.onClick();
  await view.flush();
  assert.match(view.text(), /앞서 낸 그림을 비교하고 있어요\. 잠시 뒤에 다시 내 주세요\./);
  assert.equal(dialog(view), undefined);
  assert.equal(view.button("제출").props.disabled, false);
});

// 하누스 판단(answer-1) 재현 — 6차
const leaving = type => {
  const event = new Event(type, { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

// 1번: 저장이 422 로 거부되면 화면에만 남은 라벨이 있어도 떠날 때 묻지 않았다 — {"state":"rejected","saved":475,"local":501,"canLeave":true,"prompts":0}
test("labels left only on screen by a rejected save ask before leaving and skipping, and save and submit once reduced", async t => {
  const message = "새로 그리거나 고친 도형은 500개까지 저장할 수 있어요.";
  const view = await open(t, {
    startLabelingTask: task(1, { version: 2 }),
    // 이 시험의 상한은 3개
    saveLabelingDraft: (_id, boxes, version) => {
      if (boxes.length > 3) throw new ApiError(422, message, { code: "too_many_labels", message });
      return { version: version + 1, changed: true };
    },
    submitLabelingTask: () => ({ submission_id: 1, next: null }),
  });
  const saved = [...canvas(view).props.boxes, ...drawn(2)];
  canvas(view).props.onChange(saved);
  await view.flush();
  canvas(view).props.onChange([...saved, ...drawn(1, 4)]);
  await view.flush();
  assert.equal(canvas(view).props.saveState, "rejected");
  const asked = [];
  window.confirm = text => { asked.push(text); return false; };
  assert.equal(leaving("annodock:before-navigate"), true);
  assert.equal(leaving("beforeunload"), true);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /저장하지 못한 라벨이 있어요/);
  // 건너뛰기도 먼저 묻는다
  view.button("건너뛰기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "이 그림을 건너뛸까요?");
  dialogButton(view, "계속 그리기").props.onClick();
  await view.flush();
  // 저장되지 않은 채로는 내지 않는다
  view.button("제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), []);
  // 상한 아래로 줄이면 다시 저장되고, 떠나기는 묻지 않고, 제출된다
  canvas(view).props.onChange(saved);
  await view.flush();
  assert.equal(canvas(view).props.saveState, "saved");
  assert.equal(leaving("annodock:before-navigate"), false);
  assert.equal(asked.length, 1);
  view.button("제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[1, 4, false]]);
});

test("a picture stopped as already sent elsewhere still lets the window go without asking", async t => {
  const view = await open(t, { startLabelingTask: task(1), saveLabelingDraft: () => { throw gone(); } });
  canvas(view).props.onChange([]);
  await view.flush();
  assert.match(view.text(), /다른 창에서 이미 냈거나 건너뛴 그림이에요/);
  window.confirm = () => assert.fail("멈춘 그림은 묻지 않는다");
  assert.equal(leaving("annodock:before-navigate"), false);
  assert.equal(leaving("beforeunload"), false);
});

// 2번: 관리자가 더한 클래스로 다른 창이 저장한 라벨을 불러오면 클래스 목록이 처음 그대로라 첫 클래스 이름으로 보였다
// — {"version":3,"server":"차량","displayed":"건물","submitted":[7,3,false],"getTask":0}
const firstClasses = [{ class_id: 0, name: "건물" }, { class_id: 4, name: "helmet" }];
const addedClass = { class_id: 9, name: "차량" };
const shownNames = view => {
  const { boxes, classes } = canvas(view).props;
  return boxes.map(shape => classes.find(row => row.id === shape.class_id)?.name);
};

test("loading labels saved with a class added meanwhile refreshes the class list, then submits with the loaded version", async t => {
  const view = await open(t, {
    startLabelingTask: task(7, { version: 2, classes: firstClasses }),
    saveLabelingDraft: () => { throw conflict({ version: 3, boxes: [box(0), box(9, .2)], changed: true }); },
    getLabelingTask: id => task(id, { version: 3, classes: [...firstClasses, addedClass] }),
    submitLabelingTask: () => ({ submission_id: 1, next: null }),
  });
  canvas(view).props.onChange([]);
  await view.flush();
  dialogButton(view, "저장한 라벨 불러오기").props.onClick();
  await view.flush();
  assert.equal(dialog(view), undefined);
  assert.deepEqual(calls(view, "getLabelingTask").map(([id]) => id), [7]);
  assert.deepEqual(shownNames(view), ["건물", "차량"]);
  // 그림을 다시 받지 않는다
  assert.deepEqual(calls(view, "getLabelingTaskImage").map(([id]) => id), [7]);
  view.button("제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[7, 3, false]]);
});

test("after a submit collision the classes are refreshed too; a failed refresh keeps the dialog with the reason to press again", async t => {
  let fail = true;
  const view = await open(t, {
    startLabelingTask: task(7, { version: 2, changed: true, classes: firstClasses }),
    submitLabelingTask: (_id, version) => {
      if (version === 2) throw conflict({ version: 3, boxes: [box(9, .2)], changed: true });
      return { submission_id: 1, next: null };
    },
    getLabelingTask: id => {
      if (fail) {
        fail = false;
        throw new Error("연결이 끊겼어요");
      }
      return task(id, { version: 3, classes: [...firstClasses, addedClass] });
    },
  });
  view.button("제출").props.onClick();
  await view.flush();
  dialogButton(view, "저장한 라벨 불러오기").props.onClick();
  await view.flush();
  assert.equal(dialog(view).props.title, "다른 창에서 먼저 저장했어요");
  assert.match(textOf(dialog(view)), /연결이 끊겼어요/);
  // 다시 누를 수 있다 — 막지 않아 초점도 단추에 남는다
  const again = dialogButton(view, "저장한 라벨 불러오기");
  assert.equal(again.props.disabled, undefined);
  assert.equal(again.props["aria-disabled"], undefined);
  dialogButton(view, "저장한 라벨 불러오기").props.onClick();
  await view.flush();
  assert.equal(dialog(view), undefined);
  assert.deepEqual(shownNames(view), ["차량"]);
  view.button("제출").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "submitLabelingTask"), [[7, 2, false], [7, 3, false]]);
});

for (const [stop, answer, shown] of [
  ["gone", gone, /다른 창에서 이미 냈거나 건너뛴 그림이에요/],
  ["expired", () => new ApiError(410, "요청 실패 (410)", { code: "expired" }), /받은 지 24시간이 지나/],
]) {
  test(`a refresh that finds the picture ${stop} goes to the stop notice`, async t => {
    const view = await open(t, {
      startLabelingTask: task(7, { version: 2 }),
      saveLabelingDraft: () => { throw conflict({ version: 3, boxes: [box(0)], changed: true }); },
      getLabelingTask: () => { throw answer(); },
    });
    canvas(view).props.onChange([]);
    await view.flush();
    dialogButton(view, "저장한 라벨 불러오기").props.onClick();
    await view.flush();
    assert.equal(dialog(view), undefined);
    assert.match(view.text(), shown);
    assert.equal(canvas(view).props.readOnly, true);
  });
}

for (const label_type of ["bbox", "polygon"]) {
  test(`market uses the project account endpoint for ${label_type} shortcuts`, async t => {
    const view = await open(t, {
      startLabelingTask: task(9, { label_type }),
      requestJson: (_, init) => init.body ? JSON.parse(init.body) : { cycle: "KeyR" },
    });
    assert.deepEqual(canvas(view).props.shortcuts.keys, { cycle: "KeyR" });
    await canvas(view).props.shortcuts.save({ cycle: "KeyG" });
    await view.flush();
    assert.deepEqual(canvas(view).props.shortcuts.keys, { cycle: "KeyG" });
    const path = "/api/me/" + label_type + "-shortcuts";
    assert.deepEqual(calls(view, "requestJson").map(([url, init]) => [url, init.workspaceId]), [[path, null], [path, null]]);
    assert.deepEqual(calls(view, "submitLabelingTask"), []);
    assert.deepEqual(calls(view, "skipLabelingTask"), []);
  });
}

test("market refreshes only the current editor and account after another tab saves", async t => {
  let keys = { cycle: "KeyG" };
  const view = await open(t, { startLabelingTask: task(1, { label_type: "polygon" }), requestJson: () => keys });
  keys = { cycle: "KeyP" };
  for (const key of ["annodock:bbox-shortcuts:1:updated", "annodock:polygon-shortcuts:2:updated"]) {
    window.dispatchEvent({ type: "storage", key });
  }
  await view.flush();
  assert.equal(calls(view, "requestJson").length, 1);
  window.dispatchEvent({ type: "storage", key: "annodock:polygon-shortcuts:1:updated" });
  await view.flush();
  assert.deepEqual(canvas(view).props.shortcuts.keys, keys);
  assert.equal(calls(view, "startLabelingTask").length, 1);
});
