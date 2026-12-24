import { useEffect, useState } from "react";
import { ApiError, jsonInit, requestJson } from "../api/client";
import type { ShortcutOverrides } from "../utils/bboxShortcuts";

type Editor = "bbox" | "polygon";
interface Settings {
  userId: number;
  editor: Editor;
  storage?: "browser" | "pending";
  keys: ShortcutOverrides;
  status: "ready" | "saving" | "load-error" | "save-error";
}

// During a frontend-first rollout, keep changes scoped to the account on this browser.
// Never replace an existing server preference with a local one on load.
function browserKeys(key: string): ShortcutOverrides {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    return Object.fromEntries(Object.entries(parsed).filter(([action, value]) =>
      ["previous", "next", "create", "cycle", "cancel", "backspace"].includes(action) && typeof value === "string"));
  } catch {
    return {};
  }
}

export function useBboxShortcuts(userId: number | undefined, editor: Editor = "bbox") {
  const path = `/api/me/${editor}-shortcuts`;
  const localKey = `annodock:${editor}-shortcuts:${userId}`;
  const revisionKey = localKey + ":updated";
  const [settings, setSettings] = useState<Settings>();
  const [attempt, setAttempt] = useState(0);

  // A change in another tab should reload preferences without replacing the current image.
  useEffect(() => {
    if (userId === undefined) return;
    const refresh = (event: StorageEvent) => {
      if (event.key === revisionKey || (event.key === localKey && event.newValue !== null)) {
        setAttempt(n => n + 1);
      }
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [userId, localKey, revisionKey]);

  useEffect(() => {
    setSettings(undefined);
    if (userId === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    requestJson<ShortcutOverrides>(path, { signal, workspaceId: null }).then(
      keys => {
        if (signal.aborted) return;
        const local = editor === "polygon" && !Object.keys(keys).length ? browserKeys(localKey) : {};
        const pending = Object.keys(local).length > 0;
        setSettings({ userId, editor, keys: pending ? local : keys, status: "ready", storage: pending ? "pending" : undefined });
      },
      error => {
        if (signal.aborted) return;
        if (editor === "polygon" && error instanceof ApiError && error.status === 404) {
          setSettings({ userId, editor, keys: browserKeys(localKey), status: "ready", storage: "browser" });
        } else {
          setSettings({ userId, editor, keys: {}, status: "load-error" });
        }
      },
    );
    return () => controller.abort();
  }, [userId, editor, path, localKey, attempt]);

  if (userId === undefined) return;
  const current = settings?.userId === userId && settings.editor === editor ? settings : undefined;
  const save = async (keys: ShortcutOverrides) => {
    if (!current || current.status === "saving" || current.status === "load-error") return;
    const pending: Settings = { ...current, keys, status: "saving" };
    setSettings(pending);
    try {
      if (current.storage === "browser") {
        window.localStorage.setItem(localKey, JSON.stringify(keys));
        setSettings({ ...pending, status: "ready" });
        return;
      }
      const saved = await requestJson<ShortcutOverrides>(path, { ...jsonInit("PUT", keys), workspaceId: null });
      try {
        if (editor === "polygon") window.localStorage.removeItem(localKey);
        window.localStorage.setItem(revisionKey, String(Date.now()));
      } catch { /* The account save succeeded even if browser storage is unavailable. */ }
      setSettings(state => state === pending ? { userId, editor, keys: saved, status: "ready" } : state);
    } catch {
      setSettings(state => state === pending ? { ...current, status: "save-error" } : state);
    }
  };

  return {
    storage: current?.storage,
    keys: current?.keys ?? {},
    status: current?.status ?? "loading",
    retry: () => setAttempt(n => n + 1),
    save,
  } as const;
}

export type BboxShortcuts = NonNullable<ReturnType<typeof useBboxShortcuts>>;
