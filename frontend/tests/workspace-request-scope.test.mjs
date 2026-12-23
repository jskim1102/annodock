import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const tick = () => new Promise((resolve) => setImmediate(resolve));
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Run the production client and upload module together. Only browser/network,
// auth identity, workspace selection and persistence are replaced at boundaries.
async function harness(t, handle) {
  const originals = Object.fromEntries(["window", "fetch"].map((key) => [key, globalThis[key]]));
  const h = {
    workspaceId: 11,
    kinds: new Map([[11, "personal"], [22, "team"]]),
    snapshot: { accessToken: "old-token", user: { id: 1 } },
    storage: new Map(), calls: [], events: [],
    refresh: async () => "new-token",
  };
  globalThis.window = {
    location: { origin: "https://annodock.test", pathname: "/upload", search: "?ws=11" },
    setTimeout, clearTimeout,
    dispatchEvent: (event) => { h.events.push(event.type); return true; },
  };
  globalThis.fetch = async (path, init) => {
    const call = { path, init, headers: new Headers(init.headers) };
    h.calls.push(call);
    return handle?.(call, h) ?? new Response(null, { status: 204 });
  };
  const key = `__workspaceRequest${Math.random().toString(16).slice(2)}`;
  globalThis[key] = h;
  t.after(() => {
    Object.assign(globalThis, originals);
    delete globalThis[key];
  });
  const auth = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const accessRefreshDelay = () => null; export const refreshAuthSession = (...args) => h.refresh(...args);
  `);
  const identity = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const getAuthSnapshot = () => h.snapshot;
    export const clearAuthSession = () => {};
  `);
  const workspace = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const getActiveWorkspaceId = () => h.workspaceId;
    export const getWorkspaceKind = (id) => h.kinds.get(id) ?? null;
  `);
  const storage = moduleUrl(`
    const h = globalThis[${JSON.stringify(key)}];
    export const readStoredJson = (key) => structuredClone(h.storage.get(key) ?? null);
    export const writeStoredJson = (key, value) => {
      h.storage.set(key, structuredClone(value)); return true;
    };
    export const removeStoredValue = (key) => h.storage.delete(key);
  `);
  const compile = async (path, dependencies) => {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    return moduleUrl(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText.replace(/from "([^"]+)"/g, (_match, dependency) => {
      assert.ok(dependencies[dependency], `unmapped dependency ${dependency}`);
      return `from "${dependencies[dependency]}"`;
    }));
  };
  const clientModule = await compile("../src/api/client.ts", {
    "./auth": auth, "../store/auth": identity, "../store/workspace": workspace,
  });
  h.client = await import(clientModule);
  h.upload = await import(await compile("../src/api/upload.ts", {
    "./uploadFlow": await compile("../src/api/uploadFlow.ts", {}),
    "./client": clientModule, "../utils/storage": storage, "../store/workspace": workspace,
  }));
  return h;
}

function file(size = 2) {
  const content = new Blob([new Uint8Array(size)]);
  return { relPath: "images/a.jpg", kind: "image", file: {
    name: "a.jpg", size, lastModified: 123, slice: (start, end) => content.slice(start, end),
  } };
}

for (const mode of ["refresh", "already rotated"]) {
  test(`a 401 retry keeps the first workspace when the selection changes (${mode})`, async (t) => {
    const first = deferred(), refreshed = deferred();
    const h = await harness(t, (_call, state) => state.calls.length === 1
      ? first.promise : new Response(null, { status: 204 }));
    let refreshCalls = 0;
    h.refresh = () => { refreshCalls += 1; return refreshed.promise; };
    const request = h.client.apiFetch("/api/projects", { headers: { "X-Test": "preserved" } });
    h.workspaceId = 22;
    if (mode === "already rotated") h.snapshot.accessToken = "new-token";
    first.resolve(new Response(null, { status: 401 }));
    await tick();
    refreshed.resolve("new-token");
    assert.equal((await request).status, 204);
    assert.deepEqual(h.calls.map((call) => call.headers.get("X-Workspace-Id")), ["11", "11"]);
    assert.deepEqual(h.calls.map((call) => call.headers.get("Authorization")), ["Bearer old-token", "Bearer new-token"]);
    assert.ok(h.calls.every((call) => call.headers.get("X-Test") === "preserved"));
    assert.equal(refreshCalls, mode === "refresh" ? 1 : 0);
  });
}

test("an explicit operation workspace overrides a later active selection", async (t) => {
  const h = await harness(t);
  h.workspaceId = 22;
  await h.client.apiFetch("/api/projects", { workspaceId: 11 });
  await h.client.apiFetch("/api/workspaces", { workspaceId: null });
  assert.deepEqual(h.calls.map((call) => call.headers.get("X-Workspace-Id")), ["11", null]);
  assert.ok(h.calls.every((call) => !Object.hasOwn(call.init, "workspaceId")));
});

test("personal project links are opt-in, with class counts and image lists scoped to their team", async t => {
  const h = await harness(t, () => json({ items: [] }));
  await h.client.getProjects();
  await h.client.getProjects(undefined, true);
  await h.client.getProjectClassImageCounts(31, [32], undefined, 22);
  await h.client.getDatasetImages(32, 0, 1, null, { workspaceId: 22 });
  assert.deepEqual(h.calls.map(call => [call.path, call.headers.get("X-Workspace-Id")]), [
    ["/api/projects", "11"], ["/api/projects?include_transferred=true", "11"],
    ["/api/projects/31/class-image-counts?dataset_ids=32", "22"],
    ["/api/datasets/32/images?offset=0&limit=1", "22"],
  ]);
});

test("a project transfer scopes the request to the source and sends the target team in the body", async t => {
  const result = { project_id: 31, workspace_id: 22, moved_bytes: 2048 };
  const h = await harness(t, () => json(result));
  h.workspaceId = 22;
  assert.deepEqual(await h.client.transferProject(31, 22, 11), result);
  assert.equal(h.calls.length, 1);
  const [request] = h.calls;
  assert.equal(request.path, "/api/projects/31/transfer");
  assert.equal(request.init.method, "POST");
  assert.equal(request.headers.get("X-Workspace-Id"), "11");
  assert.deepEqual(JSON.parse(request.init.body), { target_workspace_id: 22 });
});

for (const legacy of [false, true]) {
  test(`issue pagination retains scope with ${legacy ? "offset" : "after_id"} pages`, async t => {
    const urls = [];
    const h = await harness(t, call => {
      urls.push(call.path);
      assert.equal(call.headers.get("X-Workspace-Id"), "11");
      assert.ok(urls.length <= 2);
      const items = [{ kind: "broken_image", path: String(urls.length), detail: "" }];
      return json(legacy ? { items, total: 2 } : { items, total: null, next_after_id: urls.length === 1 ? 72 : null });
    });
    h.workspaceId = 22;
    const issues = await h.client.getAllIssues(51, 11);
    assert.deepEqual(issues.map(issue => issue.path), ["1", "2"]);
    assert.deepEqual(urls, [
      "/api/datasets/51/issues?after_id=0&limit=1000",
      `/api/datasets/51/issues?${legacy ? "offset=1" : "after_id=72"}&limit=1000`,
    ]);
  });
}

test("quota cache isolates the same token between workspaces and ignores a stale response", async (t) => {
  const old = deferred();
  const h = await harness(t, (call) => call.headers.get("X-Workspace-Id") === "11"
    ? old.promise : json({ used_bytes: 220, referenced_bytes: 220, limit_bytes: 1000 }));
  assert.equal(h.client.getCachedStorageQuota("same-token", 11), null);
  const first = h.client.getStorageQuota("same-token");
  assert.equal(h.client.getStorageQuota("same-token"), first);
  h.workspaceId = 22;
  const second = h.client.getStorageQuota("same-token");
  // Always resolve the old request, including on the unmodified implementation.
  old.resolve(json({ used_bytes: 110, referenced_bytes: 110, limit_bytes: 1000 }));
  assert.notEqual(first, second);
  assert.equal((await second).used_bytes, 220);
  assert.equal((await first).used_bytes, 110);
  assert.equal(h.client.getCachedStorageQuota("same-token", 11).used_bytes, 110);
  assert.equal(h.client.getCachedStorageQuota("same-token", 22).used_bytes, 220);
  assert.equal(h.client.getCachedStorageQuota("other-token", 22), null);
  assert.equal(h.client.getStorageQuota("same-token"), second);
  assert.deepEqual(h.calls.map((call) => call.headers.get("X-Workspace-Id")), ["11", "22"]);
  h.client.invalidateStorageQuotaCache();
  assert.equal(h.client.getCachedStorageQuota("same-token", 22), null);
  assert.deepEqual(h.events, [h.client.STORAGE_QUOTA_INVALIDATED_EVENT]);
  assert.notEqual(h.client.getStorageQuota("same-token"), second);
});

test("manifest upload creation, sessions, chunks, completion and polling retain their original scope", async (t) => {
  const h = await harness(t, (call) => {
    if (call.path === "/api/datasets") {
      assert.deepEqual(JSON.parse(call.init.body), {
        name: "dataset", project_id: 9, upload_draft: true, await_commit: true,
      });
      return json({ id: 51, name: "dataset" }, 201);
    }
    if (call.init.method === "PUT" && call.path.includes("/upload-batches/")) {
      return json({ batch_id: call.path.split("/").at(-1), state: "open", job_id: null });
    }
    if (call.path.endsWith("/uploads/batch")) return json({ uploads: [{
      upload_id: 501, chunk_size: 2, received: [], size: 2, state: "open",
    }] });
    if (call.path.endsWith("/chunks/batch")) return new Response(null, { status: 204 });
    if (call.path.endsWith("/complete")) return json({ job_id: 71 });
    if (call.path === "/api/jobs/71") return json({ id: 71, state: "done", datasets: [] });
    throw new Error(`unexpected request ${call.path}`);
  });
  const files = [file()];
  const captured = 11;
  h.workspaceId = 22;
  const dataset = await h.upload.createDatasetForUpload("dataset", 9, captured);
  const operation = await h.upload.beginUploadBatch(dataset.id, files, captured);
  const batch = await h.upload.prepareUploadBatch(dataset.id, files, operation);
  await h.upload.transferUploadBatch(batch, () => {});
  const jobId = await h.upload.completeUploadBatch(operation);
  await h.upload.pollUploadJob(jobId, () => {}, captured);
  assert.equal(operation.workspaceId, captured);
  assert.equal(batch.operation.workspaceId, captured);
  assert.equal(h.calls.length, 6);
  assert.ok(h.calls.every((call) => call.headers.get("X-Workspace-Id") === "11"));
});

test("manifest preparation captures before the initial PUT and keeps that scope through completion", async (t) => {
  const h = await harness(t, (call, state) => {
    if (call.init.method === "PUT") {
      state.workspaceId = 22;
      return json({ batch_id: call.path.split("/").at(-1), job_id: null });
    }
    if (call.path.endsWith("/uploads/batch")) return json({ uploads: [{
      upload_id: 502, chunk_size: 2, received: [], size: 2, state: "open",
    }] });
    if (call.path.endsWith("/chunks/batch")) return new Response(null, { status: 204 });
    if (call.path.endsWith("/complete")) return json({ job_id: 72 });
    throw new Error(`unexpected request ${call.path}`);
  });
  const files = [file()];
  const operation = await h.upload.beginUploadBatch(52, files);
  const batch = await h.upload.prepareUploadBatch(52, files, operation);
  await h.upload.transferUploadBatch(batch, () => {});
  await h.upload.completeUploadBatch(operation);
  assert.equal(batch.operation.workspaceId, 11);
  assert.equal(h.calls.length, 4);
  assert.ok(h.calls.every((call) => call.headers.get("X-Workspace-Id") === "11"));
});

test("upload continuation APIs keep the supplied workspace for class resolution, issues and merge polling", async (t) => {
  const h = await harness(t, (call) => {
    if (call.path.endsWith("/class-resolution")) return json({ job_id: 70 });
    if (call.path === "/api/datasets/51") return json({ id: 51, status: "ready" });
    if (call.path.includes("/issues?")) return json({ items: [], total: 0 });
    if (call.path === "/api/datasets/upload-commit") return json({ datasets: [{ id: 53 }], job_id: 73 });
    if (call.path === "/api/jobs/73") return json({ state: "done", datasets: [] });
    throw new Error(`unexpected request ${call.path}`);
  });
  h.workspaceId = 22;
  await h.client.resolveJobClassConflicts(70, { revision: "r", resolutions: [] }, 11);
  await h.client.getDataset(51, 11);
  await h.client.getAllIssues(51, 11);
  await h.client.waitForUploadMerge(await h.client.commitUploadDatasets([51, 52], 11, "merged"), 11);
  assert.equal(h.calls.length, 5);
  assert.ok(h.calls.every((call) => call.headers.get("X-Workspace-Id") === "11"));
});

test("target resume and removal are isolated by workspace even after selection changes", async (t) => {
  const h = await harness(t);
  const files = [file()];
  h.upload.rememberUploadDatasetTarget(9, "dataset", 51, files, 11);
  h.workspaceId = 22;
  assert.equal(h.upload.resumeUploadDatasetTarget(9, "dataset", files), null);
  h.upload.rememberUploadDatasetTarget(9, "dataset", 52, files, 22);
  assert.equal(h.upload.resumeUploadDatasetTarget(9, "dataset", files, [], 11), 51);
  assert.equal(h.upload.resumeUploadDatasetTarget(9, "dataset", files), 52);
  assert.ok([...h.storage.keys()].some((key) => key.startsWith("upload-target:11:9:")));
  assert.ok([...h.storage.keys()].some((key) => key.startsWith("upload-target:22:9:")));
  h.upload.clearUploadDatasetTarget(9, "dataset", 51, files, 11);
  assert.equal(h.upload.resumeUploadDatasetTarget(9, "dataset", files, [], 11), null);
  assert.equal(h.upload.resumeUploadDatasetTarget(9, "dataset", files), 52);
});

for (const workspaceId of [11, 22]) {
  test(`legacy target resume ${workspaceId === 11 ? "migrates only in personal" : "is ignored in a team"}`, async (t) => {
    const h = await harness(t);
    const files = [file()];
    h.upload.rememberUploadDatasetTarget(9, "dataset", 51, files, 11);
    const record = [...h.storage.values()][0];
    h.storage.clear();
    const legacyKey = `upload-target:9:${record.fingerprint}`;
    const scopedKey = `upload-target:${workspaceId}:9:${record.fingerprint}`;
    h.storage.set(legacyKey, record);
    h.workspaceId = workspaceId;
    assert.equal(h.upload.resumeUploadDatasetTarget(9, "dataset", files), workspaceId === 11 ? 51 : null);
    if (workspaceId === 11) {
      assert.deepEqual(h.storage.get(scopedKey), record);
      assert.equal(h.storage.has(legacyKey), false);
    } else {
      assert.equal(h.storage.has(scopedKey), false);
      assert.equal(h.storage.has(legacyKey), true);
    }
  });
}

test("an owner-only operation explains the required role", async (t) => {
  const h = await harness(t, () => json({ detail: {
    code: "insufficient_role", required: "owner", actual: "editor",
  } }, 403));
  await assert.rejects(h.client.requestJson("/api/projects/2", { method: "DELETE" }), (error) => (
    error.status === 403 && error.message === "소유자만 할 수 있는 작업이에요."
  ));
  assert.deepEqual(h.events, ["annodock:role-error"]);
});

test("hidden viewer denial preserves the security response without displaying a viewer role label", async (t) => {
  const detail = { code: "insufficient_role", required: "editor", actual: "viewer" };
  const h = await harness(t, () => json({ detail }, 403));
  await assert.rejects(h.client.requestJson("/api/datasets", { method: "POST" }), (error) => {
    assert.equal(error.status, 403);
    assert.deepEqual(error.detail, detail);
    assert.equal(error.message, "이 작업을 수행할 권한이 없어요.");
    assert.doesNotMatch(error.message, /viewer|보기 전용|편집자/);
    return true;
  });
  assert.deepEqual(h.events, ["annodock:role-error"]);
  assert.equal(h.calls.length, 1, "a role denial must not retry the mutation");
});

test("a failed quota read can be retried in the same workspace", async t => {
  const h = await harness(t, (_, state) => state.calls.length === 1
    ? json({}, 503) : json({used_bytes: 1, referenced_bytes: 1, limit_bytes: 10}));
  await assert.rejects(h.client.getStorageQuota("token"));
  assert.equal(h.client.getCachedStorageQuota("token", 11), null);
  assert.equal((await h.client.getStorageQuota("token")).used_bytes, 1);
  assert.equal(h.calls.length, 2);
});

test("a membership 404 for the request scope announces the lost workspace once per response", async (t) => {
  const details = [];
  const h = await harness(t, (call) => (call.path === "/api/projects"
    ? json({ detail: "워크스페이스를 찾을 수 없습니다." }, 404)
    : json({ detail: "Not Found" }, 404)));
  globalThis.window.dispatchEvent = (event) => { h.events.push(event.type); details.push(event.detail); return true; };
  const response = await h.client.apiFetch("/api/projects");
  assert.equal(response.status, 404);
  assert.equal((await response.json()).detail, "워크스페이스를 찾을 수 없습니다.", "the body stays readable for the caller");
  await h.client.apiFetch("/api/datasets/9");              // other 404s are ordinary missing resources
  await h.client.apiFetch("/api/projects", { workspaceId: null });
  await h.client.apiFetch("/api/projects", { method: "POST" });   // writes can name another workspace (transfer target)
  assert.deepEqual(h.events, ["annodock:workspace-lost"]);
  assert.deepEqual(details, [11]);
});

test("pagehide sends an authenticated keepalive discard to the original workspace", async t => {
  const h = await harness(t);
  h.workspaceId = 22;
  await h.client.discardUploadDatasets([17, 18], 11, true);
  const [call] = h.calls;
  assert.equal(call.path, "/api/datasets/upload-discard");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.keepalive, true);
  assert.equal(call.headers.get("X-Workspace-Id"), "11");
  assert.equal(call.headers.get("Authorization"), "Bearer old-token");
  assert.deepEqual(JSON.parse(call.init.body), { dataset_ids: [17, 18] });
});
