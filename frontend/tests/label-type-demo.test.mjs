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

// v3: each label type is a card holding its own watch-only demo.
test("new project dialog shows a watch-only label demo inside each label type card", () => {
  assert.match(dialog, /<label className="label-type-option"[\s\S]*?<input\s+type="radio"[\s\S]*?<LabelTypeDemo kind=\{value\} \/>\s*<\/label>[\s\S]*?<div className="dialog-actions">/);
  // 키포인트는 예시 카드만 있다 (2026-12-04 사용자 — 박스 · 다각형 · 키포인트 세 칸). 고르는 항목 · 타입은 박스 · 다각형 그대로다.
  assert.match(dialog, /<div className="label-type-option is-demo-only"[\s\S]*?키포인트[\s\S]*?<LabelTypeDemo kind="keypoint" \/>\s*<\/div>/);
  const radios = dialog.match(/<input\s+type="radio"/g) ?? [];
  assert.equal(radios.length, 1, "only the LABEL_TYPES map renders radios");
  assert.doesNotMatch(dialog, /value: "keypoint"/);
  for (const kind of KINDS) {
    assert.match(demos, new RegExp(`kind: "${kind}"`));
  }
  assert.match(demos, /role="img"\s+aria-label=\{alt\}/);
  assert.match(demos, /prefers-reduced-motion: reduce/);
  assert.match(demos, /return \(\) => cancelAnimationFrame\(raf\);/);
  assert.doesNotMatch(demos, /onClick|<button/);
});
