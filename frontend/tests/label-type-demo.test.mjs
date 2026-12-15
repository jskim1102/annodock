import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  BONES,
  BOX,
  DEMO_H,
  DEMO_W,
  JOINTS,
  KEYPOINT_ORDER,
  OUTLINE,
  demoCycleSeconds,
  demoFrame,
  demoStillSeconds,
  demoTargets,
} from "../src/utils/labelTypeDemo.ts";

const KINDS = ["bbox", "polygon", "keypoint"];
const CURSOR_HEIGHT = 17.4;
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const dialog = await read("../src/components/NewProjectDialog.tsx");
const demos = await read("../src/components/LabelTypeDemos.tsx");

test("each label demo starts empty, ends complete, and fades out before it repeats", () => {
  for (const kind of KINDS) {
    const cycle = demoCycleSeconds(kind);
    assert.equal(demoFrame(kind, 0).placed, 0, kind);
    const still = demoFrame(kind, demoStillSeconds(kind));
    assert.deepEqual([still.done, still.placed, still.alpha], [true, demoTargets(kind).length, 1], kind);
    assert.equal(demoFrame(kind, cycle - 0.01).alpha, 0, kind);
    assert.deepEqual(demoFrame(kind, cycle + 0.3), demoFrame(kind, 0.3), kind);
  }
});

test("label demo never takes a placed point back and keeps the whole cursor on the canvas", () => {
  for (const kind of KINDS) {
    let placed = 0;
    for (let t = 0; t < demoCycleSeconds(kind); t += 1 / 60) {
      const frame = demoFrame(kind, t);
      assert.ok(frame.placed >= placed, `${kind} @${t}`);
      placed = frame.placed;
      const [x, y] = frame.cursor;
      assert.ok(x >= 0 && x <= DEMO_W && y >= 0 && y + CURSOR_HEIGHT <= DEMO_H, `${kind} cursor ${x},${y}`);
    }
  }
});

test("box demo drags from one corner to the opposite corner", () => {
  const [from, to] = demoTargets("bbox");
  assert.deepEqual([from, to], [[BOX[0], BOX[1]], [BOX[2], BOX[3]]]);
  const dragging = demoFrame("bbox", 1.4);
  assert.deepEqual([dragging.placed, dragging.done], [1, false]);
  assert.ok(dragging.cursor[0] > from[0] && dragging.cursor[0] < to[0]);
});

test("the person's outline and joints sit inside the box", () => {
  const [x1, y1, x2, y2] = BOX;
  for (const [x, y] of [...OUTLINE, ...Object.values(JOINTS)]) {
    assert.ok(x >= x1 && x <= x2 && y >= y1 && y <= y2, `${x},${y}`);
  }
});

test("every skeleton bone joins two keypoints, and every joint gets placed once", () => {
  assert.deepEqual([...KEYPOINT_ORDER].sort(), Object.keys(JOINTS).sort());
  for (const [a, b] of BONES) {
    assert.ok(a in JOINTS && b in JOINTS && a !== b, `${a}-${b}`);
  }
});

test("new project dialog shows three watch-only label demos under the label type menu", () => {
  assert.match(dialog, /<SelectMenu\s+id="project-label-type"[\s\S]*?\/>\s*<\/div>\s*<LabelTypeDemos \/>[\s\S]*?<div className="dialog-actions">/);
  // 키포인트는 예시 칸만 — 고르는 항목 · 타입은 그대로다
  assert.doesNotMatch(dialog, /keypoint/);
  for (const kind of KINDS) {
    assert.match(demos, new RegExp(`kind: "${kind}"`));
  }
  assert.match(demos, /role="img"\s+aria-label=\{alt\}/);
  assert.match(demos, /prefers-reduced-motion: reduce/);
  assert.match(demos, /return \(\) => cancelAnimationFrame\(raf\);/);
  assert.doesNotMatch(demos, /onClick|<button/);
});
