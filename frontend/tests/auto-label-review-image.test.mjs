import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { BOX, CLASSES, harness, textOf } from "./helpers/canvas-harness.mjs";

test("sparse class IDs, class zero and legacy detections resolve to the right labels", async () => {
  const source = await readFile(new URL("../src/utils/autoLabelReview.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const { predictionBoxes } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  const job = { model_class_id: 8, model_classes: [{ class_id: 8, name: "boat" }, { class_id: 0, name: "person" }] };
  const box = { cx: .5, cy: .5, w: .25, h: .25, confidence: .9 };
  assert.deepEqual(predictionBoxes(job, [{ ...box, class_id: 0 }, { ...box, class_id: 8 }, box]),
    [{ ...box, name: "person" }, { ...box, name: "boat" }, { ...box, name: "boat" }]);
});

async function reviewCanvas(t, { drawingClassId, ...options } = {}) {
  const editing = [], dragging = [];
  const h = await harness(t, {
    canManageClasses: false,
    drawingClassId,
    classes: [...CLASSES, { id: 2, name: "forklift", count: 0, color: "#F59E0B" }],
    review: {
      toolbar: "미검수", nextBoxId: 5, hidden: false,
      onEditing: value => editing.push(value),
      onDragging: value => dragging.push(value),
      onShow: () => h.setProps({ review: { ...h.props.review, hidden: false } }),
      ...options,
    },
  });
  const activeClass = () => textOf(h.find(node => node.props.className === "inspector-class" && node.props["aria-pressed"]));
  return { ...h, editing, dragging, activeClass };
}

test("review uses the full list's next ID and accepts a class key between corner clicks", async t => {
  const h = await reviewCanvas(t);
  h.keydown("n", "KeyN");
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 90, clientY: 80 });
  h.pointer(h.stage(), "Up");
  assert.deepEqual(h.dragging, [true, false]);
  assert.equal(h.editing.at(-1), true);
  h.keydown("2", "Digit2");
  h.pointer(h.stage(), "Move", { buttons: 0, clientX: 35, clientY: 40 });
  assert.deepEqual(h.calls.changes, []);
  h.pointer(h.stage(), "Down", { target: h.box().host, clientX: 30, clientY: 25 });
  h.pointer(h.stage(), "Up");
  assert.deepEqual(h.calls.changes, [[BOX, { id: 5, classId: 2, x: 30, y: 25, width: 60, height: 55 }]]);
  assert.equal(h.props.drawingClassId, 2);
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  assert.equal(h.labeled("박스 삭제").props.disabled, false);
  assert.equal(h.editing.at(-1), true);
  h.keydown("Escape");
  assert.equal(h.labeled("박스 삭제").props.disabled, false);
  h.pointer(h.stage(), "Down");
  assert.equal(h.labeled("박스 삭제").props.disabled, true);
  assert.deepEqual(h.editing, [false, true, false]);
});

test("the next review frame keeps the chosen drawing class while inspecting other predictions", async t => {
  const h = await reviewCanvas(t, { drawingClassId: 2 });
  assert.match(h.activeClass(), /forklift/);
  h.keydown("Tab");
  assert.match(h.activeClass(), /person/);
  assert.equal(h.props.drawingClassId, 2);
  h.pointer(h.stage(), "Down");
  h.pointer(h.box(), "Down");
  h.pointer(h.stage(), "Up");
  assert.match(h.activeClass(), /person/);
  assert.equal(h.props.drawingClassId, 2);

  h.keydown("n", "KeyN");
  assert.match(h.activeClass(), /forklift/);
  for (const point of [60, 85]) {
    h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: point, clientY: point });
    h.pointer(h.stage(), "Up");
  }
  assert.deepEqual(h.calls.changes, [[BOX, { id: 5, classId: 2, x: 60, y: 60, width: 25, height: 25 }]]);
  h.keydown("n", "KeyN");
  h.keydown("0", "Digit0");
  assert.equal(h.props.drawingClassId, 0);
  assert.match(h.activeClass(), /person/);
});

test("a removed drawing class falls back to an available prediction and zero is a valid preference", async t => {
  const h = await reviewCanvas(t, { drawingClassId: 2 });
  h.setProps({ classes: CLASSES, boxes: [{ ...BOX, classId: 1 }] });
  h.keydown("n", "KeyN");
  assert.match(h.activeClass(), /vehicle/);
  h.keydown("0", "Digit0");
  assert.match(h.activeClass(), /person/);
});

test("review reserves 1, 2 and Backspace for votes until a box is selected", async t => {
  const h = await reviewCanvas(t);
  h.keydown("1", "Digit1");
  assert.match(h.activeClass(), /person/);
  h.keydown("2", "Digit2");
  h.keydown("Backspace");
  assert.match(h.activeClass(), /person/);
  assert.deepEqual(h.calls.changes, []);
  h.keydown("Tab");
  h.keydown("1", "Digit1");
  h.keydown("Backspace");
  assert.deepEqual(h.calls.changes, [[{ ...BOX, classId: 1 }], []]);
  assert.deepEqual(h.editing, [false, true, false]);
});

test("hiding boxes cancels a pending corner and drawing again reveals boxes before a drag", async t => {
  const h = await reviewCanvas(t);
  h.click(h.labeled("경계상자 생성"));
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 10, clientY: 10 });
  h.pointer(h.stage(), "Up");
  h.setProps({ review: { ...h.props.review, hidden: true } });
  assert.equal(h.editing.at(-1), false);
  h.keydown("n", "KeyN");
  assert.equal(h.props.review.hidden, false);
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 60, clientY: 70 });
  h.pointer(h.stage(), "Up", { clientX: 85, clientY: 90 });
  assert.deepEqual(h.calls.changes, [[BOX, { id: 5, classId: 0, x: 60, y: 70, width: 25, height: 20 }]]);
  assert.deepEqual(h.dragging, [true, false, true, false]);
  h.click(h.labeled("박스 삭제"));
  assert.deepEqual(h.calls.changes.at(-1), [BOX]);
  assert.equal(h.editing.at(-1), false);
});

test("the review box limit includes hidden predictions and leaves existing boxes editable", async t => {
  const h = await reviewCanvas(t, { nextBoxId: 1001 });
  assert.equal(h.labeled("경계상자 생성").props.disabled, true);
  h.keydown("n", "KeyN");
  assert.deepEqual(h.editing, [false]);
  h.pointer(h.box(), "Down");
  h.pointer(h.stage(), "Up", { clientX: 35, clientY: 25 });
  assert.deepEqual(h.calls.changes, [[{ ...BOX, x: 30 }]]);
  assert.deepEqual(h.dragging, [true, false]);
});
