import assert from "node:assert/strict";
import test from "node:test";
import { BOX, harness, textOf } from "./helpers/canvas-harness.mjs";

async function editor(t, keys = {}) {
  const saves = [];
  const shortcuts = { keys, status: "ready", save(next) { saves.push(next); this.keys = next; } };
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

test("only reassigned creation, cycle, class, delete and undo keys dispatch", async t => {
  const h = await editor(t, { create: "KeyB", cycle: "KeyF", class1: "KeyQ", delete: "KeyX", backspace: "KeyV", undo: "Ctrl+Shift+KeyU" });
  h.keydown("n", "KeyN");
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  h.keydown("b", "KeyB");
  assert.equal(h.labeled("경계상자 생성").props["aria-pressed"], true);
  assert.equal(h.keydown("Tab").prevented, false);
  h.keydown("f", "KeyF");
  assert.match(h.box().props.className, /is-selected/);
  h.keydown("1", "Digit1"); h.keydown("Backspace"); h.keydown("Delete");
  assert.deepEqual(h.calls.changes, []);
  h.keydown("q", "KeyQ");
  assert.equal(h.props.boxes[0].classId, 1);
  h.keydown("x", "KeyX"); assert.deepEqual(h.props.boxes, []);
  h.setProps({ boxes: [BOX] });
  h.keydown("f", "KeyF"); h.keydown("v", "KeyV");
  assert.deepEqual(h.props.boxes, []);
  h.keydown("z", "KeyZ", { ctrlKey: true }); h.keydown("u", "KeyU", { ctrlKey: true });
  assert.equal(h.calls.undos, 0);
  h.keydown("U", "KeyU", { metaKey: true, shiftKey: true });
  assert.equal(h.calls.undos, 1);
});

test("modifier-only keys, composition, typing, blocked edits and cancellation do not trigger actions", async t => {
  const h = await editor(t);
  h.click(h.control("실행취소"));
  h.capture("실행취소", "Control", "ControlLeft", { ctrlKey: true });
  h.capture("실행취소", "u", "KeyU", { isComposing: true });
  assert.deepEqual(h.saves, []);
  h.capture("실행취소", "u", "KeyU", { ctrlKey: true });
  assert.deepEqual(h.saves, [{ undo: "Ctrl+KeyU" }]);
  h.click(h.control("삭제"));
  h.control("삭제").props.onBlur();
  assert.equal(textOf(h.control("삭제")), "Del");
  h.click(h.labeled("person 이름 변경"));
  h.keydown("u", "KeyU", { ctrlKey: true, target: h.labeled("person 클래스 이름").host });
  h.keydown("u", "KeyU", { ctrlKey: true, isComposing: true });
  h.keydown("u", "KeyU", { ctrlKey: true, defaultPrevented: true });
  h.setProps({ readOnly: true });
  h.keydown("u", "KeyU", { ctrlKey: true });
  assert.equal(h.calls.undos, 0);
});

test("market, inspection, review, unresolved type and polygon never expose or run account bindings", async t => {
  const h = await editor(t, { previous: "KeyA", create: "KeyB" });
  const navigate = h.props.onNavigate;
  for (const overrides of [
    { onNavigate: undefined }, { inspection: true }, { labelType: "polygon" }, { labelType: null },
    { review: { nextBoxId: 2, hidden: false, onEditing() {}, onDragging() {} } },
  ]) {
    h.setProps({ onNavigate: navigate, labelType: "bbox", review: undefined, inspection: false, ...overrides });
    assert.equal(h.find(n => n.props.className === "shortcut-key"), undefined);
    h.keydown("a", "KeyA"); h.keydown("b", "KeyB");
    assert.equal(h.labeled("선택").props["aria-pressed"], true);
    assert.deepEqual(h.calls.navigations, []);
  }
});


test("holding the captured key cannot delete a selection or advance an image", async t => {
  const h = await editor(t);
  h.keydown("Tab");
  h.click(h.control("삭제"));
  h.capture("삭제", "x", "KeyX");
  h.keydown("x", "KeyX", { repeat: true });
  assert.equal(h.props.boxes.length, 1);
  h.keydown("x", "KeyX");
  assert.equal(h.props.boxes.length, 0);
  h.click(h.control("다음 이미지"));
  h.capture("다음 이미지", "j", "KeyJ");
  h.keydown("j", "KeyJ", { repeat: true });
  assert.deepEqual(h.calls.navigations, []);
  h.keydown("j", "KeyJ");
  h.keydown("j", "KeyJ", { repeat: true });
  assert.deepEqual(h.calls.navigations, [[1], [1]]);
});

test("keypad retains the default class shortcut and follows an explicit reassignment", async t => {
  const h = await editor(t);
  h.keydown("1", "Numpad1");
  assert.equal(h.props.drawingClassId, 1);
  h.click(h.labeled("클래스 단축키 설정"));
  h.click(h.control("클래스 1"));
  h.capture("클래스 1", "q", "KeyQ");
  h.keydown("0", "Numpad0");
  h.keydown("1", "Numpad1");
  assert.equal(h.props.drawingClassId, 0);
  h.click(h.control("이전 이미지"));
  h.capture("이전 이미지", "1", "Numpad1");
  h.keydown("1", "Numpad1");
  assert.deepEqual(h.calls.navigations, [[-1]]);
});

test("zoom keys can be set and released without changing other settings", async t => {
  const h = await editor(t, { previous: "KeyA" });
  h.click(h.labeled("줌 단축키 설정"));
  h.click(h.control("확대"));
  h.capture("확대", "=", "Equal");
  const before = h.frame().props.style.width;
  h.keydown("=", "Equal");
  assert.ok(h.frame().props.style.width > before);
  h.click(h.labeled("확대 단축키 해제"));
  assert.deepEqual(h.saves.at(-1), { previous: "KeyA" });
  assert.equal(h.keydown("=", "Equal").prevented, false);
});
