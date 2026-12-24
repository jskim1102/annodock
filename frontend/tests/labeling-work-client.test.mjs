import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;

// The real module, with the shared request helpers recorded at the client boundary.
async function load(t) {
  const key = `__labelingWorkClient${Math.random().toString(16).slice(2)}`;
  const calls = [];
  globalThis[key] = calls;
  t.after(() => { delete globalThis[key]; });
  const client = moduleUrl(`
    const calls = globalThis[${JSON.stringify(key)}];
    export const requestJson = async (path, init) => { calls.push(["json", path, init]); return {}; };
    export const downloadResponse = async (path, init) => { calls.push(["file", path, init]); return new Blob(["x"]); };
    export const jsonInit = (method, body) => body === undefined ? { method }
      : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  `);
  const source = await readFile(new URL("../src/api/labelingWork.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
    .outputText.replace('from "./client"', `from "${client}"`);
  return { calls, api: await import(moduleUrl(code)) };
}

const shape = ([kind, path, init]) => [kind, path, init.method ?? "GET", init.body ? JSON.parse(init.body) : undefined, init.workspaceId];

test("participant calls use the agreed paths and bodies without a workspace header", async t => {
  const { calls, api } = await load(t);
  const signal = new AbortController().signal;
  const box = { class_id: 2, cx: .5, cy: .5, w: .2, h: .1 };
  await api.startLabelingTask(3, signal);
  await api.getLabelingTask(9, signal);
  await api.getLabelingTaskImage(9, signal);
  await api.saveLabelingDraft(9, [box], 4);
  await api.submitLabelingTask(9, 5);
  await api.submitLabelingTask(9, 5, true);
  await api.skipLabelingTask(9, 6);
  await api.getMyLabelingWork(signal);
  assert.deepEqual(calls.map(shape), [
    ["json", "/api/labeling-work/listings/3/start", "POST", undefined, null],
    ["json", "/api/labeling-work/tasks/9", "GET", undefined, null],
    ["file", "/api/labeling-work/tasks/9/image", "GET", undefined, null],
    ["json", "/api/labeling-work/tasks/9/draft", "PUT", { boxes: [box], version: 4 }, null],
    ["json", "/api/labeling-work/tasks/9/submit", "POST", { version: 5 }, null],
    ["json", "/api/labeling-work/tasks/9/submit", "POST", { version: 5, confirm_empty: true }, null],
    ["json", "/api/labeling-work/tasks/9/skip", "POST", { version: 6 }, null],
    ["json", "/api/labeling-work/me", "GET", undefined, null],
  ]);
  // Reads can be cancelled when the screen changes.
  assert.deepEqual([0, 1, 2, 7].map(index => calls[index][2].signal), [signal, signal, signal, signal]);
});

test("review calls stay under /api/admin/labeling-work and send the reason only to reject", async t => {
  const { calls, api } = await load(t);
  await api.getLabelingSubmissions("pending");
  await api.getLabelingSubmissions("rejected");
  await api.getLabelingSubmission(12);
  await api.getLabelingSubmissionImage(12);
  await api.approveLabelingSubmission(12);
  await api.rejectLabelingSubmission(12, "사람을 모두 그려 주세요");
  await api.getLabelingCreditUsers();
  assert.deepEqual(calls.map(shape), [
    ["json", "/api/admin/labeling-work/submissions?status=pending", "GET", undefined, null],
    ["json", "/api/admin/labeling-work/submissions?status=rejected", "GET", undefined, null],
    ["json", "/api/admin/labeling-work/submissions/12", "GET", undefined, null],
    ["file", "/api/admin/labeling-work/submissions/12/image", "GET", undefined, null],
    ["json", "/api/admin/labeling-work/submissions/12/approve", "POST", undefined, null],
    ["json", "/api/admin/labeling-work/submissions/12/reject", "POST", { reason: "사람을 모두 그려 주세요" }, null],
    ["json", "/api/admin/labeling-work/users", "GET", undefined, null],
  ]);
});

test("the class-add call for a listing lives with the other market admin calls", async () => {
  const source = await readFile(new URL("../src/api/client.ts", import.meta.url), "utf8");
  const start = source.indexOf("export function addAdminLabelingClass(");
  assert.ok(start > 0);
  const body = source.slice(start, source.indexOf("\n}", start));
  assert.match(body, /`\/api\/admin\/labeling-work\/listings\/\$\{id\}\/classes`/);
  assert.match(body, /jsonInit\("POST", \{ name \}\), workspaceId: null/);
});
