import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/api/uploadFlow.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { runTransferQueue, TransferRate } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));

const tick = () => new Promise(resolve => setImmediate(resolve));
const check = () => {};
function clock(t) {
  let ms = 0, sample;
  const original = globalThis.window;
  t.after(() => { globalThis.window = original; });
  t.mock.method(performance, "now", () => ms);
  t.mock.method(globalThis, "setInterval", fn => { sample = fn; return 1; });
  t.mock.method(globalThis, "clearInterval", () => { sample = undefined; });
  globalThis.window = { setTimeout: (fn, delay) => { ms += delay; queueMicrotask(fn); } };
  return { advance: time => { ms += time; sample?.(); }, now: () => ms, active: () => !!sample };
}

test("speed uses newly confirmed bytes only, with a warm-up and a bounded window", () => {
  const rate = new TransferRate();
  const resumed = 8_000_000_000;
  assert.equal(rate.read(0, resumed), null);
  assert.equal(rate.read(4000, resumed + 20_000_000), null);
  assert.equal(rate.read(5000, resumed + 25_000_000), 5_000_000);
  assert.equal(rate.read(10000, resumed + 25_000_000), 2_500_000);
  assert.equal(rate.read(25000, resumed + 25_000_000), null);
});

test("stable responses grow the window from two to four without losing any work", async () => {
  const active = new Set(), completed = new Set(), peaks = [];
  const control = { transferLimit: 2 };
  const run = runTransferQueue(Array.from({length: 36}, (_, i) => i), control, check, async i => {
    active.add(i);
    peaks.push(active.size);
    await tick();
    active.delete(i);
    assert(!completed.has(i));
    completed.add(i);
  });
  assert.equal(active.size, 2);
  await run;
  assert.equal(control.transferLimit, 4);
  assert.equal(Math.max(...peaks), 4);
  assert.equal(completed.size, 36);
});

test("one congested wave reduces once and defers retries and new work together", async t => {
  const c = clock(t);
  const attempts = [];
  const control = { transferLimit: 4 };
  await runTransferQueue([1,2,3,4,5], control, check, async i => {
    attempts.push([i,c.now()]);
    if (i < 3 && c.now() === 0) throw { status: 429, retryAfterMs: i * 1500 };
    await tick();
  });
  assert.equal(control.transferLimit, 2);
  assert.deepEqual(attempts.slice(4).map(([n]) => n), [1,2,5]);
  assert(attempts.slice(4).every(([, ms]) => ms >= 3000));
});

test("a single stalled request is detected despite another request making progress", async t => {
  const c = clock(t);
  const control = { transferLimit: 2 };
  const stats = [];
  let release, reportActive;
  const pending = new Promise(resolve => { release = resolve; });
  const run = runTransferQueue([1,2], control, check, async (i, report) => {
    if (i === 2) reportActive = report;
    await pending;
  }, state => stats.push(state));
  c.advance(8000);
  reportActive(150000, false);
  c.advance(4200);
  assert.equal(stats.at(-1).stalled, true);
  assert.equal(stats.at(-1).limit, 1);
  assert.equal(stats.at(-1).active, 2);
  release();
  await run;
  assert.equal(c.active(), false);
});

test("a delayed server acknowledgement after a fast upload reduces the next window", async t => {
  const c = clock(t);
  const control = { transferLimit: 4 };
  await runTransferQueue([1], control, check, async (_, report) => {
    c.advance(200);
    report(1600000, true);
    c.advance(2300);
  });
  assert.equal(control.transferLimit, 2);
});

test("permanent responses stop, transient overload is bounded and retains Retry-After", async t => {
  const c = clock(t);
  for (const status of [403, 413, 501, 507]) {
    let calls = 0;
    await assert.rejects(runTransferQueue([1], {}, check, async () => {
      calls++;
      throw { status };
    }), {status});
    assert.equal(calls, 1);
  }
  const control = {};
  let calls = 0;
  await assert.rejects(runTransferQueue([1], control, check, async () => {
    calls++;
    throw { status: 503, retryAfterMs: 3000 };
  }), {status: 503});
  assert.equal(calls, 3);
  assert.equal(c.now(), 6000);
  assert(control.retryNotBefore > Date.now());
  await runTransferQueue([1], control, check, async () => assert(c.now() >= 8900));
});

test("pause while waiting for the server never dispatches a retry", async t => {
  const c = clock(t);
  let calls = 0;
  const checkPause = () => { if (c.now() >= 1000) throw new Error("paused"); };
  await assert.rejects(runTransferQueue([1], {}, checkPause, async () => {
    calls++;
    throw { status: 429, retryAfterMs: 60_000 };
  }), /paused/);
  assert.equal(calls, 1);
  assert.equal(c.now(), 1000);
});
