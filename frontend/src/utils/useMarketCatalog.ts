import { useEffect, useState } from "react";

interface Catalog<T> { listings: T[]; fields?: string[]; nas_error?: string }
interface PreviewCard {
  id: string | number;
  preview_count: number;
  status?: "draft" | "published" | "unlisted";
  thumbnail?: string | null;
  has_cover?: boolean;
}

const PREVIEW_CONCURRENCY = 4;
type CardRef = (node: HTMLElement | null) => void;

export function useMarketCatalog<T extends PreviewCard>(
  readPublic: (signal: AbortSignal) => Promise<Catalog<T>>,
  readAdmin: ((signal: AbortSignal) => Promise<Catalog<T> | null>) | null,
  readPreview: (id: number, n: number, signal: AbortSignal, item: T) => Promise<Blob>,
  noun: string,
) {
  const [result, setResult] = useState<Catalog<T> & { refs?: Map<T, CardRef> }>({ listings: [] });
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const urls: string[] = [];
    const pending = new Set<T>();
    const started = new Set<T>();
    const targets = new Map<Element, T>();
    let running = 0;
    let frame: number | undefined;
    let updates: Record<string, string> = {};
    const publish = () => {
      const batch = updates;
      updates = {};
      frame = undefined;
      if (!signal.aborted) setPreviews(current => ({ ...current, ...batch }));
    };
    const pump = () => {
      while (!signal.aborted && running < PREVIEW_CONCURRENCY && pending.size) {
        const item = pending.values().next().value!;
        pending.delete(item);
        started.add(item);
        running++;
        void readPreview(Number(item.id), 0, signal, item).then(blob => {
          if (signal.aborted) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          updates[item.id] = url;
          if (typeof requestAnimationFrame !== "function") publish();
          else frame ??= requestAnimationFrame(publish);
        }).catch(() => { /* Keep the placeholder for an unavailable thumbnail. */ })
          .finally(() => { running--; pump(); });
      }
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      for (const entry of entries) {
        const item = targets.get(entry.target);
        if (!item || started.has(item)) continue;
        if (entry.isIntersecting) pending.add(item);
        else pending.delete(item);
      }
      pump();
    }, { rootMargin: "300px 0px" });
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
      if (signal.aborted) throw signal.reason;
      return readPublic(signal);
    };
    void read().then(catalog => {
      if (signal.aborted) return;
      const refs = new Map<T, CardRef>();
      for (const item of catalog.listings) {
        if (item.thumbnail || (!item.preview_count && !item.has_cover) || typeof item.id !== "number"
          || (item.status && item.status !== "published")) continue;
        if (!observer) {
          pending.add(item);
          continue;
        }
        // Stable refs keep filtering and scrolling from queuing hidden cards.
        let previous: HTMLElement | null = null;
        refs.set(item, node => {
          if (previous) {
            observer.unobserve(previous);
            targets.delete(previous);
            pending.delete(item);
          }
          previous = node;
          if (node && !started.has(item) && !signal.aborted) {
            targets.set(node, item);
            observer.observe(node);
          }
        });
      }
      setResult({ ...catalog, refs });
      if (catalog.nas_error) setError(catalog.nas_error);
      setPhase("ready");
      pump();
    }).catch((reason: unknown) => {
      if (signal.aborted) return;
      setError(reason instanceof Error ? reason.message : `${noun} 목록을 불러오지 못했습니다.`);
      setPhase("error");
    });
    return () => {
      controller.abort();
      observer?.disconnect();
      targets.clear();
      pending.clear();
      if (frame !== undefined) cancelAnimationFrame(frame);
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [reload, readPublic, readAdmin, readPreview, noun]);
  return { catalog: result.listings, fields: result.fields ?? [], previewRefs: result.refs, previews, phase, error, retry: () => setReload(value => value + 1) };
}
