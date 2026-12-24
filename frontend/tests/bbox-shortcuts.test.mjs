import assert from "node:assert/strict";
import test from "node:test";
import { BOX, harness, textOf } from "./helpers/canvas-harness.mjs";

async function editor(t, keys = {}) {
  const saves = [];
  const shortcuts = { keys, status: "ready", save(next) { saves.push(next); h.setProps({ shortcuts: { ...shortcuts, keys: next } }); } };
  const h = await harness(t, { shortcuts });
  const control = name => h.labeled(name + " 단축키 변경");
  const capture = (name, key, code, modifiers = {}) => h.keydown(key, code, { target: control(name).host, ...modifiers });
  return { ...h, saves, control, capture };
}

test("recording consumes the key, explains conflicts, supports cancel and switches both navigation keys", async t => {
  const h = await editor(t);
  const prev = () => h.control("이전 이미지");
  h.click(prev());
  for (const [key, code] of [["ArrowRight", "ArrowRight"], ["n", "KeyN"], ["1", "Digit1"], ["Delete", "Delete"]]) {
    const event = h.capture("이전 이미지", key, code);
    assert.ok(event.prevented && event.stopped);
    assert.match(textOf(h.find(n => n.props.role === "alert")), /사용 중/);
  }
  assert.deepEqual(h.saves, []);
  assert.deepEqual(h.calls.navigations, []);
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  h.capture("이전 이미지", "Escape");
  assert.equal(textOf(prev()), "←");
  h.click(prev());
  h.capture("이전 이미지", "ㅁ", "KeyA");
  h.click(h.control("다음 이미지"));
  h.capture("다음 이미지", "d", "KeyD");
  assert.deepEqual(h.saves, [{ previous: "KeyA" }, { previous: "KeyA", next: "KeyD" }]);
  assert.equal(textOf(prev()), "A");
  h.keydown("ArrowLeft"); h.keydown("ArrowRight");
  assert.deepEqual(h.calls.navigations, []);
  h.keydown("a", "KeyA"); h.keydown("ㅇ", "KeyD");
  assert.deepEqual(h.calls.navigations, [[-1], [1]]);
});

test("bbox keeps creation and cycle overrides but ignores old class, delete and undo overrides", async t => {
  const h = await editor(t, { create: "KeyB", cycle: "KeyF", class1: "KeyQ", delete: "KeyX", backspace: "KeyV", undo: "Ctrl+Shift+KeyU" });
  h.keydown("n", "KeyN");
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  h.keydown("b", "KeyB");
  assert.equal(h.labeled("경계상자 생성").props["aria-pressed"], true);
  assert.equal(h.keydown("Tab").prevented, false);
  h.keydown("f", "KeyF");
  assert.match(h.box().props.className, /is-selected/);
  h.keydown("q", "KeyQ"); h.keydown("x", "KeyX"); h.keydown("v", "KeyV");
  assert.deepEqual(h.calls.changes, []);
  h.keydown("1", "Digit1");
  assert.equal(h.props.boxes[0].classId, 1);
  h.keydown("Backspace"); assert.deepEqual(h.props.boxes, []);
  h.setProps({ boxes: [BOX] });
  h.keydown("f", "KeyF"); h.keydown("Delete");
  assert.deepEqual(h.props.boxes, []);
  h.keydown("U", "KeyU", { metaKey: true, shiftKey: true });
  assert.equal(h.calls.undos, 0);
  h.keydown("z", "KeyZ", { ctrlKey: true });
  assert.equal(h.calls.undos, 1);
});

test("modifier-only keys, composition, typing, blocked edits and cancellation do not trigger actions", async t => {
  const h = await editor(t);
  h.click(h.control("경계상자 생성"));
  h.capture("경계상자 생성", "Control", "ControlLeft", { ctrlKey: true });
  h.capture("경계상자 생성", "u", "KeyU", { isComposing: true });
  assert.deepEqual(h.saves, []);
  h.capture("경계상자 생성", "u", "KeyU", { ctrlKey: true });
  assert.deepEqual(h.saves, [{ create: "Ctrl+KeyU" }]);
  h.click(h.control("이전 이미지"));
  h.control("이전 이미지").props.onBlur();
  assert.equal(textOf(h.control("이전 이미지")), "←");
  h.click(h.labeled("person 이름 변경"));
  h.keydown("z", "KeyZ", { ctrlKey: true, target: h.labeled("person 클래스 이름").host });
  h.keydown("z", "KeyZ", { ctrlKey: true, isComposing: true });
  h.keydown("z", "KeyZ", { ctrlKey: true, defaultPrevented: true });
  h.setProps({ readOnly: true });
  h.keydown("z", "KeyZ", { ctrlKey: true });
  assert.equal(h.calls.undos, 0);
});

test("inspection, review, unresolved type never expose or run account bindings", async t => {
  const h = await editor(t, { previous: "KeyA", create: "KeyB" });
  const navigate = h.props.onNavigate;
  for (const overrides of [
    { inspection: true }, { labelType: null },
    { review: { nextBoxId: 2, hidden: false, onEditing() {}, onDragging() {} } },
  ]) {
    h.setProps({ onNavigate: navigate, labelType: "bbox", review: undefined, inspection: false, ...overrides });
    assert.equal(h.find(n => n.props.className === "shortcut-key"), undefined);
    h.keydown("a", "KeyA"); h.keydown("b", "KeyB");
    assert.equal(h.labeled("선택").props["aria-pressed"], true);
    assert.deepEqual(h.calls.navigations, []);
  }
});


test("holding a captured navigation key does not advance an image", async t => {
  const h = await editor(t);
  h.click(h.control("다음 이미지"));
  h.capture("다음 이미지", "j", "KeyJ");
  h.keydown("j", "KeyJ", { repeat: true });
  assert.deepEqual(h.calls.navigations, []);
  h.keydown("j", "KeyJ");
  h.keydown("j", "KeyJ", { repeat: true });
  assert.deepEqual(h.calls.navigations, [[1], [1]]);
});

test("bbox fixed controls cannot be changed or shadowed by old settings", async t => {
  const h = await editor(t, { previous: "Digit1", next: "ArrowLeft", zoomIn: "Equal", class1: "KeyQ" });
  for (const name of ["클래스 1", "삭제", "삭제 보조", "실행취소", "확대", "축소"]) assert.equal(h.control(name), undefined);
  assert.equal(h.labeled("클래스 단축키 설정"), undefined);
  assert.equal(h.labeled("줌 단축키 설정"), undefined);
  const before = h.frame().props.style.width;
  h.keydown("=", "Equal");
  assert.equal(h.frame().props.style.width, before);
  h.keydown("ArrowLeft"); h.keydown("ArrowRight");
  assert.deepEqual(h.calls.navigations, [[-1], [1]]);
  h.keydown("1", "Numpad1");
  assert.equal(h.props.drawingClassId, 1);
  h.click(h.control("이전 이미지"));
  h.capture("이전 이미지", "1", "Numpad1");
  assert.deepEqual(h.saves, []);
  h.capture("이전 이미지", "a", "KeyA");
  assert.deepEqual(h.saves, [{ previous: "KeyA" }]);
});

test("polygon editor rebinds only navigation, creation, cancel and last point", async t => {
  const h = await editor(t);
  h.setProps({ labelType: "polygon", boxes: [] });
  for (const name of ["실행취소", "삭제", "경계상자 이동"]) assert.equal(h.control(name), undefined);
  assert.equal(h.labeled("클래스 단축키 설정"), undefined);
  for (const [name, key] of [["이전 이미지","A"], ["다음 이미지","D"], ["다각형 생성","P"], ["그리기 취소","Q"], ["최근 점 삭제","X"]]) {
    h.click(h.control(name));
    h.capture(name, key.toLowerCase(), "Key" + key);
  }
  assert.deepEqual(h.saves.at(-1), { previous: "KeyA", next: "KeyD", create: "KeyP", cancel: "KeyQ", backspace: "KeyX" });
  h.keydown("ArrowLeft"); h.keydown("ArrowRight"); h.keydown("n", "KeyN");
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  assert.deepEqual(h.calls.navigations, []);
  h.keydown("a", "KeyA"); h.keydown("d", "KeyD");
  assert.deepEqual(h.calls.navigations, [[-1], [1]]);
  h.keydown("p", "KeyP");
  h.pointer(h.stage(), "Down", { target: h.frame().host });
  h.keydown("Escape"); h.keydown("Backspace");
  assert.ok(h.find(n => n.type === "polyline"));
  h.keydown("x", "KeyX");
  assert.equal(h.find(n => n.type === "polyline"), undefined);
  h.keydown("q", "KeyQ");
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  h.click(h.control("그리기 취소"));
  for (const key of ["Space", "Enter", "Tab"]) h.capture("그리기 취소", key);
  assert.equal(h.saves.length, 5);
  h.capture("그리기 취소", "Escape");
  assert.equal(h.saves.at(-1).cancel, undefined);
  assert.equal(h.saves.at(-1).create, "KeyP");
});

for (const labelType of ["bbox", "polygon"]) {
  test(`market ${labelType} shares creation and cycle bindings without navigating tasks`, async t => {
    const h = await editor(t, { previous: "KeyA", next: "KeyD", create: "KeyP", cycle: "KeyF" });
    const polygon = labelType === "polygon";
    h.setProps({ labelType, onNavigate: undefined, boxes: polygon
      ? [{ ...BOX, points: [10, 10, 20, 10, 15, 20] }] : [BOX] });
    assert.equal(h.keydown("a", "KeyA").prevented, false);
    assert.equal(h.keydown("d", "KeyD").prevented, false);
    assert.equal(h.keydown("Tab").prevented, false);
    assert.equal(h.keydown("f", "KeyF").prevented, true);
    assert.match(h.labeled(polygon ? "person 다각형" : "person 바운딩 박스").props.className, /is-selected/);
    const cycle = polygon ? "다음 다각형" : "경계상자 이동";
    h.click(h.control(cycle));
    h.capture(cycle, "j", "KeyJ");
    assert.deepEqual(h.saves.at(-1), { previous: "KeyA", next: "KeyD", create: "KeyP", cycle: "KeyJ" });
    h.keydown("p", "KeyP");
    assert.equal(h.labeled(polygon ? "다각형 생성" : "경계상자 생성").props["aria-pressed"], true);
    assert.deepEqual(h.calls.navigations, []);
  });
}

test("polygon cycle defaults to Tab and can be rebound and restored", async t => {
  const h = await editor(t);
  h.setProps({ labelType: "polygon" });
  h.click(h.control("다음 다각형"));
  h.capture("다음 다각형", "r", "KeyR");
  assert.equal(h.keydown("Tab").prevented, false);
  assert.equal(h.keydown("r", "KeyR").prevented, true);
  h.click(h.control("다음 다각형"));
  h.capture("다음 다각형", "Tab");
  assert.deepEqual(h.saves.at(-1), {});
  assert.equal(h.keydown("Tab").prevented, true);
});
