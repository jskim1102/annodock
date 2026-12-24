import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, harness, textOf } from "./helpers/page-harness.mjs";

const user = (user_id, name) => ({ user_id, name, email: `${name}@example.test` });
const row = (id, extra = {}) => ({
  submission_id: id, listing_id: 3, listing_title: "사무실 사람", user: user(7, "arin"), status: "pending",
  counted_objects: 2, credits: 20, submitted_at: "2026-12-23T03:10:00Z", reviewed_at: null, reject_reason: null, ...extra,
});
const box = (class_id, cx, extra = {}) => ({ class_id, cx, cy: .5, w: .1, h: .2, ...extra });
const detail = (id, extra = {}) => ({
  ...row(id), image: { width: 400, height: 200 },
  classes: [{ class_id: 0, name: "person" }, { class_id: 1, name: "helmet" }], prices: { object: 10, empty: 2 },
  diff: [
    { kind: "same", base: box(0, .1), submitted: box(0, .1), counted: false },
    { kind: "added", base: null, submitted: box(1, .3), counted: true },
    { kind: "changed", base: box(0, .5), submitted: box(1, .52), counted: true },
    { kind: "deleted", base: box(0, .7, { points: [.65, .4, .75, .4, .7, .6] }), submitted: null, counted: false },
    { kind: "added", base: null, submitted: box(1, .31), counted: false },
  ],
  ...extra,
});

function within(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => within(child, predicate));
  if (!node || typeof node !== "object") return [];
  return [...(predicate(node) ? [node] : []), ...within(node.props?.children, predicate)];
}
const open = (t, api) => harness(t, "LabelingReviewPage", "viewer", {}, {
  getLabelingSubmissions: { submissions: [row(41), row(42, { user: user(8, "jiho") })] },
  getLabelingSubmission: id => detail(id),
  getLabelingSubmissionImage: () => new Blob(["png"], { type: "image/png" }),
  ...api,
});
const calls = (view, name) => view.context.calls.filter(([called]) => called === name).map(([, ...args]) => args);
const panel = view => view.find(node => node.type === "section" && node.props.className === "card review-detail");

test("the review queue opens pending submissions oldest first and selects the first one", async t => {
  const view = await open(t);
  assert.equal(view.render().props.active, "admin-market");
  assert.deepEqual(calls(view, "getLabelingSubmissions").map(([status]) => status), ["pending"]);
  const rows = view.render() && within(view.render(), node => node.type === "tr" && node.props.tabIndex === 0);
  assert.deepEqual(rows.map(node => node.props["aria-selected"]), [true, false]);
  assert.match(textOf(rows[1]), /jiho/);
  assert.deepEqual(calls(view, "getLabelingSubmission").map(([id]) => id), [41]);
  assert.equal(view.find(node => node.type === "a" && /마켓 관리로 돌아가기/.test(textOf(node))).props.href, "/admin/market");
});

test("the picture draws each kind of change with its own line, numbered like the table and the legend", async t => {
  const view = await open(t);
  // 비교 층은 그림이 뜬 뒤에 그린다
  within(panel(view), node => node.type === "img")[0].props.onLoad();
  const section = panel(view);
  assert.match(textOf(section), /arin · arin@example\.test/);
  const shapes = within(section, node => node.type === "rect" || node.type === "polygon");
  const drawn = shapes.map(node => node.props.className).filter(name => name !== "diff-halo");
  assert.deepEqual(drawn, ["diff-same", "diff-added", "diff-before", "diff-changed", "diff-deleted", "diff-added"]);
  assert.equal(shapes.filter(node => node.props.className === "diff-halo").length, drawn.length);
  // 좌표는 그림의 픽셀 단위 (400 × 200), 다각형은 점 그대로
  assert.deepEqual(["x", "y", "width", "height"].map(key => shapes.find(node => node.props.className === "diff-added").props[key]), [100, 80, 40, 40]);
  assert.equal(shapes.find(node => node.props.className === "diff-deleted").props.points, "260 80 300 80 280 120");

  const marks = within(section, node => node.type === "span" && node.props.className?.startsWith?.("diff-mark") && node.props.style);
  assert.deepEqual(marks.map(node => [node.props.className, node.props.children]),
    [["diff-mark is-added", 1], ["diff-mark is-changed", 2], ["diff-mark is-deleted", 3], ["diff-mark is-added", 4]]);
  assert.deepEqual(marks.map(node => node.props.style.left), ["25%", "47%", "65%", "26%"]);
  // 겹친 중복(4)은 앞 번호표(1)와 거의 같은 자리라 한 칸 비킨다
  assert.deepEqual(marks.map(node => node.props.style["--mark-shift"]), [undefined, undefined, undefined, 1]);

  const table = within(section, node => node.type === "tbody")[0];
  assert.deepEqual(within(table, node => node.type === "tr").map(tr => within(tr, node => node.type === "td").map(textOf)), [
    ["1", "추가", "helmet", "셈"],
    ["2", "고침", "person → helmet", "셈"],
    ["3", "지움", "person", "세지 않음"],
    ["4", "추가", "helmet", "세지 않음 · 겹친 중복"],
  ]);
  assert.deepEqual(within(section, node => node.type === "li").map(textOf), ["추가 2", "고침 1", "지움 1", "그대로 1"]);
  assert.match(textOf(section), /센 객체2개/);
  assert.match(textOf(section), /줄 크레딧20크레딧/);
  assert.match(textOf(section), /객체 2개 × 10크레딧/);
});

test("reject needs a reason, sends it trimmed and moves on to the next pending picture", async t => {
  const view = await open(t, { rejectLabelingSubmission: (id, reason) => row(id, { status: "rejected", reject_reason: reason }) });
  const reject = () => within(panel(view), node => node.type === "button" && textOf(node).trim() === "반려")[0];
  assert.equal(reject().props.disabled, true);
  within(panel(view), node => node.type === "textarea")[0].props.onChange({ currentTarget: { value: "   " } });
  view.render();
  assert.equal(reject().props.disabled, true);
  within(panel(view), node => node.type === "textarea")[0].props.onChange({ currentTarget: { value: " 사람 두 명이 빠졌어요 " } });
  view.render();
  assert.equal(reject().props.disabled, false);
  reject().props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "rejectLabelingSubmission"), [[41, "사람 두 명이 빠졌어요"]]);
  assert.match(view.text(), /반려했어요\. arin 님에게 이유와 함께 돌아가요\./);
  const rows = within(view.render(), node => node.type === "tr" && node.props.tabIndex === 0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].props["aria-selected"], true);
  assert.deepEqual(calls(view, "getLabelingSubmission").map(([id]) => id), [41, 42]);
});

test("approve credits the participant, and the last one leaves an empty queue", async t => {
  const view = await open(t, {
    getLabelingSubmissions: { submissions: [row(41)] },
    approveLabelingSubmission: id => row(id, { status: "approved", reviewed_at: "2026-12-23T04:00:00Z" }),
  });
  // 승인은 그림이 뜬 뒤에만 누를 수 있다
  within(panel(view), node => node.type === "img")[0].props.onLoad();
  within(panel(view), node => node.type === "button" && /^승인/.test(textOf(node).trim()))[0].props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "approveLabelingSubmission"), [[41]]);
  assert.match(view.text(), /승인했어요\. arin 님에게 20크레딧이 쌓였어요\./);
  assert.match(view.text(), /검수할 그림이 없어요\./);
  assert.equal(panel(view), undefined);
});

test("a submission another admin already handled reloads the list instead of acting twice", async t => {
  let lists = 0;
  const view = await open(t, {
    getLabelingSubmissions: () => ({ submissions: ++lists === 1 ? [row(41), row(42)] : [row(42)] }),
    approveLabelingSubmission: () => { throw new ApiError(409, "이미 처리된 제출입니다."); },
  });
  within(panel(view), node => node.type === "img")[0].props.onLoad();
  within(panel(view), node => node.type === "button" && /^승인/.test(textOf(node).trim()))[0].props.onClick();
  await view.flush();
  assert.equal(lists, 2);
  assert.match(view.text(), /이미 처리된 그림이에요\. 목록을 새로 불러왔어요\./);
  assert.deepEqual(calls(view, "getLabelingSubmission").map(([id]) => id), [41, 42]);
});

test("approved and rejected tabs show the decision instead of the buttons", async t => {
  const view = await open(t, {
    getLabelingSubmissions: status => ({ submissions: status === "rejected" ? [row(40, { status })] : [row(41)] }),
    getLabelingSubmission: id => detail(id, id === 40 ? { status: "rejected", reject_reason: "흐린 그림", reviewed_at: "2026-12-23T05:00:00Z" } : {}),
  });
  view.button("반려").props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "getLabelingSubmissions").map(([status]) => status), ["pending", "rejected"]);
  const section = panel(view);
  assert.equal(within(section, node => node.type === "textarea").length, 0);
  assert.match(textOf(section), /반려한 그림이에요/);
  assert.match(textOf(section), /이유: 흐린 그림/);
  assert.match(textOf(section), /줄 크레딧—/);
});

test("the credit view lists each participant's credits, approved pictures and objects, most credits first", async t => {
  const view = await open(t, {
    getLabelingCreditUsers: { users: [
      { ...user(7, "arin"), credits: 120, approved_images: 10, approved_objects: 11 },
      { ...user(8, "jiho"), credits: 340, approved_images: 30, approved_objects: 33 },
      { user_id: 9, name: "", email: "noname@example.test", credits: 10, approved_images: 1, approved_objects: 1 },
    ] },
  });
  view.button("참여자 크레딧").props.onClick();
  await view.flush();
  const rows = within(view.render(), node => node.type === "tbody")[0];
  assert.deepEqual(within(rows, node => node.type === "tr").map(tr => within(tr, node => node.type === "td").map(textOf)), [
    ["jihojiho@example.test", "340", "30장", "33개"],
    ["arinarin@example.test", "120", "10장", "11개"],
    // 계정 목록에 이름이 없으면 이메일 한 번만
    ["noname@example.test", "10", "1장", "1개"],
  ]);
});

// 하누스 6번 재현: 그림이 404 여도 승인을 누를 수 있었다 — image 404 {"imageError":true,"approveDisabled":false}
const approveButton = view => within(panel(view), node => node.type === "button" && /^승인/.test(textOf(node).trim()))[0];
const approveHint = view => {
  const id = approveButton(view).props["aria-describedby"];
  return id ? within(panel(view), node => node.props?.id === id)[0] : undefined;
};

test("approve stays blocked until the picture is actually on screen, and says why", async t => {
  let images = 0;
  const view = await open(t, {
    getLabelingSubmissionImage: () => {
      if (++images === 1) throw new ApiError(404, "그림을 찾을 수 없습니다.");
      return new Blob(["png"], { type: "image/png" });
    },
  });
  assert.match(textOf(panel(view)), /그림을 찾을 수 없습니다\./);
  assert.equal(approveButton(view).props.disabled, true);
  assert.match(textOf(approveHint(view)), /그림이 뜨지 않아 승인할 수 없어요/);
  within(panel(view), node => node.type === "button" && textOf(node).trim() === "다시 시도")[0].props.onClick();
  await view.flush();
  // 받은 주소가 있는 것만으로는 부족하다 — 그림이 실제로 뜬 뒤에 승인한다
  const img = within(panel(view), node => node.type === "img")[0];
  assert.match(img.props.src, /^blob:/);
  assert.equal(approveButton(view).props.disabled, true);
  assert.match(textOf(approveHint(view)), /그림이 뜬 뒤에 승인할 수 있어요/);
  img.props.onLoad();
  view.render();
  assert.equal(approveButton(view).props.disabled, false);
  assert.equal(approveHint(view), undefined);
});

test("a broken picture file shows the failure with a retry and keeps approve blocked, but reject still works", async t => {
  const view = await open(t, { rejectLabelingSubmission: (id, reason) => row(id, { status: "rejected", reject_reason: reason }) });
  within(panel(view), node => node.type === "img")[0].props.onError();
  view.render();
  assert.match(textOf(panel(view)), /그림을 불러오지 못했어요\./);
  assert.ok(within(panel(view), node => node.type === "button" && textOf(node).trim() === "다시 시도")[0]);
  assert.equal(within(panel(view), node => node.type === "img").length, 0);
  // 비교 박스와 번호표가 실패 안내와 「다시 시도」를 가리지 않는다 (바뀐 라벨 표는 그대로 있다)
  assert.equal(within(panel(view), node => node.type === "rect" || node.type === "polygon").length, 0);
  assert.equal(within(panel(view), node => node.type === "span" && node.props.className?.startsWith?.("diff-mark") && node.props.style).length, 0);
  assert.equal(within(within(panel(view), node => node.type === "tbody")[0], node => node.type === "tr").length, 4);
  assert.equal(approveButton(view).props.disabled, true);
  assert.match(textOf(approveHint(view)), /그림이 뜨지 않아 승인할 수 없어요/);
  within(panel(view), node => node.type === "textarea")[0].props.onChange({ currentTarget: { value: "그림이 깨졌어요" } });
  view.render();
  const reject = within(panel(view), node => node.type === "button" && textOf(node).trim() === "반려")[0];
  assert.equal(reject.props.disabled, false);
  reject.props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "rejectLabelingSubmission"), [[41, "그림이 깨졌어요"]]);
});

// 검토(2026-12-24) 재현 — 5차
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const listRows = view => within(view.render(), node => node.type === "tr" && node.props.tabIndex === 0);
const threeRows = { submissions: [row(41), row(42, { user: user(8, "jiho") }), row(43, { user: user(9, "mina") })] };

// 10번: 승인 · 반려를 누르고 응답 전에 다른 줄을 고르면, 처리한 그림이 "검수 중" 목록에 남고 결과 안내가 나오지 않았다
test("a decision that answers after moving to another row still updates the list and notice, and keeps the row being viewed", async t => {
  const approve = deferred();
  const view = await open(t, { getLabelingSubmissions: threeRows, approveLabelingSubmission: () => approve.promise });
  within(panel(view), node => node.type === "img")[0].props.onLoad();
  approveButton(view).props.onClick();
  await view.flush();
  listRows(view)[2].props.onClick();
  await view.flush();
  approve.resolve(row(41, { status: "approved", reviewed_at: "2026-12-23T04:00:00Z" }));
  await view.flush();
  assert.match(view.text(), /승인했어요\. arin 님에게 20크레딧이 쌓였어요\./);
  assert.deepEqual(listRows(view).map(tr => [/jiho/.test(textOf(tr)), tr.props["aria-selected"]]), [[true, false], [false, true]]);
  // 오른쪽에는 그대로 43 이 열려 있다
  assert.deepEqual(calls(view, "getLabelingSubmission").map(([id]) => id), [41, 43]);
});

test("a decision that fails after moving to another row says so above the list", async t => {
  const approve = deferred();
  const view = await open(t, { getLabelingSubmissions: threeRows, approveLabelingSubmission: () => approve.promise });
  within(panel(view), node => node.type === "img")[0].props.onLoad();
  approveButton(view).props.onClick();
  await view.flush();
  listRows(view)[1].props.onClick();
  await view.flush();
  approve.reject(new Error("연결이 끊겼어요"));
  await view.flush();
  assert.match(view.text(), /arin 님 그림을 승인하지 못했어요\. 연결이 끊겼어요/);
  assert.deepEqual(listRows(view).map(tr => tr.props["aria-selected"]), [false, true, false]);
});

// 11번: 데이터셋에서 그림이 바뀐 제출의 승인(409 image_changed)이 "이미 처리된 그림" 으로 보이고 목록을 다시 불렀다
test("approving a picture that changed in the dataset shows the server's message in place, and reject still works", async t => {
  const message = "나눠 준 뒤 데이터셋에서 이 그림의 라벨이 바뀌어 승인할 수 없어요. 반려하면 바뀐 라벨 위에서 다시 그리게 돼요.";
  const view = await open(t, {
    approveLabelingSubmission: () => { throw new ApiError(409, message, { code: "image_changed", message }); },
    rejectLabelingSubmission: (id, reason) => row(id, { status: "rejected", reject_reason: reason }),
  });
  within(panel(view), node => node.type === "img")[0].props.onLoad();
  approveButton(view).props.onClick();
  await view.flush();
  const alert = within(panel(view), node => node.props?.role === "alert")[0];
  assert.equal(textOf(alert), message);
  assert.doesNotMatch(view.text(), /이미 처리된 그림/);
  assert.equal(calls(view, "getLabelingSubmissions").length, 1);
  within(panel(view), node => node.type === "textarea")[0].props.onChange({ currentTarget: { value: "바뀐 라벨 위에서 다시 그려 주세요" } });
  view.render();
  const reject = within(panel(view), node => node.type === "button" && textOf(node).trim() === "반려")[0];
  assert.equal(reject.props.disabled, false);
  reject.props.onClick();
  await view.flush();
  assert.deepEqual(calls(view, "rejectLabelingSubmission"), [[41, "바뀐 라벨 위에서 다시 그려 주세요"]]);
});
