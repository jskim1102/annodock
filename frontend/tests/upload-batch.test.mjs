import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { item, loadUploadApi } from "./helpers/upload-api.mjs";

test("20,005 files prepare in ordered batches of at most 1000", async () => {
  let nextUploadId = 10_000;
  const createBodies = [];
  const { api, storage } = await loadUploadApi({
    requestJson: async (path, options) => {
      if (options.method === "PUT") return { batch_id: path.split("/").at(-1), job_id: null };
      if (path.endsWith("/uploads/batch")) {
        const body = JSON.parse(options.body);
        createBodies.push(body);
        return {
          uploads: body.files.map(() => ({
            upload_id: nextUploadId++,
            chunk_size: 4 * 1024 * 1024,
            received: [],
          })),
        };
      }
      throw new Error(`unexpected request: ${path}`);
    },
  });
  const files = Array.from({ length: 20_005 }, (_, index) => item(index));
  const preparation = [];

  const operation = await api.beginUploadBatch(41, files);
  const batch = await api.prepareUploadBatch(41, files, operation, (progress) => {
    preparation.push(progress);
  });

  assert.deepEqual(
    createBodies.map((body) => body.files.length),
    [...Array(20).fill(1_000), 5],
  );
  assert.deepEqual(
    batch.uploads.map((upload) => upload.item.relPath),
    files.map((file) => file.relPath),
  );
  assert.deepEqual(
    preparation.map((progress) => progress.preparedFiles),
    [
      0,
      ...Array.from({ length: 20 }, (_, index) => (index + 1) * 1_000),
      20_005,
    ],
  );
  assert.ok(preparation.every((progress) => progress.totalFiles === 20_005));
  assert.deepEqual([...storage.keys()], ["upload:41:resume"]);
  assert.equal(storage.get("upload:41:resume").fileCount, 20_005);
  assert.equal(storage.get("upload:41:resume").batchId, operation.batchId);
  assert.ok(createBodies.every(body => body.batch_id === operation.batchId));
});

test("transfer groups tiny files within the four-request limit", async () => {
  let nextUploadId = 20_000;
  let activeTransfers = 0;
  let maximumTransfers = 0;
  let completedPath;
  const transferBatches = [];
  const { api } = await loadUploadApi({
    requestJson: async (path, options) => {
      if (options.method === "PUT") return { batch_id: path.split("/").at(-1), job_id: null };
      if (path.endsWith("/uploads/batch")) {
        const body = JSON.parse(options.body);
        return {
          uploads: body.files.map(() => ({
            upload_id: nextUploadId++,
            chunk_size: 4 * 1024 * 1024,
            received: [],
          })),
        };
      }
      if (path.endsWith("/complete")) {
        completedPath = path;
        assert.equal(options.body, undefined);
        return { job_id: 77 };
      }
      throw new Error(`unexpected request: ${path}`);
    },
    apiFetch: async (path, options) => {
      activeTransfers += 1;
      maximumTransfers = Math.max(maximumTransfers, activeTransfers);
      assert.equal(path, "/api/datasets/42/uploads/chunks/batch");
      assert.equal(options.method, "POST");
      const metadata = JSON.parse(options.body.get("metadata"));
      const parts = options.body.getAll("chunks");
      transferBatches.push({ metadata, parts });
      await new Promise((resolve) => (
        setTimeout(resolve, metadata.chunks[0].upload_id % 3 + 1)
      ));
      activeTransfers -= 1;
      return {};
    },
  });
  const files = Array.from({ length: 1_025 }, (_, index) => item(index));
  const operation = await api.beginUploadBatch(42, files);
  const batch = await api.prepareUploadBatch(42, files, operation, () => {});
  const progress = [];

  await api.transferUploadBatch(batch, (update) => {
    progress.push(update);
  });

  assert.equal(operation.knownJobId, null);
  assert.equal(operation.transferLimit, 4);
  assert.ok(maximumTransfers >= 2 && maximumTransfers <= 4);
  assert.equal(completedPath, undefined);
  assert.deepEqual(
    transferBatches.map(({ metadata }) => metadata.chunks.length).sort((a, b) => b - a),
    [...Array(8).fill(128), 1],
  );
  assert.ok(transferBatches.every(({ metadata, parts }) => (
    metadata.chunks.length === parts.length
    && metadata.chunks.every((chunk) => chunk.size === 1)
  )));

  const jobId = await api.completeUploadBatch(operation);

  assert.equal(jobId, 77);
  assert.equal(completedPath, `/api/datasets/42/upload-batches/${operation.batchId}/complete`);
  assert.deepEqual(
    transferBatches.flatMap(({ metadata }) => metadata.chunks.map(c => c.upload_id)).sort((a, b) => a - b),
    Array.from({ length: 1_025 }, (_, index) => 20_000 + index),
  );
  assert.equal(progress.at(-1).uploadedBytes, 1_025);
  assert.equal(progress.at(-1).totalBytes, 1_025);
  assert.equal(progress.at(-1).uploadedImages, 1_025);
  assert.equal(progress.at(-1).totalImages, 1_025);
  assert.ok(progress.every((update, index) => (
    index === 0 || update.uploadedBytes >= progress[index - 1].uploadedBytes
  )));
});

test("retrying the same prepared batch sends only chunks not confirmed before the pause", async () => {
  let attempt = 1;
  const retryChunkCounts = [];
  const { api } = await loadUploadApi({
    apiFetch: async (_path, options) => {
      const metadata = JSON.parse(options.body.get("metadata"));
      if (attempt === 1) {
        // Digest completion order is independent of selection order.
        if (metadata.chunks[0].upload_id === 40_000) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {};
        }
        const error = new Error("upload paused");
        error.status = 400;
        throw error;
      }
      retryChunkCounts.push(metadata.chunks.length);
      return {};
    },
  });
  const files = Array.from({ length: 129 }, (_, index) => item(index));
  const batch = {
    operation: { datasetId: 46, workspaceId: 1 },
    uploads: files.map((uploadItem, index) => ({
      item: uploadItem,
      session: {
        upload_id: 40_000 + index,
        chunk_size: 4 * 1024 * 1024,
        received: [],
        size: 1,
        state: "open",
      },
    })),
    totalBytes: files.length,
  };

  await assert.rejects(
    api.transferUploadBatch(batch, () => {}),
    /upload paused/,
  );

  assert.ok(batch.uploads.slice(0, 128).every((upload) => (
    upload.session.received.includes(0)
  )));
  assert.deepEqual(batch.uploads[128].session.received, []);

  attempt = 2;
  const retryProgress = [];
  await api.transferUploadBatch(batch, (progress) => retryProgress.push(progress));

  assert.equal(retryProgress[0].uploadedBytes, 128);
  assert.equal(retryProgress[0].uploadedImages, 128);
  assert.deepEqual(retryChunkCounts, [1]);
  assert.equal(retryProgress.at(-1).uploadedBytes, 129);
});

test("a resumed split image counts once after its last missing chunk", async () => {
  const sent = [];
  const { api } = await loadUploadApi({
    apiFetch: async (_, { body }) => {
      sent.push(...JSON.parse(body.get("metadata")).chunks.map(c => c.chunk_number));
      return {};
    },
  });
  const progress = [];
  await api.transferUploadBatch({
    operation: { datasetId: 12, workspaceId: 1 }, totalBytes: 8,
    uploads: [
      { item: item(1, "image", 7), session: { upload_id: 1, chunk_size: 2, received: [0, 0, 3], state: "open" } },
      { item: item(2), session: { upload_id: 2, chunk_size: 2, received: [], state: "complete" } },
    ],
  }, value => progress.push([value.uploadedBytes, value.uploadedImages]));
  assert.deepEqual(sent, [1, 2]);
  assert.deepEqual(progress, [[4, 1], [8, 2]]);
});

test("transfer batches stay below the seven MiB payload envelope", async () => {
  const payloadSizes = [];
  const { api } = await loadUploadApi({
    apiFetch: async (_path, options) => {
      const metadata = JSON.parse(options.body.get("metadata"));
      payloadSizes.push(metadata.chunks.reduce(
        (sum, chunk) => sum + chunk.size,
        0,
      ));
      return {};
    },
  });
  const chunkSize = 3 * 1024 * 1024;
  const files = Array.from(
    { length: 3 },
    (_, index) => item(index, "image", chunkSize),
  );
  const batch = {
    operation: { datasetId: 45, workspaceId: 1 },
    uploads: files.map((uploadItem, index) => ({
      item: uploadItem,
      session: {
        upload_id: 30_000 + index,
        chunk_size: chunkSize,
        received: [],
        size: chunkSize,
        state: "open",
      },
    })),
    totalBytes: chunkSize * files.length,
  };

  await api.transferUploadBatch(batch, () => {});

  assert.deepEqual(payloadSizes.sort((a, b) => b - a), [6 * 1024 * 1024, 3 * 1024 * 1024]);
  assert.ok(payloadSizes.every((size) => size <= 7 * 1024 * 1024));
});

test("a stale per-file record cannot resume the wrong manifest and cleanup preserves other datasets", async () => {
  const files = [item(1)];
  const storage = new Map([
    ["upload:43:resume", { uploads: { [files[0].relPath]: { uploadId: 88 } } }],
    ["upload:44:resume", { batchId: "other" }],
  ]);
  const { api } = await loadUploadApi({
    storage,
    requestJson: async (path, options) => {
      assert.equal(options.method, "PUT");
      return { batch_id: path.split("/").at(-1), job_id: null };
    },
  });
  const operation = await api.beginUploadBatch(43, files);
  assert.equal(storage.get("upload:43:resume").batchId, operation.batchId);
  assert.equal(storage.get("upload:43:resume").uploads, undefined);
  api.clearUploadDatasetTarget(9, "test", 43, files);
  assert.deepEqual([...storage.keys()], ["upload:44:resume"]);
});

test("ZIP session metadata keeps extraction estimates in the batch API", async () => {
  const zipItem = item(3, "zip", 25);
  zipItem.relPath = "release.zip";
  let createBody;
  const { api } = await loadUploadApi({
    requestJson: async (path, options) => {
      if (options.method === "PUT") return { batch_id: path.split("/").at(-1), job_id: null };
      if (path.endsWith("/uploads/batch")) {
        createBody = JSON.parse(options.body);
        return {
          uploads: [{ upload_id: 99, chunk_size: 1024, received: [] }],
        };
      }
      throw new Error(`unexpected request: ${path}`);
    },
  });

  const operation = await api.beginUploadBatch(44, [zipItem]);
  await api.prepareUploadBatch(44, [zipItem], operation);

  assert.equal(createBody.files[0].kind, "zip");
  assert.equal(createBody.files[0].file_count, 1);
  assert.equal(createBody.files[0].expected_extracted_size, 100);
});

test("the upload page renders preparation counts while sessions are created", async () => {
  const uploadPage = await readFile(
    new URL("../src/pages/UploadPage.tsx", import.meta.url),
    "utf8",
  );

  assert.match(uploadPage, /prepareUploadBatch\(targetId, batchFiles, transferState\.operation, \(\{/);
  assert.match(uploadPage, /preparedFiles/);
  assert.match(uploadPage, /totalFiles/);
  assert.match(uploadPage, /준비 중/);
  assert.match(uploadPage, /pendingBatch\?:/);
  assert.match(uploadPage, /pendingBatch\?\.batch/);
  assert.match(uploadPage, /transferState\.pendingBatch = \{ index: batchIndex, batch \}/);
  assert.match(uploadPage, /transferState\.pendingBatch = undefined/);
});

for (const status of [408, 429, 507]) {
  test(`chunk transfer handles HTTP ${status} consistently with resumability`, async (t) => {
    let requests = 0;
    const { api } = await loadUploadApi({
      apiFetch: async () => {
        if (++requests === 1) throw Object.assign(new Error("transfer failed"), { status });
        return {};
      },
    });
    const original = window.setTimeout;
    const delays = [];
    window.setTimeout = (fn, ms) => { delays.push(ms); queueMicrotask(fn); };
    t.after(() => { window.setTimeout = original; });
    const session = { upload_id: 90, chunk_size: 1024, received: [], state: "open" };
    const uploading = api.transferUploadBatch({
      operation: { datasetId: 12, workspaceId: 1 }, totalBytes: 1,
      uploads: [{ item: item(0), session }],
    }, () => {});
    if (status === 507) {
      await assert.rejects(uploading, { status });
      assert.equal(requests, 1);
      assert.deepEqual(session.received, []);
      assert.deepEqual(delays, []);
    } else {
      await uploading;
      assert.equal(requests, 2);
      assert.deepEqual(session.received, [0]);
      assert.deepEqual(delays, [status === 429 ? 1000 : 250]);
    }
  });
}

test("a mixed checksum failure resends only the rejected part", async () => {
  const attempts = [];
  const { api } = await loadUploadApi({
    requestJson: async (path, options) => options.method === "PUT"
      ? { batch_id: path.split("/").at(-1), job_id: null }
      : { uploads: [50, 51].map(upload_id => ({ upload_id, chunk_size: 8, received: [] })) },
    apiFetch: async (_path, { body }) => {
      const { chunks } = JSON.parse(body.get("metadata"));
      attempts.push(chunks.map(c => c.upload_id));
      assert.equal(chunks[0].sha256, "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d");
      if (attempts.length === 1) throw { status: 422, detail: {
        code: "chunk_checksum_mismatch", rejected_indexes: [1],
      }};
      return {};
    },
  });
  const files = [item(0), item(1)];
  const prepared = await api.prepareUploadBatch(15, files, await api.beginUploadBatch(15, files));
  await api.transferUploadBatch(prepared, () => {});
  assert.deepEqual(attempts, [[50, 51], [51]]);
  assert.deepEqual(prepared.uploads.map(u => u.session.received), [[0], [0]]);
});

test("a fresh browser reselects the server draft and verifies already received content", async () => {
  let draft;
  const files = [item(0)];
  const { api: first } = await loadUploadApi({ requestJson: async (path, opts) => {
    draft = { dataset_id: 56, batch_id: path.split("/").at(-1), ...JSON.parse(opts.body) };
    return { batch_id: draft.batch_id, job_id: null };
  } });
  await first.beginUploadBatch(56, files);
  const { api } = await loadUploadApi({
    requestJson: async (path, opts) => {
      if (opts.method === "PUT") {
        assert.equal(path.split("/").at(-1), draft.batch_id);
        return { batch_id: draft.batch_id, job_id: null };
      }
      return { uploads: [{ upload_id: 1, chunk_size: 8, size: 1, received: [0],
        chunk_sha256: { 0: "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d" } }] };
    },
    apiFetch: () => assert.fail("confirmed chunk was sent again"),
  });
  assert.equal(api.resumeUploadDatasetTarget(4, "test", [item(1)], [], 1, [draft]), null);
  assert.equal(api.resumeUploadDatasetTarget(4, "test", files, [], 1, [draft]), 56);
  const operation = await api.beginUploadBatch(56, files);
  const prepared = await api.prepareUploadBatch(56, files, operation);
  await api.transferUploadBatch(prepared, () => {});
  files[0].file.slice = () => new Blob(["X"]);
  await assert.rejects(api.prepareUploadBatch(56, files, operation), /원본이 바뀌어/);
});
