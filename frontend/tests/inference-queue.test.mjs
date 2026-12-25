import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/utils/inferenceQueue.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { createInferenceQueue } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

test("only the latest pending request reaches the CPU and revisiting uses a cached result", async () => {
  const calls = [];
  let finish;
  const queue = createInferenceQueue(async id => {
    calls.push(id);
    if (id === 1) await new Promise(resolve => { finish = resolve; });
    return new Blob([String(id)]);
  });
  const first = new AbortController(), second = new AbortController(), third = new AbortController();
  const one = queue.request(1, first.signal);
  await Promise.resolve();
  first.abort();
  const two = queue.request(2, second.signal);
  second.abort();
  const three = queue.request(3, third.signal);
  assert.deepEqual(calls, [1]);
  finish();
  const [png, skipped, selected] = await Promise.all([one, two, three]);
  assert.equal(skipped, null);
  assert.equal(await selected.text(), "3");
  assert.equal(await queue.request(1, third.signal), png);
  assert.deepEqual(calls, [1, 3]);
  queue.close();
  assert.equal(queue.cached(1), undefined);
});

test("failure does not block later predictions and both cache limits evict older results", async () => {
  const queue = createInferenceQueue(async id => {
    if (id === 1) throw new Error("prediction failed");
    return { size: id === 11 ? 32 * 1024 * 1024 : 1 };
  });
  const { signal } = new AbortController();
  await assert.rejects(queue.request(1, signal), /prediction failed/);
  for (let id = 2; id <= 10; id++) await queue.request(id, signal);
  assert.equal(queue.cached(2), undefined);
  assert.ok(queue.cached(3));
  await queue.request(11, signal);
  assert.equal(queue.cached(3), undefined);
  assert.ok(queue.cached(11));
  queue.close();
});

test("closing a viewer cancels its outstanding fetch and ignores a late response", async () => {
  let finish, signal;
  const queue = createInferenceQueue((_id, current) => {
    signal = current;
    return new Promise(resolve => { finish = resolve; });
  });
  const request = queue.request(1, new AbortController().signal);
  await Promise.resolve();
  queue.close();
  assert.equal(signal.aborted, true);
  finish(new Blob(["late"]));
  assert.equal(await request, null);
  assert.equal(queue.cached(1), undefined);
});

test("batch requests only visible misses, and thumbnails never replace full results", async () => {
  const calls = [];
  const queue = createInferenceQueue(() => assert.fail("legacy request"), async (ids, selected) => {
    calls.push([ids, selected]);
    return new Map(ids.map(id => [id, new Blob([id === selected ? "full" : "thumb"])]));
  });
  const { signal } = new AbortController();
  queue.setVisible([1, 2, 3, 4]);
  await queue.request(1, signal);
  assert.equal(await queue.cached(1).text(), "full");
  assert.equal(queue.cached(2), undefined);
  assert.equal(await (await queue.request(2, signal, true)).text(), "thumb");
  await queue.request(2, signal);
  queue.setVisible([3, 4, 5, 6]);
  await Promise.all([5, 6].map(id => queue.request(id, signal, true)));
  assert.deepEqual(calls, [[[1, 2, 3, 4], 1], [[2], 2], [[5, 6], null]]);
  queue.close();
  assert.equal(queue.cached(2), undefined);
  assert.equal(queue.cached(5, true), undefined);
});
