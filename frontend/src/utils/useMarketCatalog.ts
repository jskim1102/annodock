import { useEffect, useState } from "react";

interface Catalog<T> { listings: T[]; fields?: string[]; nas_error?: string }
interface PreviewCard { id: string | number; preview_count: number; status?: "draft" | "published" | "unlisted" }

export function useMarketCatalog<T extends PreviewCard>(
  readPublic: (signal: AbortSignal) => Promise<Catalog<T>>,
  readAdmin: ((signal: AbortSignal) => Promise<Catalog<T> | null>) | null,
  readPreview: (id: number, n: number, signal: AbortSignal, item: T) => Promise<Blob>,
  noun: string,
) {
  const [result, setResult] = useState<Catalog<T>>({ listings: [] });
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const urls: string[] = [];
    setPhase("loading");
    setError("");
    setPreviews({});
    const read = async () => {
      try {
        const privateCatalog = await readAdmin?.(signal);
        if (privateCatalog) return privateCatalog;
      } catch (reason) {
        if (signal.aborted) throw reason;
        setError(`NAS 목록을 불러오지 못해 공개 ${noun}만 표시합니다.`);
      }
      return readPublic(signal);
    };
    void read().then(catalog => {
      if (signal.aborted) return;
      setResult(catalog);
      if (catalog.nas_error) setError(catalog.nas_error);
      setPhase("ready");
      for (const item of catalog.listings) {
        if (!item.preview_count || typeof item.id !== "number" || (item.status && item.status !== "published")) continue;
        void readPreview(item.id, 0, signal, item).then(blob => {
          if (signal.aborted) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          setPreviews(current => ({ ...current, [item.id]: url }));
        }).catch(() => { /* Keep the card when its public thumbnail is unavailable. */ });
      }
    }).catch((reason: unknown) => {
      if (signal.aborted) return;
      setError(reason instanceof Error ? reason.message : `${noun} 목록을 불러오지 못했습니다.`);
      setPhase("error");
    });
    return () => {
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [reload, readPublic, readAdmin, readPreview, noun]);
  return { catalog: result.listings, fields: result.fields ?? [], previews, phase, error, retry: () => setReload(value => value + 1) };
}
