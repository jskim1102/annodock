import assert from "node:assert/strict";
import test from "node:test";

import { BOX, harness } from "./helpers/canvas-harness.mjs";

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

for (const reason of ["Escape", "new boxes", "read-only", "lost capture"]) {
  test(`cancel a queued preview on ${reason} without saving the old snapshot`, async (t) => {
    const h = await harness(t);
    h.pointer(h.box(), "Down");
    h.pointer(h.stage(), "Move", { clientX: 40 });
    h.pointer(h.stage(), "Move", { clientX: 52 }, false);
    if (reason === "Escape") h.keydown("Escape");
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
