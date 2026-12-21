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
  assert.equal(rate.read(0, resumed).bytesPerSecond, null);
  assert.equal(rate.read(4000, resumed + 20_000_000).bytesPerSecond, null);
  assert.deepEqual(rate.read(5000, resumed + 25_000_000), { bytesPerSecond: 5_000_000, etaBytesPerSecond: null });
  assert.equal(rate.read(10000, resumed + 25_000_000).bytesPerSecond, 2_500_000);
  assert.equal(rate.read(25000, resumed + 25_000_000).bytesPerSecond, null);
});

test("the recorded 127.4 GiB upload keeps live speeds while ETA varies by at most three minutes", () => {
  const rate = new TransferRate();
  const speeds = [7.29, 7.96, 7.97, 8.16, 8.30, 8.84, 8.84, 8.97, 8.64, 8.65];
  const mib = 1024 ** 2;
  const total = 127.4 * 1024 * mib;
  const restored = 2.9 * 1024 * mib - 20 * speeds[0] * mib;
  for (let t = 0; t < 20; t++) {
    assert.equal(rate.read(t * 1000, restored + t * speeds[0] * mib).etaBytesPerSecond, null);
  }
  const remaining = speeds.map((speed, i) => {
    // Reconstruct the acknowledged byte count from each 20-second speed reading.
    const received = restored + (i * speeds[0] + 20 * speed) * mib;
    const sample = rate.read((20 + i) * 1000, received);
    assert.equal((sample.bytesPerSecond / mib).toFixed(2), speed.toFixed(2));
    assert.ok(sample.etaBytesPerSecond > 0);
    return Math.ceil((total - received) / sample.etaBytesPerSecond);
  });
  assert.ok(Math.max(...remaining) - Math.min(...remaining) <= 180);
});

test("a sustained 50% slowdown brings ETA within 5% of the new duration in three minutes", () => {
  const rate = new TransferRate();
  const mib = 1024 ** 2;
  let sample;
  for (let t = 0; t <= 240; t += 0.5) {
    const received = (8 * Math.min(t, 60) + 4 * Math.max(0, t - 60)) * mib;
    sample = rate.read(t * 1000, received);
  }
  assert.ok(Math.abs(4 * mib / sample.etaBytesPerSecond - 1) <= 0.05);
});

test("ETA warms up again after a long login wait with running or suspended timers", () => {
  for (const suspended of [false, true]) {
    const rate = new TransferRate();
    for (let t = 0; t < 20; t++) rate.read(t * 1000, t * 1000);
    assert.equal(rate.read(20_000, 20_000).etaBytesPerSecond, 1000);
    if (!suspended) {
      for (let t = 21; t <= 49; t++) rate.read(t * 1000, 20_000);
    }
    for (let t = 0; t < 20; t++) {
      assert.equal(rate.read(50_000 + t * 1000, 21_000 + t * 500).etaBytesPerSecond, null);
    }
    assert.equal(rate.read(70_000, 31_000).etaBytesPerSecond, 500);
  }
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
