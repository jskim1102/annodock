import assert from "node:assert/strict";
import test from "node:test";
import { harness, textOf, BOX, CLASSES } from "./helpers/canvas-harness.mjs";
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("readonly disables both labeling tools and undo even when undo history exists", async (t) => {
  const h = await harness(t, { readOnly: true, canManageClasses: false });
  for (const control of [h.labeled("선택"), h.labeled("경계상자 생성"), h.button("실행취소")]) {
    assert.equal(control.props.disabled, true); h.click(control);
  }
  assert.equal(h.calls.undos, 0);
  assert.equal(h.calls.changes.length, 0);
  assert.equal(h.labeled("확대").props.disabled, undefined, "viewing controls remain available");
});

for (const message of [
  "저장하지 못해 이름을 바꾸지 않았어요",
]) {
  test(`rename failure keeps the actual input open and displays the supplied message: ${message}`, async (t) => {
    const requests = [];
    let failing = true;
    const h = await harness(t, { canManageClasses: true, onRenameClass: async (...args) => {
      requests.push(args);
      if (failing) throw new Error(message);
    } });
    h.click(h.labeled("person 이름 변경"));
    const input = h.labeled("person 클래스 이름");
    assert.ok(input);
    input.props.onChange({ target: { value: "renamed person" } });
    h.render();
    h.find((node) => node.type === "form" && node.props.className.includes("is-renaming")).props.onSubmit({ preventDefault() {} });
    await settle(); h.render();
    assert.equal(h.labeled("person 클래스 이름").props.value, "renamed person");
    assert.equal(textOf(h.find((node) => node.props.className === "class-rename-error")), message);
    assert.equal(h.labeled("이름 저장").props.disabled, false);
    assert.deepEqual(requests, [[0, "renamed person"]]);
    failing = false;
    h.find((node) => node.type === "form" && node.props.className.includes("is-renaming")).props.onSubmit({ preventDefault() {} });
    await settle(); h.render();
    assert.equal(h.labeled("person 클래스 이름"), undefined);
    assert.equal(h.find((node) => node.props.className === "class-rename-error"), undefined);
    assert.deepEqual(requests, [[0, "renamed person"], [0, "renamed person"]]);
  });
}

for (const order of ["catalog before error", "error before catalog"]) {
  test(`reloaded catalog closes an old-ID rename draft with ${order} and prevents old-ID retry`, async (t) => {
    const requests = [];
    let reject;
    const pending = new Promise((_resolve, fail) => { reject = fail; });
    const h = await harness(t, { canManageClasses: true, onRenameClass: (...args) => {
      requests.push(args); return pending;
    } });
    h.click(h.labeled("person 이름 변경"));
    h.labeled("person 클래스 이름").props.onChange({ target: { value: "renamed person" } });
    h.render();
    h.find((node) => node.type === "form" && node.props.className.includes("is-renaming")).props.onSubmit({ preventDefault() {} });
    const reload = () => h.setProps({ catalogVersion: 6, classes: [
      { ...CLASSES[0], name: "vehicle" }, { ...CLASSES[1], name: "person" },
    ] });
    if (order === "catalog before error") reload();
    reject(new Error("클래스 목록이 바뀌어 새로 불러왔어요. 이름 변경을 다시 열어 주세요."));
    await settle(); h.render();
    if (order === "error before catalog") reload();
    assert.equal(Boolean(h.find((node) => node.type === "form" && node.props.className.includes("is-renaming"))), false);
    assert.equal(Boolean(h.labeled("이름 저장")), false);
    h.keydown("Enter");
    await settle(); h.render();
    assert.deepEqual(requests, [[0, "renamed person"]], "the discarded draft cannot rename vehicle at the former person ID");
    h.click(h.labeled("person 이름 변경"));
    assert.equal(h.labeled("person 클래스 이름").props.value, "person", "reopening starts from the new catalog rather than the discarded draft");
  });
}

test("successful catalog reload also closes a pending rename draft", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const h = await harness(t, { canManageClasses: true, onRenameClass: () => pending });
  h.click(h.labeled("person 이름 변경"));
  h.labeled("person 클래스 이름").props.onChange({ target: { value: "renamed person" } });
  h.render();
  h.find((node) => node.type === "form" && node.props.className.includes("is-renaming")).props.onSubmit({ preventDefault() {} });
  h.setProps({ catalogVersion: 6, classes: [{ ...CLASSES[0], name: "renamed person" }, CLASSES[1]] });
  assert.equal(Boolean(h.labeled("이름 저장")), false);
  finish(); await settle(); h.render();
  assert.equal(Boolean(h.labeled("이름 저장")), false);
});

test("readonly blocks pointer edits, selected-box deletion, and class clicks or shortcuts", async (t) => {
  const h = await harness(t, { readOnly: true, canManageClasses: false });
  h.pointer(h.box(), "Down");
  h.pointer(h.stage(), "Move", { clientX: 45, clientY: 45 }); h.pointer(h.stage(), "Up");
  h.keydown("Tab");
  assert.match(h.box().props.className, /is-selected/, "a box is selected before mutation attempts");
  h.keydown("Delete"); h.keydown("Backspace"); h.keydown("1", "Digit1");
  h.click(h.find((node) => node.props.className === "inspector-class" && textOf(node).includes("vehicle")));
  h.keydown("n", "KeyN");
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 60, clientY: 60 });
  h.pointer(h.stage(), "Move", { clientX: 90, clientY: 90 }); h.pointer(h.stage(), "Up");
  assert.deepEqual(h.calls.changes, []);
  assert.equal(h.find((node) => node.props.className?.startsWith("resize-handle")), undefined);
  assert.deepEqual(h.props.boxes, [BOX]);
});

test("writable canvas gesture harness creates a real box and dispatches undo", async (t) => {
  const h = await harness(t);
  h.click(h.labeled("경계상자 생성"));
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 60, clientY: 60 });
  h.pointer(h.stage(), "Move", { clientX: 90, clientY: 90 });
  const draft = h.find((node) => node.props.className === "editor-box draft-box");
  assert.ok(draft);
  // 그리는 중 상자는 left/top 으로 놓여야 보인다 — x/y 는 HTML 요소의 위치가 아니라 이미지 아래(잘림)로 빠진다
  const { left, top, width, height } = draft.props.style;
  assert.deepEqual({ left, top, width, height }, { left: 60, top: 60, width: 30, height: 30 });
  h.pointer(h.stage(), "Up");
  assert.equal(h.calls.changes.length, 1);
  assert.deepEqual(h.calls.changes[0][1], { id: 2, classId: 0, x: 60, y: 60, width: 30, height: 30 });
  h.click(h.button("실행취소")); assert.equal(h.calls.undos, 1);
});

test("box tool: pressing an existing box selects it (select tool) so Delete removes it", async (t) => {
  const h = await harness(t);
  h.click(h.labeled("경계상자 생성"));
  // 상자는 <button> 이라 스테이지가 무시했다 — 상자 도구에서 누르면 고르지도 그리지도 않아 Delete 가 아무것도 지우지 않았다
  h.pointer(h.box(), "Down", { clientX: 30, clientY: 30 });
  h.pointer(h.stage(), "Up");
  assert.match(h.box().props.className, /is-selected/);
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  assert.equal(h.calls.changes.length, 0, "pressing without moving changes nothing");
  h.keydown("Delete");
  assert.deepEqual(h.calls.changes, [[]]);
});

for (const readOnly of [false, true]) {
  test(`zoomed background drags pan without editing, with or without Space (readOnly=${readOnly})`, async t => {
    const h = await harness(t, { readOnly });
    h.click(h.labeled("확대"));
    for (const space of [false, true]) {
      const initial = h.frame().props.style;
      h.keydown("Tab");
      assert.match(h.box().props.className, /is-selected/);
      if (space) h.keydown(" ", "Space");
      h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 60, clientY: 60 });
      assert.equal(h.stage().host.hasPointerCapture(7), true);
      h.pointer(h.stage(), "Move", { clientX: 80, clientY: 70 });
      assert.notEqual(h.frame().props.style.transform, initial.transform);
      h.pointer(h.stage(), "Up");
      assert.equal(h.stage().host.hasPointerCapture(7), false);
      h.click(h.labeled("축소"));
      assert.equal(h.frame().props.style.transform, initial.transform);
      h.click(h.labeled("확대"));
      assert.doesNotMatch(h.box().props.className, /is-selected/);
    }
    assert.deepEqual(h.calls.changes, []);
  });
}

for (const kind of ["move", "resize", "draw"]) {
  test(`switching to readonly during ${kind} discards the pending edit on pointerup`, async (t) => {
    const h = await harness(t);
    if (kind === "draw") {
      h.click(h.labeled("경계상자 생성"));
      h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 60, clientY: 60 });
      h.pointer(h.stage(), "Move", { clientX: 90, clientY: 90 });
      assert.ok(h.find((node) => node.props.className === "editor-box draft-box"));
    } else if (kind === "resize") {
      h.keydown("Tab");
      h.pointer(h.find((node) => node.props.className === "resize-handle handle-se"), "Down", { clientX: 50, clientY: 50 });
      h.pointer(h.stage(), "Move", { clientX: 65, clientY: 65 });
      assert.equal(h.box().props.style.width, 45);
    } else {
      h.pointer(h.box(), "Down"); h.pointer(h.stage(), "Move", { clientX: 40, clientY: 40 });
      assert.equal(h.box().props.style.left, 35);
    }
    assert.equal(h.stage().host.hasPointerCapture(7), true);
    h.setProps({ readOnly: true }); h.pointer(h.stage(), "Up");
    assert.deepEqual(h.calls.changes, []);
    assert.deepEqual(h.props.boxes, [BOX]);
    assert.equal(h.stage().host.hasPointerCapture(7), false);
    assert.equal(h.find((node) => node.props.className === "editor-box draft-box"), undefined);
    assert.equal(h.box().props.style.left, BOX.x);
    assert.equal(h.box().props.style.width, BOX.width);
  });
}

test("editor can relabel a box while class catalog rename and color controls stay unavailable", async (t) => {
  const h = await harness(t, { canManageClasses: false });
  for (const name of ["person", "vehicle"]) {
    const rename = h.labeled(`${name} 이름 변경`);
    assert.ok(!rename || rename.props.disabled, "catalog rename is hidden or disabled");
    if (rename) h.click(rename);
    const color = h.labeled(`${name} 색상 변경`);
    assert.ok(!color || color.props.disabled, "catalog color is hidden or disabled");
    if (color) h.click(color);
  }
  assert.equal(h.find((node) => node.type === "form"), undefined);
  assert.equal(h.find((node) => node.type?.name === "ClassColorPicker"), undefined);
  assert.deepEqual(h.calls.renames, []); assert.deepEqual(h.calls.colors, []);
  h.keydown("Tab");
  h.click(h.find((node) => node.props.className === "inspector-class" && textOf(node).includes("vehicle")));
  assert.equal(h.calls.changes.length, 1); assert.equal(h.calls.changes[0][0].classId, 1);
});

test("rejected save cannot retry while transient error exposes an actionable retry", async (t) => {
  const h = await harness(t, { saveState: "rejected" });
  const rejected = h.button("저장할 수 없음");
  assert.ok(rejected); assert.equal(rejected.props.disabled, true); h.click(rejected);
  assert.equal(h.calls.retries, 0);
  h.setProps({ saveState: "error" });
  const retry = h.button("재시도");
  assert.ok(retry); assert.equal(retry.props.disabled, false); h.click(retry);
  assert.equal(h.calls.retries, 1);
});

test("Tab cycles through boxes from the toolbar and wraps to the first box for Delete", async (t) => {
  const second = { ...BOX, id: 2, classId: 1, x: 60, y: 60 };
  const h = await harness(t, { boxes: [{ ...BOX }, second] });
  assert.equal(h.keydown("Tab", "Tab", { target: h.labeled("확대").host }).prevented, true);
  assert.match(h.box().props.className, /is-selected/);
  assert.equal(h.keydown("Tab", "Tab", { target: h.box().host }).prevented, true);
  assert.match(h.labeled("vehicle 바운딩 박스").props.className, /is-selected/);
  assert.equal(h.keydown("Tab").prevented, true);
  assert.match(h.box().props.className, /is-selected/);
  assert.deepEqual(h.calls.changes, []);
  h.keydown("Delete");
  assert.deepEqual(h.calls.changes.at(-1).map((box) => box.id), [2]);
});

test("Tab never advances browser focus with one box or none", async t => {
  const h = await harness(t);
  h.keydown("Tab");
  assert.equal(h.keydown("Tab").prevented, true);
  assert.match(h.box().props.className, /is-selected/);
  h.setProps({ boxes: [] });
  assert.equal(h.keydown("Tab").prevented, true);
  assert.deepEqual(h.calls.changes, []);
  assert.deepEqual(h.calls.navigations, []);
});

test("modified Tab and class name input keep native focus navigation", async t => {
  const h = await harness(t);
  assert.equal(h.keydown("Tab", "Tab", { shiftKey: true }).prevented, false);
  h.click(h.labeled("person 이름 변경"));
  assert.equal(h.keydown("Tab", "Tab", { target: h.labeled("person 클래스 이름").host }).prevented, false);
  assert.doesNotMatch(h.box().props.className, /is-selected/);
});

test("a box that receives keyboard focus becomes the selected box, so Delete removes the focused box (annodock-10)", async (t) => {
  const second = { ...BOX, id: 2, classId: 1, x: 60, y: 60 };
  const h = await harness(t, { boxes: [{ ...BOX }, second] });
  h.keydown("Tab");
  assert.match(h.box().props.className, /is-selected/, "Tab chose the first box");
  // Shift+Tab 처럼 브라우저가 초점을 박스 단추로 옮기면 그 박스가 고른 박스가 된다
  h.labeled("vehicle 바운딩 박스").props.onFocus?.({});
  h.render();
  h.keydown("Delete");
  assert.deepEqual(h.calls.changes.at(-1).map((box) => box.id), [1]);
});
