import assert from "node:assert/strict";
import test from "node:test";
import { harness, textOf } from "./helpers/page-harness.mjs";

test("worker updates overwrite a batch in place, preserve ANSI styles and stop at the final snapshot", async t => {
  let state = "running", write, stream;
  const view = await harness(t, "RunDetailPage", "owner", { runId: 7 }, {
    getRunStatus: () => ({ id: 7, state, weights: "yolo26s.pt", epoch: 1, epochs: 2 }),
    getRunMetrics: [],
    getRunLog: (_, signal, show) => {
      if (state === "failed") return "마지막 출력\nError: interrupted";
      stream = signal;
      write = show;
      return new Promise(() => {});
    },
  });
  const screen = () => view.find(node => node.props.role === "log");
  const header = "\x1b[34m\x1b[1mtrain:\x1b[0m  준비\r\n";
  const start = header + "\r\x1b[K    1/2  25%";
  write(start);
  assert.equal(textOf(screen()), "train:  준비    1/2  25%");
  const label = view.find(node => node.type === "span" && node.props.children === "train:");
  assert.equal(label.props.style.fontWeight, 700);
  assert.ok(label.props.style.color);
  write(start + "\r\x1b[K    1/2  75%\x1b[3");
  assert.equal(textOf(screen()), "train:  준비    1/2  75%");
  const search = () => view.find(node => node.props.placeholder === "출력 검색");
  search().props.onChange({ target: { value: "TRAIN:" } });
  assert.equal(textOf(screen()), "train:  준비");
  search().props.onChange({ target: { value: "" } });
  screen().props.onScroll({ currentTarget: { scrollHeight: 600, clientHeight: 200, scrollTop: 120 } });
  assert.equal(view.button("자동 스크롤").props["aria-pressed"], false);
  state = "failed";
  [...view.context.timers.values()].find(timer => timer.delay === 2500).fire();
  await view.flush();
  assert.equal(stream.aborted, true);
  write("stale");
  assert.equal(textOf(screen()), "마지막 출력Error: interrupted");
  assert.doesNotMatch(screen().props.className, /is-live/);
});
