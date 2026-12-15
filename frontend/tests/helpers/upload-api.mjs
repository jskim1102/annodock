import { readFile } from "node:fs/promises";
import ts from "typescript";

function moduleUrl(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}


export async function loadUploadApi(overrides = {}) {
  const source = await readFile(
    new URL("../../src/api/upload.ts", import.meta.url),
    "utf8",
  );
  const harnessKey = `__annodockManifestHarness${Math.random().toString(16).slice(2)}`;
  const storage = overrides.storage ?? new Map();
  const calls = [];
  const harness = {
    apiFetch: overrides.apiFetch ?? (async () => ({})),
    requestJson: async (path, options) => {
      calls.push({ path, options });
      return overrides.requestJson?.(path, options);
    },
    responseOrThrow: overrides.responseOrThrow ?? (async (response) => response),
    readStoredJson: (key) => structuredClone(storage.get(key) ?? null),
    writeStoredJson: (key, value) => {
      storage.set(key, structuredClone(value));
      return true;
    },
    removeStoredValue: (key) => storage.delete(key),
  };
  globalThis[harnessKey] = harness;
  if (globalThis.window === undefined) globalThis.window = { setTimeout };
  const clientModule = moduleUrl(`
    const harness = globalThis[${JSON.stringify(harnessKey)}];
    export const captureWorkspaceId = () => 1;
    export const apiFetch = (...args) => harness.apiFetch(...args);
    export const requestJson = (...args) => harness.requestJson(...args);
    export const responseOrThrow = (...args) => harness.responseOrThrow(...args);
  `);
  const storageModule = moduleUrl(`
    const harness = globalThis[${JSON.stringify(harnessKey)}];
    export const readStoredJson = (...args) => harness.readStoredJson(...args);
    export const writeStoredJson = (...args) => harness.writeStoredJson(...args);
    export const removeStoredValue = (...args) => harness.removeStoredValue(...args);
  `);
  const flowSource = await readFile(new URL("../../src/api/uploadFlow.ts", import.meta.url), "utf8");
  const flowModule = moduleUrl(ts.transpileModule(flowSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
    .replaceAll('from "./uploadFlow"', `from "${flowModule}"`)
    .replace('from "./client"', `from "${clientModule}"`)
    .replace('from "../store/workspace"', `from "${moduleUrl("export const getWorkspaceKind = () => 'personal';")}"`)
    .replace('from "../utils/storage"', `from "${storageModule}"`);
  try {
    const api = await import(moduleUrl(javascript));
    return { api, calls, storage };
  } finally {
    delete globalThis[harnessKey];
  }
}

export async function loadUploadGrouping() {
  const source = await readFile(
    new URL("../../src/utils/uploadGrouping.ts", import.meta.url),
    "utf8",
  );
  return import(moduleUrl(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText));
}


export function item(index, kind = "image", size = 1) {
  const content = new Blob([new Uint8Array(size)]);
  return {
    relPath: `${kind === "label" ? "labels" : "images"}/sample-${index}.${kind === "label" ? "txt" : "jpg"}`,
    kind,
    file: {
      name: `sample-${index}`,
      size,
      lastModified: 1_000 + index,
      slice: (start, end) => content.slice(start, end),
    },
  };
}
