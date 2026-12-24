import assert from "node:assert/strict";
import test from "node:test";

import { BOX, harness, textOf } from "./helpers/canvas-harness.mjs";

function startCorner(h, x = 80, y = 70) {
  h.click(h.labeled("경계상자 생성"));
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: x, clientY: y });
  h.pointer(h.stage(), "Up", { clientX: x + 1, clientY: y + 2 });
  h.stage().props.onLostPointerCapture({ pointerId: 7 });
}

const draft = h => h.find(node => node.props.className === "editor-box draft-box");

test("the box shortcut list stays the same when switching between select and draw", async t => {
  const h = await harness(t);
  const shortcuts = () => textOf(h.find(node => node.props.className === "shortcut-list"));
  const initial = shortcuts();
  assert.doesNotMatch(initial, /팬|Space|그리기 취소|Esc|50단계|박스 그리기|두 모서리 클릭 또는 드래그/);
  assert.match(initial, /^이전 이미지←다음 이미지→줌휠경계상자 생성N경계상자 이동Tab/);
  assert.match(initial, /삭제Del Backspace실행취소Ctrl \+ Z/);
  h.click(h.labeled("경계상자 생성"));
  assert.equal(shortcuts(), initial);
  h.click(h.labeled("선택"));
  assert.equal(shortcuts(), initial);
  h.setProps({ onNavigate: undefined });
  assert.doesNotMatch(shortcuts(), /이전 이미지|다음 이미지/);
});

for (const key of ["Delete", "Backspace"]) {
  test(`${key} deletes the selected box`, async t => {
    const h = await harness(t);
    h.keydown("Tab");
    h.keydown(key);
    assert.deepEqual(h.calls.changes, [[]]);
  });
}

test("a click anchors a box, hover previews it, and a second click over another box commits once", async t => {
  const h = await harness(t);
  startCorner(h);
  assert.equal(h.stage().host.hasPointerCapture(7), false);
  h.pointer(h.stage(), "Move", { buttons: 0, clientX: 55, clientY: 60 });
  const { left, top, width, height } = draft(h).props.style;
  assert.deepEqual([left, top, width, height], [55, 60, 25, 10]);
  assert.deepEqual(h.calls.changes, []);
  h.pointer(h.stage(), "Move", { buttons: 0, clientX: 35, clientY: 45 }, false);
  h.pointer(h.stage(), "Down", { target: h.box().host, clientX: 30, clientY: 25 });
  assert.deepEqual(h.calls.changes, [[BOX, { ...BOX, id: 2, x: 30, y: 25, width: 50, height: 45 }]]);
  h.pointer(h.stage(), "Up", { clientX: 32, clientY: 27 });
  assert.equal(h.calls.changes.length, 1);
  assert.equal(draft(h), undefined);
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
});

test("slipping horizontally during the first click still anchors the box", async t => {
  const h = await harness(t, { boxes: [] });
  h.keydown("n", "KeyN");
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 10, clientY: 20 });
  h.pointer(h.stage(), "Up", { clientX: 16, clientY: 21 });
  assert.deepEqual(h.calls.changes, []);
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 50, clientY: 60 });
  h.pointer(h.stage(), "Up");
  assert.deepEqual(h.calls.changes, [[{ ...BOX, x: 10, y: 20, width: 40, height: 40 }]]);
});

test("a tiny or off-image second click keeps the anchor and the next valid click uses the visible class", async t => {
  const h = await harness(t, { boxes: [], imageWidth: 4000, imageHeight: 4000 });
  startCorner(h, 10, 20);
  for (const input of [
    { target: h.frame().host, clientX: 11, clientY: 60 },
    { target: h.stage().host, clientX: 110, clientY: 110 },
    { target: h.frame().host, clientX: 50, clientY: 60, isPrimary: false },
  ]) {
    h.pointer(h.stage(), "Down", input);
    h.pointer(h.stage(), "Up");
  }
  assert.deepEqual(h.calls.changes, []);
  h.keydown("1", "Digit1");
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 40, clientY: 60, pointerId: 9 });
  assert.deepEqual(h.calls.changes, [[{ ...BOX, classId: 1, x: 400, y: 800, width: 1200, height: 1600 }]]);
});

test("Escape leaves the first corner and drawing tool active", async t => {
  const h = await harness(t);
  startCorner(h);
  h.keydown("Escape");
  assert.equal(h.labeled("경계상자 생성").props["aria-pressed"], true);
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 55, clientY: 60 });
  assert.deepEqual(h.props.boxes[1], { ...BOX, id: 2, x: 55, y: 60, width: 25, height: 10 });
});

for (const reason of ["select", "image", "read-only", "undo"]) {
  test(`discard an unfinished two-click box on ${reason}`, async t => {
    const h = await harness(t);
    startCorner(h);
    h.pointer(h.stage(), "Move", { buttons: 0, clientX: 90, clientY: 95 }, false);
    if (reason === "select") h.click(h.labeled("선택"));
    if (reason === "image") h.setProps({ imageSrc: "another.jpg" });
    if (reason === "read-only") h.setProps({ readOnly: true });
    if (reason === "undo") h.setProps({ boxes: [] });
    assert.equal(h.frames.size, 0);
    h.pointer(h.stage(), "Move", { buttons: 0, clientX: 10, clientY: 10 });
    assert.equal(draft(h), undefined);
    assert.deepEqual(h.calls.changes, []);
  });
}

test("fit and zoom scale box geometry without scaling the stroke or changing image coordinates", async (t) => {
  const h = await harness(t);
  for (const size of [64, 1920, 8192]) {
    const box = { ...BOX, x: size / 4, y: size / 8, width: size / 2, height: size / 4 };
    h.setProps({ imageWidth: size, imageHeight: size, boxes: [box] });
    for (const zoomIn of [false, true]) {
      if (zoomIn) h.click(h.labeled("확대"));
      const frame = h.frame().props.style;
      const style = h.box().props.style;
      assert.doesNotMatch(frame.transform, /scale/);
      if (zoomIn) assert.ok(frame.width > 100);
      else assert.equal(frame.width, 100);
      assert.equal(style.left, frame.width / 4);
      assert.equal(style.top, frame.height / 8);
      assert.equal(style.width, frame.width / 2);
      assert.equal(style.height, frame.height / 4);
    }
  }
  assert.deepEqual(h.calls.changes, []);
});

test("drawing on a downscaled image previews screen pixels and saves image pixels", async (t) => {
  const h = await harness(t, { imageWidth: 4000, imageHeight: 4000, boxes: [] });
  h.click(h.labeled("경계상자 생성"));
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 10, clientY: 20 });
  h.pointer(h.stage(), "Move", { clientX: 40, clientY: 60 });
  const { left, top, width, height } = h.find(node => node.props.className === "editor-box draft-box").props.style;
  assert.deepEqual([left, top, width, height], [10, 20, 30, 40]);
  h.pointer(h.stage(), "Up");
  assert.deepEqual(h.calls.changes[0], [{ ...BOX, x: 400, y: 800, width: 1200, height: 1600 }]);
});

test("a burst of moves paints once and pointerup uses the final coordinates before the next paint", async (t) => {
  const h = await harness(t);
  h.pointer(h.box(), "Down");
  for (const x of [28, 30, 40]) h.pointer(h.stage(), "Move", { clientX: x }, false);
  assert.equal(h.frames.size, 1);
  assert.equal(h.box().props.style.left, BOX.x);
  h.paint();
  assert.equal(h.box().props.style.left, 35);
  assert.deepEqual(h.calls.changes, []);
  h.pointer(h.stage(), "Move", { clientX: 42 }, false);
  h.pointer(h.stage(), "Up", { clientX: 48 }, false);
  assert.equal(h.frames.size, 0);
  assert.deepEqual(h.calls.changes, [[{ ...BOX, x: 43 }]]);
  h.paint();
  assert.equal(h.box().props.style.left, 43);
});

test("a second pointer cannot end or replace the active edit", async (t) => {
  const h = await harness(t);
  h.pointer(h.box(), "Down");
  h.pointer(h.box(), "Down", { pointerId: 8 });
  h.pointer(h.stage(), "Up", { pointerId: 8, clientX: 80 });
  assert.equal(h.stage().host.hasPointerCapture(7), true);
  assert.deepEqual(h.calls.changes, []);
  h.pointer(h.stage(), "Up", { clientX: 40 });
  assert.deepEqual(h.calls.changes, [[{ ...BOX, x: 35 }]]);
});

test("Escape leaves an active drag intact until pointerup", async t => {
  const h = await harness(t);
  h.pointer(h.box(), "Down");
  h.pointer(h.stage(), "Move", { clientX: 40 });
  h.keydown("Escape");
  h.pointer(h.stage(), "Up");
  assert.deepEqual(h.calls.changes, [[{ ...BOX, x: 35 }]]);
});

for (const reason of ["pointer cancel", "new boxes", "read-only", "lost capture"]) {
  test(`cancel a queued preview on ${reason} without saving the old snapshot`, async (t) => {
    const h = await harness(t);
    h.pointer(h.box(), "Down");
    h.pointer(h.stage(), "Move", { clientX: 40 });
    h.pointer(h.stage(), "Move", { clientX: 52 }, false);
    if (reason === "pointer cancel") h.pointer(h.stage(), "Cancel");
    if (reason === "new boxes") h.setProps({ boxes: [{ ...BOX, x: 3 }] });
    if (reason === "read-only") { h.setProps({ readOnly: true }); h.setProps({ readOnly: false }); }
    if (reason === "lost capture") h.stage().props.onLostPointerCapture({ pointerId: 7 });
    assert.equal(h.frames.size, 0);
    h.pointer(h.stage(), "Up");
    assert.equal(h.stage().host.hasPointerCapture(7), false);
    assert.deepEqual(h.calls.changes, []);
    assert.equal(h.box().props.style.left, reason === "new boxes" ? 3 : BOX.x);
  });
}

test("resizing a tiny box against the image edge never produces negative coordinates", async (t) => {
  const small = { ...BOX, x: 0, y: 0, width: 2, height: 2 };
  const h = await harness(t, { boxes: [small] });
  h.keydown("Tab");
  h.pointer(h.find((node) => node.props.className === "resize-handle handle-nw"), "Down", { clientX: 0, clientY: 0 });
  h.pointer(h.stage(), "Up", { clientX: 1, clientY: 1 });
  assert.deepEqual(h.calls.changes, []);
  assert.deepEqual(h.props.boxes, [small]);
});
