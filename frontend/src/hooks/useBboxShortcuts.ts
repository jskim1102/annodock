import { useEffect, useState } from "react";
import { jsonInit, requestJson } from "../api/client";
import type { ShortcutOverrides } from "../utils/bboxShortcuts";

const path = "/api/me/bbox-shortcuts";
interface Settings {
  userId: number;
  keys: ShortcutOverrides;
  status: "ready" | "saving" | "load-error" | "save-error";
}

export function useBboxShortcuts(userId: number | undefined) {
  const [settings, setSettings] = useState<Settings>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setSettings(undefined);
    if (userId === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    requestJson<ShortcutOverrides>(path, { signal, workspaceId: null }).then(
      keys => { if (!signal.aborted) setSettings({ userId, keys, status: "ready" }); },
      () => { if (!signal.aborted) setSettings({ userId, keys: {}, status: "load-error" }); },
    );
    return () => controller.abort();
  }, [userId, attempt]);

  if (userId === undefined) return;
  const current = settings?.userId === userId ? settings : undefined;
  const save = async (keys: ShortcutOverrides) => {
    if (!current || current.status === "saving" || current.status === "load-error") return;
    const pending: Settings = { userId, keys, status: "saving" };
    setSettings(pending);
    try {
      const saved = await requestJson<ShortcutOverrides>(path, { ...jsonInit("PUT", keys), workspaceId: null });
      setSettings(state => state === pending ? { userId, keys: saved, status: "ready" } : state);
    } catch {
      setSettings(state => state === pending ? { ...current, status: "save-error" } : state);
    }
  };

  return {
    keys: current?.keys ?? {},
    status: current?.status ?? "loading",
    retry: () => setAttempt(n => n + 1),
    save,
  } as const;
}

export type BboxShortcuts = NonNullable<ReturnType<typeof useBboxShortcuts>>;
