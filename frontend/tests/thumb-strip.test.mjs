import assert from "node:assert/strict";
import test from "node:test";
import { harness, textOf } from "./helpers/page-harness.mjs";

test("the strip centers the selected image, requests only visible thumbnails and commits a scrub on release", async t => {
  const selected = [], offsets = [], ranges = [], requested = new Set();
  const props = {
    total: 100, currentIndex: 49,
    onSelect: index => selected.push(index),
    onNavigate: offset => offsets.push(offset),
    onRangeRequest: (...range) => ranges.push(range),
    thumbnailAt: index => { requested.add(index); return `/preview/${index}/thumb`; },
  };
  const view = await harness(t, "../components/ThumbStrip", "owner", props);
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  t.after(() => { delete globalThis.ResizeObserver; });
  assert.equal(requested.size, 0);
  view.find(node => node.props.className === "thumb-list").props.ref({ clientWidth: 490 });
  await view.flush();
  assert.deepEqual([...requested], [47, 48, 49, 50, 51]);
  assert.deepEqual(ranges, [[47, 52]]);
  const labeled = label => view.find(node => node.props["aria-label"] === label);
  assert.equal(textOf(view.find(node => node.props["aria-current"])), "50");
  labeled("51번 이미지").props.onClick();
  labeled("이전 이미지").props.onClick();
  labeled("다음 이미지").props.onClick();
  assert.deepEqual(offsets, [-1, 1]);
  const slider = () => labeled("이미지 위치 이동").props;
  slider().onChange({ currentTarget: { valueAsNumber: 99 } });
  assert.deepEqual(selected, [50]);
  slider().onPointerUp();
  assert.deepEqual(selected, [50, 99]);
  props.currentIndex = 99;
  await view.flush();
  assert.deepEqual(ranges.at(-1), [95, 100]);
  assert.equal(labeled("다음 이미지").props.disabled, true);
  slider().onChange({ currentTarget: { valueAsNumber: 0 } });
  slider().onKeyUp();
  assert.deepEqual(selected, [50, 99, 0]);
});
